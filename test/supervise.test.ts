import { test, after, afterEach } from 'node:test';
import { dismissedMenu, refusalNotice, rewriteMenu } from './fixtures/codex-rewrite-menu.ts';
import { runCb } from './cb-run.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type net from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { postgres } from './helpers.ts';
import { freshDb, TEST_URL } from './helpers.ts';
import { tick } from '../cli/supervise.ts';
import { apiBoard, call } from '../cli/board.ts';
import { keepAliveApart } from '../cli/lease.ts';
import type { Runner } from '../cli/squad-up.ts';

// #4585: codex, opencode and agy are installed; their MCP gate is read from this process, unset here
delete process.env.CB_MCP_GATE_OK;

const clients: any[] = [];
// closed after each test: this many tests, each with its own clients, pass the server's connection limit otherwise
afterEach(() => Promise.all(clients.splice(0).map((c) => c.end())));
const conn = (name: string, max = 10) => { const c = postgres(TEST_URL, { onnotice: () => {}, max, connection: { application_name: name } }); clients.push(c); return c; };

const SQUAD = {
  machines: { macbook: { herdr: 'macbook', repo: '/Users/me/Work/sv', board: '/Users/me/board' } },
  roles: { lead: { count: 1, model: 'opus', machine: 'macbook' }, builder: { count: 2, model: 'sonnet', machine: 'macbook' } },
  areas: [], supervise: true,
};
async function setup(projects = ['sv']) {
  const sql = await freshDb(); clients.push(sql);
  for (const p of projects) {
    await sql`select cb.ensure_project(${p})`;
    await sql`select cb.project_pipeline(${p}, true, 'ahmed')`;
    await sql`select cb.squad_set(${p}, ${sql.json(SQUAD)}, 'ahmed')`;
  }
  return { sql, sup: await supervisorBoardFor(sql) };
}

// #4958: with CB_TEST_SUPERVISE_MODE=api (test/supervise-api-mode.test.ts) every tick here runs on a supervisor key over
// the worker API, and the tests of the supervisor process itself run too
const API = process.env.CB_TEST_SUPERVISE_MODE === 'api';
const worker = API ? await (await import('./api-board.ts')).apiBoardFor() : null;
if (worker) after(() => worker.close());
/** The connection the tick runs on: the database's, or the API's with a key the test database made. */
async function supervisorBoardFor(sql: any): Promise<any> {
  if (!worker) return conn('cb-supervisor/test');
  const [row] = await sql`select cb.key_issue('testbox', 'supervisor', null) as key`;
  const dir = mkdtempSync(join(tmpdir(), 'cb-sup-key-'));
  const env = worker.env(row!.key, dir, 'supervisor');
  const board = apiBoard({ url: env.CB_BOARD_URL!, keyFile: join(dir, 'supervisor.key'), code: 'test' });
  clients.push(board);
  return board;
}
async function card(sql: any, o: { stage?: string; assignee?: string | null; status?: string; project?: string } = {}) {
  const [{ id }] = await sql`select cb.task_add(project => ${o.project ?? 'sv'}, title => 'c', type => 'bug', status => 'next', actor => 'orch@pc') as id`;
  await sql`update cb.tasks set stage = ${o.stage ?? 'build'}, stage_since = now(), assignee = ${o.assignee ?? null}, status = ${o.status ?? 'next'} where id = ${id}`;
  return Number(id);
}
const session = (sql: any, actor: string, role: string, o: { live?: boolean; startedMin?: number; agent?: string; model?: string } = {}) =>
  sql`insert into cb.sessions (machine, pane, actor, project, role, started_at, last_seen, agent, model)
      values ('macbook', ${actor}, ${actor}, 'sv', ${role}, now() - make_interval(mins => ${o.startedMin ?? 0}), now() - make_interval(mins => ${o.live === false ? 10 : 0}),
              ${o.agent ?? 'claude'}, ${o.model ?? null})`;
const events = async (sql: any, what: string) => (await sql`select * from cb.events where actor = 'supervisor' and data ->> 'what' = ${what} order by id`) as any[];

// ---- a fake herdr: nothing real is started; `live` holds the herdr names it reports ----
type Call = { m: string | null; args: string[] };
const OK = { status: 0, stdout: '{}', stderr: '' };
const GONE = { status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_found"}}' };
const json = (o: unknown) => ({ status: 0, stdout: JSON.stringify(o), stderr: '' });
function fakeHerdr(o: { down?: string[]; status?: string; start?: (c: Call) => any; prompt?: (c: Call) => any; read?: (pane: string) => any } = {}) {
  const calls: Call[] = [], live = new Map<string, string>(); // herdr name → pane
  let panes = 0;
  const run: Runner = (m, args) => {
    const c = { m, args }; calls.push(c);
    const [a, b, x] = args;
    if (a === 'agent' && b === 'list') return o.down?.includes(m ?? 'local') ? { status: 1, stdout: '', stderr: 'machine unreachable' }
      : json({ id: 'cli:agent:list', result: { agents: [...live].map(([name, pane_id]) => ({ name, pane_id, agent: 'claude', agent_status: o.status ?? 'idle' })), type: 'agent_list' } });
    if (a === 'agent' && b === 'get') return live.has(x!) ? json({ result: { agent: { name: x, pane_id: live.get(x!) } } }) : GONE;
    if (a === 'workspace' && b === 'list') return json({ workspaces: [] });
    if (a === 'workspace' && b === 'create') return json({ tab: { tab_id: 't' + (panes + 1) }, root_pane: { pane_id: 'p' + ++panes } });
    if (a === 'tab' && b === 'create') return json({ result: { pane: { pane_id: `p${++panes}` } } });
    if (a === 'agent' && b === 'start') { const r = o.start?.(c); live.set(x!, args[args.indexOf('--pane') + 1]!); return r ?? OK; }
    if (a === 'agent' && b === 'prompt' && args[3] === '/exit') live.delete(x!);
    if (a === 'agent' && b === 'prompt') return o.prompt?.(c) ?? OK;
    if (a === 'pane' && b === 'read') return o.read?.(x!) ?? { status: 0, stdout: '', stderr: '' }; // plain text lines, no JSON
    return OK;
  };
  return { calls, run, live };
}
const has = (calls: Call[], ...a: string[]) => calls.some((c) => a.every((x, i) => c.args[i] === x));
const memory = () => ({ failedAt: new Map<string, number>(), blockedTold: new Set<string>(), launched: new Set<string>(), runnerToldAt: 0, runnerStartedAt: 0,
  closeSkipAt: new Map<string, number>(), elsewhereToldAt: new Map<string, number>(), leavingTold: new Map<string, string>(), restartTried: new Map<string, string>(),
  unreadTold: new Set<string>(), sighted: new Map<string, string>() });
// a fake clock: sleep moves it, so the close wait's 60 s pass at once
const deps = (sup: any, run: Runner, o: Partial<Parameters<typeof tick>[0]> = {}) => {
  let t = Date.now();
  return { sql: sup, run, dryRun: false, now: Date.now(), memory: memory(), runnerConfig: null, probe: async () => false,
    sleep: async (ms: number) => { t += ms; }, clock: () => t, ...o };
};
/** The supervisor's connection with each of its board calls going through f (text: select cb.<name>(...)). */
const gate = (sup: any, f: (text: string, send: () => Promise<any>, values: any[]) => PromiseLike<any>): any => sup.api
  ? { api: (fn: string, args: Record<string, unknown>, rows: boolean) => f(`select cb.${fn}(`, () => sup.api(fn, args, rows), Object.values(args)) }
  : { unsafe: (text: string, values: any[]) => f(text, () => sup.unsafe(text, values), values) };
/** the call that marks a seat closing (its second argument true), not the one that clears the mark */
const marking = (text: string, values: any[]) => text.includes('supervise_mark') && values[1] === true;
const tells = (sql: any, to = 'orch@macbook') => sql`select summary from cb.events where kind = 'message' and data ->> 'to' = ${to}` as Promise<any[]>;

test('a waiting build card starts a builder', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run));
  const workspace = h.calls.find((c) => c.args[0] === 'workspace' && c.args[1] === 'create');
  assert.ok(workspace, out.join('\n'));
  assert.equal(workspace.args[workspace.args.indexOf('--label') + 1], 'sv-claude-builder-default');
  assert.ok(has(h.calls, 'tab', 'rename', 't1', 'b1'), out.join('\n'));
  const start = h.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'start');
  assert.ok(start, out.join('\n'));
  assert.equal(start.m, 'macbook');
  assert.equal(start.args[2], 'sv-b1-macbook');
  const native = start.args.slice(start.args.indexOf('--') + 1);
  // #4346: no MCP server is loaded in a seat (--strict-mcp-config with an empty config)
  assert.deepEqual(native, ['--model', 'sonnet', '--permission-mode', 'bypassPermissions', '--settings', '/Users/me/board/kit/permissions/builder.json',
    '--strict-mcp-config', '--mcp-config', '/Users/me/board/kit/mcp/none.json']);
  assert.ok(h.calls.some((c) => c.args[1] === 'prompt' && c.args[2] === 'sv-b1-macbook' && c.args[3]!.startsWith('cb iam sv-B1@macbook sv --role builder')));
  assert.ok(!h.calls.some((c) => c.args[1] === 'start' && c.args[2] === 'sv-b2-macbook')); // one card, one builder
  const ev = await events(sql, 'start');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].data.session, 'sv-B1@macbook');
  assert.equal(ev[0].project, 'sv');
});

test('dry run acts on nothing', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run, { dryRun: true }));
  assert.ok(out.includes('would start sv-B1@macbook (builder, sonnet) on macbook'), out.join('\n'));
  assert.ok(h.calls.every((c) => c.args[0] === 'agent' && (c.args[1] === 'list' || c.args[1] === 'get')), JSON.stringify(h.calls));
  assert.equal((await sql`select count(*)::int as n from cb.events where actor = 'supervisor'`)[0].n, 0);
  assert.equal((await sql`select count(*)::int as n from cb.sessions where closing_at is not null`)[0].n, 0);
});

test('herdr unreachable: no start, no restore', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await session(sql, 'sv-B2@macbook', 'builder', { live: false });
  await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' }); // B2 is down and holds a card
  const h = fakeHerdr({ down: ['macbook'] });
  const out = await tick(deps(sup, h.run));
  assert.ok(!h.calls.some((c) => ['start', 'prompt'].includes(c.args[1]!) || c.args[0] === 'tab'), out.join('\n'));
  assert.equal((await sql`select count(*)::int as n from cb.events where actor = 'supervisor'`)[0].n, 0);
});

test('a down session holding a card is restored with cb resume', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B2@macbook', 'builder', { live: false });
  await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' });
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run));
  assert.ok(h.calls.some((c) => c.args[1] === 'prompt' && c.args[2] === 'sv-b2-macbook' && c.args[3]!.endsWith('then cb resume')));
  assert.equal((await events(sql, 'restore')).length, 1);
  assert.ok(out.some((l) => l.endsWith('restored sv-B2@macbook')), out.join('\n'));
});

test('close sequence: an idle 21-minute squad session is sent /exit and its pane closed', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  const out = await tick(deps(sup, h.run));
  assert.ok(has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(has(h.calls, 'pane', 'close', 'w1:p9'), out.join('\n'));
  assert.ok(out.includes('closed sv-B1@macbook'), out.join('\n'));
  assert.equal((await events(sql, 'close')).length, 1);
  assert.notEqual((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null); // fenced until it lapses or the name binds again
});

test('#4806: with no stages the supervisor restores a down holder and closes a dropped seat; an idle seat takes the waiting card', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { count: 4, model: 'sonnet', machine: 'macbook' } } })}, 'ahmed')`;
  await sql`select cb.squad_set('sv', ${sql.json(SQUAD)}, 'ahmed')`;
  await sql`select cb.project_pipeline('sv', false, 'ahmed')`;
  await card(sql); // nobody holds it
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 }); // a seat the squad names: idle, and the card waits for it
  await session(sql, 'sv-B2@macbook', 'builder', { live: false });
  await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' });
  await session(sql, 'sv-B3@macbook', 'builder', { startedMin: 21 }); // dropped from the squad: closed
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p7'); h.live.set('sv-b3-macbook', 'w1:p8');
  const out = await tick(deps(sup, h.run));
  assert.ok(out.some((l) => l.endsWith('restored sv-B2@macbook')), out.join(String.fromCharCode(10)));
  assert.ok(out.includes('closed sv-B3@macbook'), out.join(String.fromCharCode(10)));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join(String.fromCharCode(10)));
  assert.equal((await events(sql, 'start')).length, 0);
});

// #3770: the squad file's builder count was 4 and is 2 now, so B3 and B4 are seats it no longer generates
test('seats the squad file dropped: the idle one closes while work waits, the busy one is said once and kept', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { count: 4, model: 'sonnet', machine: 'macbook' } } })}, 'ahmed')`;
  await sql`select cb.squad_set('sv', ${sql.json(SQUAD)}, 'ahmed')`;
  await card(sql); // build work waits
  await session(sql, 'sv-B3@macbook', 'builder', { startedMin: 21 });
  await session(sql, 'sv-B4@macbook', 'builder', { startedMin: 21 });
  await card(sql, { assignee: 'sv-B4@macbook', status: 'in_progress' });
  const h = fakeHerdr();
  h.live.set('sv-b3-macbook', 'w1:p8'); h.live.set('sv-b4-macbook', 'w1:p9');
  const dry = await tick(deps(sup, h.run, { dryRun: true }));
  assert.ok(dry.includes('would close sv-B3@macbook'), dry.join('\n'));
  assert.ok(dry.some((l) => l.startsWith('would keep sv-B4@macbook open (left the squad file): it holds work')), dry.join('\n'));
  const memory = deps(sup, h.run).memory;
  const out = await tick(deps(sup, h.run, { memory }));
  assert.ok(out.includes('closed sv-B3@macbook'), out.join('\n'));
  assert.ok(out.some((l) => l.includes('started sv-B1@macbook')), out.join('\n')); // B3 and B4 took none of the two slots
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b4-macbook', '/exit'), out.join('\n'));
  assert.equal(out.filter((l) => l.startsWith('sv-B4@macbook left the squad file but stays open')).length, 1, out.join('\n'));
  const again = await tick(deps(sup, h.run, { memory }));
  assert.ok(!again.some((l) => l.startsWith('sv-B4@macbook left')), again.join('\n')); // said once per reason
});

// #4002: the agent running in the seat judges and closes it; one with no adapter yet is never closed
test('closeOne delegates through Claude adapter and safely skips unregistered agent', async () => {
  const closingAt = async (sql: any) => (await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at;
  { // claude: its adapter's /exit, then the pane closed
    const { sql, sup } = await setup();
    await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21, agent: 'claude' });
    const h = fakeHerdr();
    h.live.set('sv-b1-macbook', 'w1:p9');
    const out = await tick(deps(sup, h.run));
    assert.ok(has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
    assert.equal(h.calls.find((c) => c.args[3] === '/exit')!.m, 'macbook');
    assert.ok(out.includes('closed sv-B1@macbook'), out.join('\n'));
  }
  { // a seat bound as codex whose MCP check is not confirmed here (#4585: installed, CB_MCP_GATE_OK unset): never planned for a close, never marked
    const { sql, sup } = await setup();
    await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21, agent: 'codex' });
    const h = fakeHerdr();
    h.live.set('sv-b1-macbook', 'w1:p9');
    const out = await tick(deps(sup, h.run));
    assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
    assert.ok(!has(h.calls, 'pane', 'close'), out.join('\n'));
    assert.equal(await closingAt(sql), null);
    assert.equal((await events(sql, 'close')).length, 0);
    const dry = await tick(deps(sup, h.run, { dryRun: true }));
    assert.ok(!dry.some((l) => /close/.test(l)), dry.join('\n'));
  }
  { // planned as claude, but the seat runs codex by the time it is closed (bound again between): the fresh row decides
    const { sql, sup } = await setup();
    await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21, agent: 'claude' });
    const h = fakeHerdr();
    h.live.set('sv-b1-macbook', 'w1:p9');
    const hooked = gate(sup, (text, send, values) => !marking(text, values) ? send()
      : send().then(async (r: any) => { await sql`update cb.sessions set agent = 'codex' where actor = 'sv-B1@macbook'`; return r; }));
    const out = await tick(deps(hooked, h.run));
    assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
    assert.ok(!has(h.calls, 'pane', 'close'), out.join('\n'));
    assert.ok(out.some((l) => l.startsWith('skip closing sv-B1@macbook: agent "codex" cannot start a seat with MCP off for one run')), out.join('\n'));
    assert.equal(await closingAt(sql), null, 'the mark is cleared');
    assert.equal((await events(sql, 'close')).length, 0);
  }
});

// #4332 (Q2970): builders run sonnet now; B1, idle 6 minutes, still runs opus
test('an idle seat on an old model is closed and started on the new one, said on the board, once per setting', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 6, model: 'opus' });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  const dry = await tick(deps(sup, h.run, { dryRun: true }));
  assert.ok(dry.includes('would restart sv-B1@macbook (opus to sonnet)'), dry.join('\n'));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), dry.join('\n'));
  const memory = deps(sup, h.run).memory;
  const out = await tick(deps(sup, h.run, { memory }));
  assert.ok(has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(has(h.calls, 'pane', 'close', 'w1:p9'), out.join('\n'));
  const start = h.calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'start' && c.args[2] === 'sv-b1-macbook');
  assert.ok(start && start.args.slice(start.args.indexOf('--') + 1).join(' ').startsWith('--model sonnet'), out.join('\n'));
  assert.ok(h.calls.some((c) => c.args[1] === 'prompt' && c.args[2] === 'sv-b1-macbook' && c.args[3]!.includes('--model sonnet')), out.join('\n'));
  assert.deepEqual((await events(sql, 'restart')).map((e) => e.summary), ['restart sv-B1@macbook (opus to sonnet)']);
  assert.equal((await events(sql, 'close')).length, 1);
  assert.equal((await events(sql, 'start')).length, 1);
  // the old row still reads live on opus for up to 90 s: the next tick does not close the new seat
  const exits = h.calls.filter((c) => c.args[3] === '/exit').length;
  const again = await tick(deps(sup, h.run, { memory }));
  assert.equal(h.calls.filter((c) => c.args[3] === '/exit').length, exits, again.join('\n'));
  assert.equal((await events(sql, 'restart')).length, 1);
});

test('a seat whose new agent cannot start here is kept running, refused once on the board, never closed', async () => {
  const { sql, sup } = await setup();
  // the stored squad is edited as cb.squad_set saves a codex seat (#4585); CB_MCP_GATE_OK is unset here, so codex cannot start
  await sql`update cb.projects set squad = jsonb_set(squad, '{roles,builder,seats}', ${sql.json({ 1: { agent: 'codex', model: 'gpt-6.1-sol' } })}) where slug = 'sv'`;
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 6, model: 'sonnet' });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  const memory = deps(sup, h.run).memory;
  const out = await tick(deps(sup, h.run, { memory }));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith('sv-B1@macbook runs an older setting than its seat, but codex/gpt-6.1-sol cannot start here')), out.join('\n'));
  assert.deepEqual((await events(sql, 'restart')).map((e) => e.summary), ['restart sv-B1@macbook (refused, codex/gpt-6.1-sol cannot start: agent "codex" cannot start a seat with MCP off for one run)']);
  const again = await tick(deps(sup, h.run, { memory }));
  assert.ok(!again.some((l) => l.includes('cannot start here')), again.join('\n'));
  assert.equal((await events(sql, 'restart')).length, 1);
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'));
});

test('a working seat is never marked closing: the tick reads its herdr status', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21, agent: 'claude' }); // idle on the board long enough to be a close candidate
  const h = fakeHerdr({ status: 'working' });
  h.live.set('sv-b1-macbook', 'w1:p9');
  const asked: { text: string; values: any[] }[] = [];
  const spy = gate(sup, (text, send, values) => { asked.push({ text, values }); return send(); });
  const out = await tick(deps(spy, h.run));
  assert.ok(asked.some((q) => q.text.includes('supervise_state')), 'the spy sees the calls of the tick');
  assert.ok(!asked.some((q) => marking(q.text, q.values)), 'never marked closing');
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.equal((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null);
});

test('a claim between mark and re-check stops the close', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  // a held card lands right after the mark committed, before the re-check
  const hooked = gate(sup, (text, send, values) => !marking(text, values) ? send()
    : send().then(async (r: any) => { await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' }); return r; }));
  const out = await tick(deps(hooked, h.run));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.equal((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null);
  assert.equal((await events(sql, 'close')).length, 0);
});

test('a session that will not exit in 60 s keeps its pane and its mark, which lapses by itself', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const base = fakeHerdr();
  base.live.set('sv-b1-macbook', 'w1:p9');
  let t = 0, gets = 0;
  const run: Runner = (m, args) => {
    if (args[1] === 'prompt') return OK; // /exit ignored
    if (args[1] === 'get') { gets++; t += 35_000; } // each agent get takes 35 s
    return base.run(m, args);
  };
  const out = await tick(deps(sup, run, { clock: () => t, sleep: async (ms: number) => { t += ms; } }));
  assert.ok(gets <= 3, `${gets} agent gets: the wait is bounded by the clock, not by the number of polls`);
  assert.ok(out.includes('could not close sv-B1@macbook'), out.join('\n'));
  assert.ok(!has(base.calls, 'pane', 'close'));
  assert.notEqual((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null); // it may still be exiting
  assert.equal((await events(sql, 'close')).length, 0);
});

test('blocked start tells the lead once', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await session(sql, 'orch@macbook', 'lead');
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_ready","message":"blocked during startup"}}' }) });
  const d = deps(sup, h.run);
  await tick(d);
  await tick({ ...d, now: Date.now() }); // herdr now reports the blocked agent live
  assert.equal(h.calls.filter((c) => c.args[1] === 'start').length, 1);
  assert.ok(!h.calls.some((c) => c.args[1] === 'prompt'));
  assert.equal((await events(sql, 'blocked')).length, 1);
  assert.equal((await events(sql, 'blocked'))[0].data.note, 'p1');
  const tells = await sql`select summary from cb.events where kind = 'message' and data ->> 'to' = 'orch@macbook'`;
  assert.equal(tells.length, 1);
  assert.match(tells[0].summary, /sv-B1@macbook .*pane p1 on macbook.*herdr --machine macbook agent prompt sv-b1-macbook/);
});

test('a blocked start with no live lead tells nobody and is not marked told', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_ready"}}' }) });
  const d = deps(sup, h.run);
  const out = await tick(d);
  assert.ok(!out.some((l) => l.startsWith('could not tell')), out.join('\n'));
  assert.equal((await sql`select count(*)::int as n from cb.events where kind = 'message'`)[0].n, 0);
  assert.equal((await events(sql, 'blocked')).length, 1); // the digest's blocked line is the fallback
  assert.equal(d.memory.blockedTold.size, 0);
});

test('the lead told is the live lead session of the project, whatever its name', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await session(sql, 'boss@macbook', 'lead');
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_ready"}}' }) });
  const out = await tick(deps(sup, h.run));
  assert.equal((await tells(sql, 'boss@macbook')).length, 1, out.join('\n'));
  assert.equal((await tells(sql)).length, 0);
});

test('a started session whose first prompt failed is blocked: the lead gets the command once', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await session(sql, 'orch@macbook', 'lead');
  const h = fakeHerdr({ prompt: (c) => (c.args[3]!.startsWith('cb iam') ? { status: 1, stdout: '', stderr: 'agent_blocked' } : undefined) });
  const d = deps(sup, h.run);
  await tick(d);
  await tick({ ...d, now: Date.now() + 60_000 });
  assert.equal(h.calls.filter((c) => c.args[1] === 'start').length, 1);
  const b = await events(sql, 'blocked');
  assert.equal(b.length, 1);
  assert.match(b[0].data.note, /prompt not sent/);
  assert.equal((await events(sql, 'failed')).length, 0);
  const t = await tells(sql);
  assert.equal(t.length, 1);
  // PR 117 S2: both sends may have landed, so the lead checks the pane before sending
  assert.match(t[0].summary, /sv-B1@macbook .*first prompt may not have landed: check the pane, then send it if it is not there: herdr --machine macbook agent prompt sv-b1-macbook "cb iam sv-B1@macbook sv/);
  assert.ok(!d.memory.failedAt.has('sv-B1@macbook'));
});

test('#660: capacity status is said once per project, then again after its block clears', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await sql`insert into cb.sessions (machine, pane, actor, last_seen)
    select 'macbook', 'o' || i, 'other-B' || i || '@macbook', now() from generate_series(1, 12) i`;
  const h = fakeHerdr(), d = deps(sup, h.run);
  const cap = (lines: string[]) => lines.filter((l) => /Mac session cap/.test(l));
  assert.equal(cap(await tick(d)).length, 1);
  assert.equal(cap(await tick(d)).length, 0, 'unchanged capacity must not drown later notices');
  assert.equal(cap(await tick({ ...d, dryRun: true })).length, 1, 'dry-run still prints the current blocking plan');
  await sql`update cb.tasks set status = 'done'`;
  assert.equal(cap(await tick(d)).length, 0);
  await card(sql);
  assert.equal(cap(await tick(d)).length, 1, 'a new blocking episode is visible');
});

test('two supervised projects in one tick share the 3 starts and the Mac count', async () => {
  const { sql, sup } = await setup(['sv', 'sw']);
  for (const project of ['sv', 'sv', 'sw', 'sw']) await card(sql, { project });
  let h = fakeHerdr();
  await tick(deps(sup, h.run));
  assert.equal(h.calls.filter((c) => c.args[1] === 'start').length, 3, 'one budget of 3 across projects');
  // 10 sessions already live on the Mac: room for 2 in all, not 2 per project
  await sql`delete from cb.events`;
  await sql`insert into cb.sessions (machine, pane, actor, last_seen) select 'macbook', 'o' || i, 'other-B' || i || '@macbook', now() from generate_series(1, 10) i`;
  h = fakeHerdr();
  const out = await tick(deps(sup, h.run));
  assert.equal(h.calls.filter((c) => c.args[1] === 'start').length, 2, 'the Mac cap of 12 counts the starts planned for the first project');
  assert.match(out.join('\n'), /Mac.*cap.*12.*all projects/);
});

test('a name that failed to start is not retried for 10 minutes', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: 'model missing' }) });
  const d = deps(sup, h.run);
  await tick(d);
  h.live.clear();
  await tick({ ...d, now: Date.now() + 60_000 });
  assert.equal(h.calls.filter((c) => c.args[1] === 'start' && c.args[2] === 'sv-b1-macbook').length, 1); // B2 is tried instead
  const f = (await events(sql, 'failed')).filter((e) => e.data.session === 'sv-B1@macbook');
  assert.equal(f.length, 1);
  assert.equal(f[0].data.note, 'start failed'); // herdr's error text stays in the PC log only
  assert.ok(d.memory.failedAt.has('sv-B1@macbook'));
});

function runnerJson() {
  const dir = mkdtempSync(join(tmpdir(), 'cb-sup-'));
  const cfg = { ...JSON.parse(readFileSync('docs/ops/runner.example.json', 'utf8')), name: 'pc-test' };
  writeFileSync(join(dir, 'runner.json'), JSON.stringify(cfg));
  return join(dir, 'runner.json');
}

test('runner: no beat and its port free, it is started in a herdr tab', async () => {
  const { sql, sup } = await setup();
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run, { runnerConfig: runnerJson(), probe: async () => false }));
  const tab = h.calls.find((c) => c.args[0] === 'tab');
  assert.ok(tab, out.join('\n'));
  assert.equal(tab.m, null);
  assert.deepEqual(tab.args.slice(4), ['--label', 'runner', '--no-focus']);
  assert.ok(has(h.calls, 'pane', 'run', 'p1', 'cb runner'));
  const ev = await events(sql, 'runner');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].project, null);
  assert.equal(ev[0].data.note, 'started');
});

test('runner: an owner-paused or locally stopped runner is left off', async () => {
  const { sql, sup } = await setup();
  const cfg = runnerJson();
  await sql`insert into cb.runners (name, last_seen, mode) values ('pc-test', now() - interval '10 minutes', 'paused')`;
  const h = fakeHerdr(), d = deps(sup, h.run, { runnerConfig: cfg, probe: async () => false });
  await tick(d);
  assert.ok(!h.calls.some((c) => c.args[0] === 'tab'), 'the owner-paused runner must stay off');
  await sql`update cb.runners set mode = 'on', local_state = 'stopped' where name = 'pc-test'`;
  await tick({ ...d, now: d.now + 60_000 });
  assert.ok(!h.calls.some((c) => c.args[0] === 'tab'), 'a completed local drain must stay off');
});

// #3902: the supervisor validates runner.json with the recipes.ts it loaded at start. After the slots cap went to 10 it
// refused the new config ("slots: must be an integer 1-4") and so could not restart a dead runner. A config it refuses
// still names the runner and its port; the runner, started fresh, checks the file with current code itself.
test('runner: a runner.json this supervisor refuses still gets a dead runner restarted, and says why it was refused', async () => {
  const { sup } = await setup();
  const file = runnerJson();
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), slots: 999, futureKey: { x: 1 } }));
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run, { runnerConfig: file, probe: async () => false }));
  assert.ok(out.some((l) => /^runner config: .*(?:slots|futureKey).*the runner checks it again with current code/.test(l)), out.join('\n'));
  assert.ok(has(h.calls, 'pane', 'run', 'p1', 'cb runner'), out.join('\n'));
  // not JSON at all: nothing to go on, nothing started
  writeFileSync(file, '{ nope');
  const h2 = fakeHerdr();
  const out2 = await tick(deps(sup, h2.run, { runnerConfig: file, probe: async () => false }));
  assert.ok(out2.some((l) => l.startsWith('runner config: ')), out2.join('\n'));
  assert.ok(!h2.calls.some((c) => c.args[0] === 'tab'));
});

// #4261 review I1: a tick abandoned at its deadline must not keep acting (start or close seats with its log writes
// failing). An aborted tick stops at its next step: no herdr call, no board write.
test('a tick whose signal is aborted acts on nothing: no herdr call, no supervise_log row', async () => {
  const { sql, sup } = await setup();
  const h = fakeHerdr();
  await assert.rejects(tick(deps(sup, h.run, { runnerConfig: runnerJson(), probe: async () => false, signal: AbortSignal.abort() })), /abort/i);
  assert.deepEqual(h.calls.filter((c) => c.args[0] !== 'agent' || c.args[1] !== 'list'), []);
  assert.equal((await sql`select count(*)::int n from cb.events where kind in ('supervisor', 'runner')`)[0].n, 0);
});

test('runner: a beating runner is left alone; a held port is reported at most hourly', async () => {
  const { sql, sup } = await setup();
  const cfg = runnerJson();
  await sql`insert into cb.runners (name, last_seen) values ('pc-test', now())`;
  const h = fakeHerdr();
  await tick(deps(sup, h.run, { runnerConfig: cfg }));
  assert.equal(h.calls.filter((c) => c.args[0] !== 'agent').length, 0);
  await sql`update cb.runners set last_seen = now() - interval '4 minutes'`;
  const d = deps(sup, h.run, { runnerConfig: cfg, probe: async () => true });
  await tick(d);
  await tick({ ...d, now: Date.now() + 60_000 });
  assert.ok(!h.calls.some((c) => c.args[0] === 'tab' || c.args[0] === 'pane'));
  const ev = await events(sql, 'runner');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].data.note, 'not beating but its port is held');
});

test('runner: a start that does not beat is not retried for 10 minutes; the lead is told hourly', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  const h = fakeHerdr();
  const d = deps(sup, h.run, { runnerConfig: runnerJson(), probe: async () => false });
  await tick(d);
  const out = await tick({ ...d, now: d.now + 60_000 });
  await tick({ ...d, now: d.now + 120_000 });
  assert.equal(h.calls.filter((c) => c.args[0] === 'tab').length, 1, 'no second runner tab within 10 minutes');
  assert.ok(out.includes('runner started 1 min ago and still not beating'), out.join('\n'));
  assert.equal((await tells(sql)).length, 1);
  await tick({ ...d, now: d.now + 11 * 60_000 });
  const tabs = h.calls.filter((c) => c.args[0] === 'tab');
  assert.equal(tabs.length, 2, 'started again after 10 minutes');
  // the dead runner tab it opened before is closed first: that pane only
  const closes = h.calls.filter((c) => c.args[0] === 'pane' && c.args[1] === 'close');
  assert.deepEqual(closes.map((c) => c.args[2]), ['p1']);
  assert.ok(h.calls.indexOf(closes[0]!) < h.calls.indexOf(tabs[1]!));
});

test('runner: only the terminal start error is counted, and the same one twice stops retries', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  const h = fakeHerdr({ read: (pane) => ({ status: 0, stdout: pane === 'p1'
    ? 'Error: EACCES: earlier diagnostic\nlog server: listen EADDRNOTAVAIL: endpoint unavailable'
    : pane === 'p2' ? 'Error: EACCES: earlier diagnostic\nlog server: listen EACCES: endpoint unavailable'
      : 'Error: ENOENT: earlier diagnostic\nlog server: listen EACCES: endpoint unavailable', stderr: '' }) });
  const d = deps(sup, h.run, { runnerConfig: runnerJson(), probe: async () => false });
  await tick(d);
  await tick({ ...d, now: d.now + 4 * 60_000 });
  await tick({ ...d, now: d.now + 11 * 60_000 });
  const different = await tick({ ...d, now: d.now + 12 * 60_000 });
  assert.ok(!different.some((line) => line.includes('failed twice')), different.join('\n'));
  await tick({ ...d, now: d.now + 22 * 60_000 });
  const failed = await tick({ ...d, now: d.now + 23 * 60_000 });
  await tick({ ...d, now: d.now + 34 * 60_000 });
  assert.equal(h.calls.filter((c) => c.args[0] === 'tab').length, 3);
  assert.ok(failed.some((line) => line.includes('EACCES')), failed.join('\n'));
  assert.equal((await tells(sql)).filter((row) => row.summary.includes('EACCES')).length, 1);
});

test('runner: an empty read from a new attempt does not erase the previous failure', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  let secondReads = 0;
  const h = fakeHerdr({ read: (pane) => ({ status: 0, stdout: pane === 'p2' && ++secondReads === 1
    ? '' : 'log server: listen EACCES: address unavailable', stderr: '' }) });
  const d = deps(sup, h.run, { runnerConfig: runnerJson(), probe: async () => false });
  await tick(d);
  await tick({ ...d, now: d.now + 4 * 60_000 });
  await tick({ ...d, now: d.now + 11 * 60_000 });
  await tick({ ...d, now: d.now + 12 * 60_000 });
  const failed = await tick({ ...d, now: d.now + 13 * 60_000 });
  await tick({ ...d, now: d.now + 24 * 60_000 });
  assert.ok(failed.some((line) => line.includes('failed twice with EACCES')), failed.join('\n'));
  assert.equal(h.calls.filter((c) => c.args[0] === 'tab').length, 2);
  assert.equal((await tells(sql)).filter((row) => row.summary.includes('failed twice with EACCES')).length, 1);
});

test('runner: a refused key while reporting a repeated start error propagates and retries the notice without restarting', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  let refuse = true;
  const gated = gate(sup, (text, send, values) => {
    if (text.includes('cb.tell(') && String(values[1]).includes('failed twice') && refuse) {
      refuse = false;
      return Promise.reject(Object.assign(new Error('key refused'), { code: 'CB_KEY_REFUSED' }));
    }
    return send();
  });
  const h = fakeHerdr({ read: () => ({ status: 0, stdout: 'log server: listen EADDRNOTAVAIL: endpoint unavailable', stderr: '' }) });
  const d = deps(gated, h.run, { runnerConfig: runnerJson(), probe: async () => false });
  await tick(d);
  await tick({ ...d, now: d.now + 4 * 60_000 });
  await tick({ ...d, now: d.now + 11 * 60_000 });
  await assert.rejects(() => tick({ ...d, now: d.now + 12 * 60_000 }), (e: any) => e.code === 'CB_KEY_REFUSED');
  await tick({ ...d, now: d.now + 13 * 60_000 });
  assert.equal(h.calls.filter((c) => c.args[0] === 'tab').length, 2);
  assert.equal((await tells(sql)).filter((row) => row.summary.includes('EADDRNOTAVAIL')).length, 1);
});

test('runner: a held port is told to the lead, hourly', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  const d = deps(sup, fakeHerdr().run, { runnerConfig: runnerJson(), probe: async () => true });
  await tick(d);
  await tick({ ...d, now: d.now + 60_000 });
  const t = await tells(sql);
  assert.equal(t.length, 1);
  assert.match(t[0].summary, /runner pc-test is not beating but its port is held/);
});

test('the hold re-check runs after herdr finds the pane, right before /exit', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  let found = false;
  const run: Runner = (m, args) => { if (args[1] === 'get') found = true; return h.run(m, args); };
  // a card lands while herdr is asked for the pane: the next state read must see it
  const hooked = gate(sup, (text, send) => {
    if (!found || !text.includes('supervise_state')) return send();
    found = false;
    return card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' }).then(() => send());
  });
  const out = await tick(deps(hooked, run));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.equal((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null);
});

test('herdr shows the agent working right before /exit: no /exit, the mark is cleared', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  const run: Runner = (m, args) => args[1] === 'get' && h.live.has(args[2]!)
    ? json({ result: { agent: { name: args[2], pane_id: 'w1:p9', agent_status: 'working' } } }) : h.run(m, args);
  const out = await tick(deps(sup, run));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(out.some((l) => /herdr shows it working/.test(l)), out.join('\n'));
  assert.equal((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null);
});

test('a name herdr lists but cannot find is not tried again for 10 minutes', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  let gets = 0;
  const run: Runner = (m, args) => (args[1] === 'get' ? (gets++, GONE) : h.run(m, args));
  const d = deps(sup, run);
  const out = await tick(d);
  assert.ok(out.includes('could not close sv-B1@macbook: herdr does not show it'), out.join('\n'));
  await tick({ ...d, now: d.now + 60_000 });
  assert.equal(gets, 1);
  await tick({ ...d, now: d.now + 11 * 60_000 });
  assert.equal(gets, 2);
});

test('a restore that fails writes a restore event, is not down again next tick, and is tried again after 10 minutes', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B2@macbook', 'builder', { live: false });
  await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' });
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: 'model missing' }) });
  const d = deps(sup, h.run);
  await tick(d);
  const r = await events(sql, 'restore');
  assert.equal(r.length, 1);
  assert.equal(r[0].data.note, 'start failed');
  assert.equal((await events(sql, 'failed')).length, 1);
  const starts = () => h.calls.filter((c) => c.args[1] === 'start' && c.args[2] === 'sv-b2-macbook').length;
  h.live.clear(); // the failed start left nothing running
  const out = await tick({ ...d, now: d.now + 60_000 });
  assert.equal((await events(sql, 'down_again')).length, 0, out.join('\n'));
  assert.equal(starts(), 1);
  h.live.clear();
  await tick({ ...d, now: d.now + 11 * 60_000 });
  assert.equal(starts(), 2);
  assert.equal((await events(sql, 'down_again')).length, 0);
});

test('one bad project does not stop the others', async () => {
  const { sql, sup } = await setup(['sv', 'sw']);
  await card(sql, { project: 'sw' });
  await sql`update cb.projects set squad = '{"supervise": true}' where slug = 'sv'`;
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run));
  assert.ok(out.some((l) => l.startsWith('sv: ')), out.join('\n'));
  assert.ok(h.calls.some((c) => c.args[1] === 'start' && c.args[2] === 'sw-b1-macbook'), out.join('\n'));
});

test('a project whose own machine (herdr null) is not this machine is skipped, said once an hour', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, machines: { ...SQUAD.machines, 'not-this-pc': { herdr: null, repo: '/r', board: '/b' } } })}, 'ahmed')`;
  await card(sql);
  const h = fakeHerdr();
  const d = deps(sup, h.run);
  const out = [...await tick(d), ...await tick({ ...d, now: d.now + 60_000 })];
  assert.equal(h.calls.length, 0, JSON.stringify(h.calls));
  assert.equal(out.filter((l) => l.includes('not-this-pc')).length, 1, out.join('\n'));
  assert.equal((await sql`select count(*)::int as n from cb.events where actor = 'supervisor'`)[0].n, 0);
});

test('a throw between the mark and /exit clears the mark', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  let found = false;
  const run: Runner = (m, args) => { if (args[1] === 'get') found = true; return h.run(m, args); };
  // the re-check after herdr found the pane fails (the board dropped the connection)
  const hooked = gate(sup, (text, send) => (found && text.includes('supervise_state') ? Promise.reject(new Error('connection lost')) : send()));
  const out = await tick(deps(hooked, run));
  assert.ok(out.some((l) => /sv: tick failed: connection lost/.test(l)), out.join('\n'));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.equal((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null);
});

test('a name blocked again after its blocked agent is gone tells the lead again', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await session(sql, 'orch@macbook', 'lead');
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_ready"}}' }) });
  const d = deps(sup, h.run);
  await tick(d);
  assert.ok(d.memory.blockedTold.has('sv-B1@macbook'));
  h.live.clear(); // a person closed the blocked pane
  const out = await tick({ ...d, now: d.now + 60_000 });
  assert.equal(h.calls.filter((c) => c.args[1] === 'start' && c.args[2] === 'sv-b1-macbook').length, 2, out.join('\n'));
  assert.equal((await tells(sql)).length, 2);
});

test('a launch whose prompt lists repo folders: the lead is told the command is in the PC log, the board keeps no path', async () => {
  const { sql, sup } = await setup();
  const RQ = {
    machines: { macbook: { herdr: 'macbook', board: '/Users/me/board' } },
    repos: { api: { home: true, paths: { macbook: '/Users/me/Work/rq/api' } }, web: { paths: { macbook: '/Users/me/Work/rq/web' } } },
    areas: [], supervise: true,
    roles: { lead: { count: 1, model: 'opus', machine: 'macbook' }, qa: { count: 1, model: 'sonnet', machine: 'macbook' },
             builder: { count: { api: 1, web: 1 }, model: 'sonnet', machine: 'macbook' }, reviewer: { count: { api: 1, web: 1 }, model: 'opus', machine: 'macbook' } },
  };
  await sql`select cb.ensure_project('rq'), cb.project_pipeline('rq', true, 'ahmed')`;
  await sql`select cb.squad_set('rq', ${sql.json(RQ)}, 'ahmed')`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen) values ('macbook', 'pl', 'orch@macbook', 'rq', 'lead', now())`;
  await card(sql, { project: 'rq', stage: 'qa' });
  await card(sql, { project: 'rq', stage: 'build' }); // no repos named: nobody's, so no builder starts
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: '{"error":{"code":"agent_not_ready"}}' }) });
  const out = await tick(deps(sup, h.run));
  const t = await tells(sql);
  assert.equal(t.length, 1, out.join('\n'));
  assert.match(t[0].summary, /^supervisor: rq-Q1@macbook waits on a startup dialog in herdr pane p\d+ on macbook\. Answer it there, then run the prompt command the supervisor printed in the PC log\.$/);
  assert.ok(!/\/Users\//.test(t[0].summary));
  // the full command, repo folders included, is in the PC log
  assert.ok(out.some((l) => l.includes('herdr --machine macbook agent prompt rq-q1-macbook "cb iam rq-Q1@macbook rq --role qa') && l.includes('Repos: api /Users/me/Work/rq/api, web /Users/me/Work/rq/web')), out.join('\n'));
});

// ---------------- #4559 slice 3 (Q3018): disable winds the seats down, enable restores the holders
test('a disabled project: its idle holder is closed and keeps its card; enable restores it, even after a recent restore', async () => {
  const { sql, sup } = await setup();
  const B1 = 'sv-B1@macbook';
  await session(sql, B1, 'builder', { startedMin: 30 });
  const id = await card(sql, { assignee: B1, status: 'in_progress' });
  await sql`update cb.events set at = now() - interval '30 minutes' where actor = ${B1}`;
  // restored 5 minutes ago: without the enable, a seat down again now would be left for a person
  await call('supervise_log', { project: 'sv', what: 'restore', session: B1, note: 'builder' }, sup);
  await sql`update cb.events set at = now() - interval '5 minutes' where actor = 'supervisor' and data ->> 'what' = 'restore'`;
  const held = () => call('supervise_mark', { actor: B1, closing: true }, sup);
  assert.equal(await held(), false, 'an enabled project: a holder is never closed');

  await sql`select cb.project_state('sv', 'disabled', 'ahmed')`;
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  assert.deepEqual((await tick(deps(sup, h.run))).filter((l) => /clos/.test(l)), [], 'just disabled: it has 10 minutes');
  await sql`update cb.projects set state_at = now() - interval '11 minutes' where slug = 'sv'`;
  await sql`update cb.events set at = now() - interval '30 minutes' where actor = ${B1}`;
  const out = await tick(deps(sup, h.run));
  assert.ok(has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(out.includes(`closed ${B1}`), out.join('\n'));
  assert.equal((await sql`select assignee from cb.tasks where id = ${id}`)[0].assignee, B1, 'the card stays its');
  assert.deepEqual((await events(sql, 'close')).map((e: any) => e.data.note), ['project disabled']);
  assert.ok(!h.calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'start'), 'nothing starts in a disabled project');

  await sql`select cb.project_state('sv', 'enabled', 'ahmed')`;
  await sql`update cb.sessions set last_seen = now() - interval '10 minutes' where actor = ${B1}`;
  const back = fakeHerdr();
  const again = await tick(deps(sup, back.run));
  assert.ok(again.some((l) => l.endsWith(`restored ${B1}`)), again.join('\n'));
});

test('a project enabled again between the plan and the close keeps its holder', async () => {
  const { sql, sup } = await setup();
  const B1 = 'sv-B1@macbook';
  await session(sql, B1, 'builder', { startedMin: 30 });
  await card(sql, { assignee: B1, status: 'in_progress' });
  await sql`select cb.project_state('sv', 'disabled', 'ahmed')`;
  await sql`update cb.projects set state_at = now() - interval '11 minutes' where slug = 'sv'`;
  await sql`update cb.events set at = now() - interval '30 minutes' where actor = ${B1}`;
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  // Ahmed enables it right after the supervisor has marked the seat closing, before it sends /exit
  let marked = false;
  const gated = gate(sup, (text, send) => {
    if (marked || !text.includes('supervise_mark')) return send();
    marked = true;
    return send().then(async (rows: any) => { await sql`select cb.project_state('sv', 'enabled', 'ahmed')`; return rows; });
  });
  const out = await tick(deps(gated, h.run));
  assert.ok(marked, out.join('\n'));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(out.includes(`skip closing ${B1}: sv is enabled again`), out.join('\n'));
  assert.equal((await sql`select closing_at from cb.sessions where actor = ${B1}`)[0].closing_at, null, 'the mark is cleared');
});

test('a disabled project: two closes a tick, and a seat the board will not close takes no place from the others', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, count: 4 } } })}, 'ahmed')`;
  const seats = [1, 2, 3, 4].map((n) => `sv-B${n}@macbook`);
  const h = fakeHerdr();
  for (const [i, s] of seats.entries()) { await session(sql, s, 'builder', { startedMin: 30 }); h.live.set(`sv-b${i + 1}-macbook`, `w1:p${i + 1}`); }
  await sql`select cb.ensure_project('other')`;
  await card(sql, { project: 'other', assignee: seats[0], status: 'in_progress' }); // a card of an enabled project
  await sql`update cb.events set at = now() - interval '30 minutes' where actor = any(${seats})`;
  await sql`select cb.project_state('sv', 'disabled', 'ahmed')`;
  await sql`update cb.projects set state_at = now() - interval '11 minutes' where slug = 'sv'`;
  const d = deps(sup, h.run);
  const closed = (out: string[]) => out.filter((l) => l.startsWith('closed '));
  const first = await tick(d);
  assert.deepEqual(closed(first), [`closed ${seats[1]}`, `closed ${seats[2]}`], first.join('\n'));
  assert.ok(first.includes(`skip closing ${seats[0]}: it holds work or has no session`), first.join('\n'));
  const second = await tick(d);
  assert.deepEqual(closed(second), [`closed ${seats[3]}`], second.join('\n'));
  assert.ok(!second.some((l) => l.includes(seats[0]!)), 'the refusal is not repeated every tick');
});

// ---------------- #4787: a seat stopped by its model's quota
const BANNER = 'Claude usage limit reached. Your limit will reset at 5pm.\n> \n? for shortcuts';
const paneReads = (calls: Call[]) => calls.filter((c) => c.args[0] === 'pane' && c.args[1] === 'read');
const screen = (text: string) => () => ({ status: 0, stdout: text, stderr: '' });
// the pane with this id shows the banner, every other one an empty prompt
const onPane = (id: string, text = BANNER) => (pane: string) => ({ status: 0, stdout: pane === id ? text : '> ', stderr: '' });
// a lead and one builder holding a card (so the planner closes nothing), both running in herdr
async function stopSetup() {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  await session(sql, 'sv-B1@macbook', 'builder');
  await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' });
  return { sql, sup };
}
const running = (h: ReturnType<typeof fakeHerdr>) => { h.live.set('orch-macbook', 'w1:p1'); h.live.set('sv-b1-macbook', 'w1:p9'); };

test("#4787: an idle seat showing its CLI's limit message tells the lead once per stop", async () => {
  const { sql, sup } = await stopSetup();
  const h = fakeHerdr({ read: onPane('w1:p9') });
  running(h);
  const d = deps(sup, h.run);
  const out = await tick(d);
  const read = paneReads(h.calls).find((c) => c.args[2] === 'w1:p9');
  assert.ok(read, out.join('\n'));
  assert.deepEqual([read.m, read.args.slice(3)], ['macbook', ['--source', 'recent-unwrapped', '--lines', '40', '--format', 'text']]);
  const told = await tells(sql);
  assert.equal(told.length, 1, out.join('\n'));
  assert.match(told[0].summary, /sv-B1@macbook looks stopped by its model's quota/);
  assert.match(told[0].summary, /herdr pane w1:p9 on macbook/);
  assert.match(told[0].summary, /holds 1 card/);
  assert.ok(!told[0].summary.includes('reset at 5pm'), 'no pane text on the board');
  assert.deepEqual((await events(sql, 'quota')).map((e: any) => [e.data.session, e.data.note, e.project]), [['sv-B1@macbook', 'herdr pane w1:p9', 'sv']]);
  assert.ok(out.some((l) => l.startsWith('sv-B1@macbook looks stopped by its quota')), out.join('\n'));
  assert.ok(!h.calls.some((c) => c.args[0] === 'pane' && c.args[1] === 'close') && !has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), 'nothing is closed');

  await tick(d);
  await tick(deps(sup, h.run)); // a restarted supervisor: the board remembers it
  assert.equal((await tells(sql)).length, 1, 'said once');
  assert.equal((await events(sql, 'quota')).length, 1);

  // the seat did something on the board, then stopped again: a new stop
  await sql`insert into cb.events (actor, project, kind, summary) values ('sv-B1@macbook', 'sv', 'note', 'working again')`;
  await tick(d);
  assert.equal((await tells(sql)).length, 2);
  assert.equal((await events(sql, 'quota')).length, 2);
});

test('#4787: a working seat is not read; a rate limit, ordinary output and text far above the last lines are no stop', async () => {
  const { sql, sup } = await stopSetup();
  const working = fakeHerdr({ status: 'working', read: screen(BANNER) });
  running(working);
  await tick(deps(sup, working.run));
  assert.deepEqual(paneReads(working.calls), []);
  const far = `${BANNER.split('\n')[0]}\n\n${Array.from({ length: 30 }, (_, i) => `later line ${i}`).join('\n')}`;
  for (const text of ['API Error: 429 rate limit exceeded\n> ', 'all fine here\n> ', far, '']) {
    const h = fakeHerdr({ read: screen(text) });
    running(h);
    await tick(deps(sup, h.run));
    assert.ok(paneReads(h.calls).length > 0, 'an idle seat is read');
  }
  assert.equal((await tells(sql)).length, 0);
  assert.equal((await events(sql, 'quota')).length, 0);
});

test('#4787: a stopped lead is logged for the digest, not told', async () => {
  const { sql, sup } = await stopSetup();
  const h = fakeHerdr({ read: onPane('w1:p1') });
  running(h);
  await tick(deps(sup, h.run));
  assert.deepEqual((await events(sql, 'quota')).map((e: any) => e.data.session), ['orch@macbook']);
  assert.equal((await tells(sql)).length, 0);
});

test("#4787: another agent's seat is judged by its own adapter; the retry time and the seat's backups are named", async () => {
  const { sql, sup } = await stopSetup();
  const fallback = [{ agent: 'claude', model: 'haiku' }];
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, fallback } } })}, 'ahmed')`;
  await sql`update cb.sessions set agent = 'codex' where actor = 'sv-B1@macbook'`;
  process.env.CB_MCP_GATE_OK = 'codex';
  try {
    const h = fakeHerdr({ read: onPane('w1:p9', 'You’ve hit your usage limit. Try again in 2 hours 5 minutes.\n> ') });
    running(h);
    await tick(deps(sup, h.run));
  } finally { delete process.env.CB_MCP_GATE_OK; }
  const [told] = await tells(sql);
  assert.match(told!.summary, /retry in about 125 min/);
  assert.match(told!.summary, /Backups named for the seat: haiku/);
});

test('#4787: a dry run reads panes, says what it would say and writes nothing', async () => {
  const { sql, sup } = await stopSetup();
  const h = fakeHerdr({ read: onPane('w1:p9') });
  running(h);
  const out = await tick(deps(sup, h.run, { dryRun: true }));
  assert.ok(out.includes('would say sv-B1@macbook looks stopped by its quota'), out.join('\n'));
  assert.equal((await tells(sql)).length, 0);
  assert.equal((await events(sql, 'quota')).length, 0);
});

// ---------------- #6689: seats the squad file did not start: a short herdr name, a machine it does not name
// agy's third-party quota stop as it stands after a delivered message (the glyph, the reset, the error id, the input box)
const AGY_RULE = '─'.repeat(60);
const AGY_STOP = ['⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h15m3s.',
  'Error ID: 00000000-0000-0000-0000-000000000000-1', '', AGY_RULE, '>', AGY_RULE,
  '? for shortcuts                                                   Claude Opus 5.5 · high'].join('\n');
/** A herdr that lists, per machine label, the agents given (name, pane, kind, status) and shows AGY_STOP in the stopped panes. */
function handHerdr(agents: Record<string, { name: string; pane_id: string; agent: string; agent_status: string }[]>, stopped: string[]) {
  const calls: Call[] = [];
  const run: Runner = (m, args) => {
    calls.push({ m, args });
    const [a, b, x] = args;
    if (a === 'agent' && b === 'list') return json({ result: { agents: agents[m ?? 'local'] ?? [] } });
    if (a === 'pane' && b === 'read') return { status: 0, stdout: stopped.includes(`${m}/${x}`) ? AGY_STOP : '> ', stderr: '' };
    return OK;
  };
  return { calls, run };
}
// agy seats are read here: the MCP gate (#4392) is set where the supervisor runs, as on a machine that runs them
const agyTick = async (d: Parameters<typeof tick>[0]) => {
  process.env.CB_MCP_GATE_OK = 'agy';
  try { return await tick(d); } finally { delete process.env.CB_MCP_GATE_OK; }
};
// a project whose squad the supervisor does not run (as a pipeline lead's own squad): its seats are only read and told of
async function handSetup() {
  const { sql, sup } = await setup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, supervise: false })}, 'ahmed')`;
  await session(sql, 'orch@macbook', 'lead');
  return { sql, sup };
}
const handSession = (sql: any, actor: string, machine: string, pane: string, o: { live?: boolean; agent?: string } = {}) =>
  sql`insert into cb.sessions (machine, pane, actor, project, role, started_at, last_seen, agent)
      values (${machine}, ${pane}, ${actor}, 'sv', 'reviewer', now(), now() - make_interval(mins => ${o.live === false ? 10 : 0}), ${o.agent ?? 'agy'})`;

test('#6689: a squad seat started by hand under a short herdr name is found by its pane: its quota stop is told, with its reset', async () => {
  const { sql, sup } = await handSetup();
  await session(sql, 'sv-B1@macbook', 'builder', { agent: 'agy' });
  await sql`update cb.sessions set pane = 'w5:p9' where actor = 'sv-B1@macbook'`;
  await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' });
  const h = handHerdr({ macbook: [{ name: 'orch-macbook', pane_id: 'orch@macbook', agent: 'claude', agent_status: 'idle' },
    { name: 'b1', pane_id: 'w5:p9', agent: 'agy', agent_status: 'done' }] }, ['macbook/w5:p9']);
  const out = await agyTick(deps(sup, h.run));
  const [told] = await tells(sql);
  assert.match(told?.summary ?? '', /sv-B1@macbook looks stopped by its model's quota: herdr pane w5:p9 on macbook/, out.join('\n'));
  const [ev] = await events(sql, 'quota');
  assert.equal(ev?.data.session, 'sv-B1@macbook');
  const left = (Date.parse(ev.data.until) - Date.now()) / 1000;
  assert.ok(Math.abs(left - (3 * 3600 + 15 * 60 + 3)) < 120, `until is the parsed reset from now: ${ev.data.until}`);
});

test('#6689: a live seat bound to the project on a machine the squad file does not name is read on that herdr: told, and shown in cb sessions', async () => {
  const { sql, sup } = await handSetup();
  await handSession(sql, 'R5@devbox', 'devbox', 'w5:p1N');
  const h = handHerdr({ macbook: [{ name: 'orch-macbook', pane_id: 'orch@macbook', agent: 'claude', agent_status: 'idle' }],
    devbox: [{ name: 'r5', pane_id: 'w5:p1N', agent: 'agy', agent_status: 'done' }] }, ['devbox/w5:p1N']);
  const out = await agyTick(deps(sup, h.run));
  assert.ok(paneReads(h.calls).some((c) => c.m === 'devbox' && c.args[2] === 'w5:p1N'), out.join('\n'));
  const [told] = await tells(sql);
  assert.match(told?.summary ?? '', /R5@devbox looks stopped by its model's quota: herdr pane w5:p1N on devbox/, out.join('\n'));
  assert.ok(!told.summary.includes('Third-party'), 'no pane text on the board');
  const [row] = (await sql`select cb.sessions_overview('sv') as j`)[0].j.filter((r: any) => r.actor === 'R5@devbox');
  assert.equal(row.stuck, 'quota');
  assert.ok(Math.abs((Date.parse(row.quota_until) - Date.now()) / 1000 - 11703) < 120, row.quota_until);
});

test('#6689: a seat on an unnamed machine is read only while live, and never through an agent of another kind in its pane', async () => {
  const { sql, sup } = await handSetup();
  await handSession(sql, 'R6@devbox', 'devbox', 'w5:p2', { live: false });
  await handSession(sql, 'R7@devbox', 'devbox', 'w5:p3');
  const h = handHerdr({ macbook: [{ name: 'orch-macbook', pane_id: 'orch@macbook', agent: 'claude', agent_status: 'idle' }],
    devbox: [{ name: 'r6', pane_id: 'w5:p2', agent: 'agy', agent_status: 'done' }, { name: 'x7', pane_id: 'w5:p3', agent: 'claude', agent_status: 'done' }] },
  ['devbox/w5:p2', 'devbox/w5:p3']);
  const out = await agyTick(deps(sup, h.run));
  assert.deepEqual(paneReads(h.calls).filter((c) => c.m === 'devbox'), [], out.join('\n'));
  assert.equal((await events(sql, 'quota')).length, 0);
});

test("#6689: a squad seat that is not live is never matched by its old pane: another agent may run there now", async () => {
  const { sql, sup } = await handSetup();
  await session(sql, 'sv-B1@macbook', 'builder', { agent: 'agy', live: false });
  await sql`update cb.sessions set pane = 'w5:p9' where actor = 'sv-B1@macbook'`;
  const h = handHerdr({ macbook: [{ name: 'orch-macbook', pane_id: 'orch@macbook', agent: 'claude', agent_status: 'idle' },
    { name: 'someone-else', pane_id: 'w5:p9', agent: 'agy', agent_status: 'done' }] }, ['macbook/w5:p9']);
  const out = await agyTick(deps(sup, h.run));
  assert.deepEqual(paneReads(h.calls).filter((c) => c.args[2] === 'w5:p9'), [], out.join('\n'));
  assert.equal((await events(sql, 'quota')).length, 0);
});

test('#6689: a quota note without a reset is a plain stop; the reset is checked by the board', async () => {
  const { sql, sup } = await handSetup();
  await handSession(sql, 'R5@devbox', 'devbox', 'w5:p1N');
  await call('supervise_log', { project: 'sv', what: 'quota', session: 'R5@devbox', note: 'herdr pane w5:p1N' }, sup);
  const [row] = (await sql`select cb.sessions_overview('sv') as j`)[0].j.filter((r: any) => r.actor === 'R5@devbox');
  assert.deepEqual([row.stuck, row.quota_until], ['quota', null]);
  for (const retry_s of [0, -5, 8 * 86400]) {
    await assert.rejects(call('supervise_log', { project: 'sv', what: 'quota', session: 'R5@devbox', note: null, retry_s }, sup), /retry_s/);
  }
  await assert.rejects(call('supervise_log', { project: 'sv', what: 'start', session: 'R5@devbox', note: null, retry_s: 60 }, sup), /retry_s/);
});

test('#6689 review: a seat on a machine no squad file names, seen stopped at two checks in a row in a supervised squad with automatic backup on, is only told: no close, start or switch', async () => {
  const { sql, sup } = await setup(); // SQUAD: supervise true
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, fallback: [HAIKU] } } })}, 'ahmed')`;
  await sql`select cb.project_auto_backup('sv', true, 'ahmed')`;
  await session(sql, 'orch@macbook', 'lead');
  await handSession(sql, 'R5@devbox', 'devbox', 'w5:p1N');
  await card(sql, { assignee: 'R5@devbox', status: 'in_progress' });
  const h = handHerdr({ macbook: [{ name: 'orch-macbook', pane_id: 'orch@macbook', agent: 'claude', agent_status: 'idle' }],
    devbox: [{ name: 'r5', pane_id: 'w5:p1N', agent: 'agy', agent_status: 'done' }] }, ['devbox/w5:p1N']);
  const d = deps(sup, h.run);
  const first = await agyTick(d);
  assert.equal(d.memory.sighted.get('R5@devbox'), 'w5:p1N', `the banner stands where agy prints it: ${first.join('\n')}`);
  const second = await agyTick(d);
  assert.equal(d.memory.sighted.get('R5@devbox'), 'w5:p1N', 'seen again at the next check, in the same pane');
  const out = [...first, ...second].join('\n');
  assert.deepEqual((await events(sql, 'quota')).map((e: any) => e.data.session), ['R5@devbox'], out);
  assert.equal((await tells(sql)).length, 1, 'the lead is told once');
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0], out);
  // not even tried: a close begins with herdr's agent get, and says what it did or skipped
  assert.deepEqual(h.calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'get'), [], out);
  assert.ok(![...first, ...second].some((l) => /\b(clos\w*|switch\w*)\b/i.test(l)), out);
  assert.ok(!h.calls.some((c) => c.args[0] === 'pane' && c.args[1] === 'close'), 'no pane is closed');
  assert.deepEqual([(await events(sql, 'switch')).length, (await events(sql, 'close')).length, (await events(sql, 'start')).length], [0, 0, 0], out);
  assert.equal((await sql`select count(*)::int as n from cb.seat_backups`)[0].n, 0);
  assert.equal((await sql`select count(*)::int as n from cb.sessions where closing_at is not null`)[0].n, 0, 'never marked closing');
});

// ---------------- #4787 (Q3157): the switch to a backup, where Ahmed turned it on
const HAIKU = { agent: 'claude', model: 'haiku' }, OPUS = { agent: 'claude', model: 'opus' };
async function switchSetup(fallback: object[] = [HAIKU], on = true) {
  const { sql, sup } = await stopSetup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, ...(fallback.length ? { fallback } : {}) } } })}, 'ahmed')`;
  if (on) await sql`select cb.project_auto_backup('sv', true, 'ahmed')`;
  // every pane but the lead's (w1:p1) shows the banner: the builder's first pane and each one a switch opens
  const h = fakeHerdr({ read: (pane) => ({ status: 0, stdout: pane === 'w1:p1' ? '> ' : BANNER, stderr: '' }) });
  running(h);
  return { sql, sup, h, d: deps(sup, h.run) };
}
const exits = (calls: Call[]) => calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'prompt' && c.args[3] === '/exit').map((c) => c.args[2]);
const starts = (calls: Call[]) => calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'start');
const prompts = (calls: Call[]) => calls.filter((c) => c.args[0] === 'agent' && c.args[1] === 'prompt' && c.args[3] !== '/exit').map((c) => c.args[3]!);
// the seat the supervisor started binds, as its first prompt tells it to
const binds = (sql: any, h: ReturnType<typeof fakeHerdr>, model: string) =>
  sql`select cb.iam('macbook', ${h.live.get('sv-b1-macbook')!}, 'sv-B1@macbook', 'sv', 'builder', model => ${model})`;
const holder = async (sql: any) => (await sql`select assignee from cb.tasks where status = 'in_progress'`)[0].assignee;
const said = async (sql: any, re: RegExp) => (await tells(sql)).filter((t) => re.test(t.summary)).length;

test('#4787: the second check that sees the stop switches the seat to its backup, which resumes its card', async () => {
  const { sql, h, d } = await switchSetup();
  await tick(d);
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0], 'one sighting closes nothing');
  assert.equal(await said(sql, /next check.*switches it to haiku/), 1);
  const out = await tick(d);
  assert.deepEqual(exits(h.calls), ['sv-b1-macbook'], out.join('\n'));
  assert.ok(has(h.calls, 'pane', 'close', 'w1:p9'), out.join('\n'));
  const [start] = starts(h.calls);
  assert.ok(start && start.args.join(' ').includes('--model haiku'), out.join('\n'));
  assert.ok(prompts(h.calls).some((p) => p.startsWith('cb iam sv-B1@macbook sv --role builder --model haiku') && p.endsWith('then cb resume')), out.join('\n'));
  assert.equal(await holder(sql), 'sv-B1@macbook', 'the card stays its');
  assert.deepEqual((await events(sql, 'switch')).map((e: any) => [e.data.session, e.data.note]), [['sv-B1@macbook', 'sonnet to haiku']]);
  assert.equal((await sql`select model from cb.seat_backups where actor = 'sv-B1@macbook'`)[0].model, 'haiku');
  assert.equal(await said(sql, /switched sv-B1@macbook from sonnet to haiku/), 1);

  // bound on the backup, holding nothing and quiet 6 minutes: not restarted back onto the seat's own model
  await binds(sql, h, 'haiku');
  await sql`update cb.tasks set assignee = null, status = 'done'`;
  await sql`update cb.events set at = now() - interval '6 minutes' where actor = 'sv-B1@macbook'`;
  await sql`update cb.sessions set started_at = now() - interval '6 minutes' where actor = 'sv-B1@macbook'`;
  const quiet = fakeHerdr();
  quiet.live.set('orch-macbook', 'w1:p1'); quiet.live.set('sv-b1-macbook', 'p1');
  const later = await tick(deps(d.sql, quiet.run));
  assert.deepEqual([exits(quiet.calls), starts(quiet.calls).length], [[], 0], later.join('\n'));
});

test('#6865: a done Codex backup returns at its empty placeholder; a draft and dry-run leave its pane alone', async (t) => {
  process.env.CB_MCP_GATE_OK = 'codex';
  t.after(() => { delete process.env.CB_MCP_GATE_OK; });
  const { sql, sup, h } = await switchSetup([{ agent: 'codex', model: 'gpt-6.1-sol' }]);
  const [{ squad }] = await sql`select squad from cb.projects where slug = 'sv'`;
  await call('seat_switch', { project: 'sv', actor: 'sv-B1@macbook', n: 1, planned: squad }, sup);
  await sql`select cb.iam('macbook', ${h.live.get('sv-b1-macbook')!}, 'sv-B1@macbook', 'sv', 'builder', model => 'gpt-6.1-sol', agent => 'codex')`;
  await sql`update cb.seat_backups set reset_at = now() - interval '1 minute' where project = 'sv' and actor = 'sv-B1@macbook'`;
  let screen = dismissedMenu + ' about this draft';
  const backup = fakeHerdr({ status: 'done', read: () => ({ status: 0, stdout: screen, stderr: '' }) });
  for (const [name, pane] of h.live) backup.live.set(name, pane);
  const run: Runner = (m, args, timeout) => {
    const r = backup.run(m, args, timeout);
    if (args[0] === 'pane' && args[1] === 'read' && args.includes('ansi') && placeholder)
      return { ...r, stdout: screen.replace('› Ask Codex to do anything', '› \x1b[2mAsk Codex to do anything\x1b[0m') };
    if (args[0] === 'agent' && args[1] === 'get' && r.status === 0)
      return json({ agent: { pane_id: backup.live.get(args[2]!), agent_status: 'done' } });
    return r;
  };
  let placeholder = false;
  const returning = deps(sup, run);
  await tick(returning);
  screen = '› Draft release notes\n  >\ngpt-6.1-sol';
  await tick(returning);
  assert.equal(exits(backup.calls).length, 0, 'the quote marker continues a multiline draft');
  assert.equal((await sql`select count(*)::int as n from cb.seat_returns`)[0].n, 0);
  const footer = '  gpt-6.1-sol high · 95% left';
  screen = '›\n  gpt-6.1-sol needs release notes before rollout\n' + footer;
  await tick(returning);
  assert.equal(exits(backup.calls).length, 0, 'a draft continuation can start with the model name');
  assert.equal((await sql`select count(*)::int as n from cb.seat_returns`)[0].n, 0);
  screen = dismissedMenu + '\n' + footer;
  await tick(returning); // identical words typed into the input field
  assert.equal(exits(backup.calls).length, 0);
  placeholder = true;
  await tick({ ...returning, dryRun: true });
  assert.equal(exits(backup.calls).length, 0);
  assert.equal((await sql`select count(*)::int as n from cb.seat_returns`)[0].n, 0);
  // A new supervisor can resume after the close, including a pause set just before the start.
  const interrupted = gate(sup, async (text, send, values) => {
    if (text.includes('seat_return') && values.includes('start'))
      await sql`select cb.supervisor_rule_set('sv', 'paused', 'true', 'ahmed')`;
    return send();
  });
  const out = await tick({ ...returning, sql: interrupted });
  assert.deepEqual(exits(backup.calls), ['sv-b1-macbook'], out.join('\n'));
  assert.equal(starts(backup.calls).length, 0);
  await sql`select cb.supervisor_rule_set('sv', 'paused', null, 'ahmed')`;
  const recovered = await tick(deps(sup, run));
  assert.ok(starts(backup.calls)[0]?.args.includes('sonnet'), recovered.join('\n'));
  assert.equal(exits(backup.calls).length, 1);
  assert.equal(await holder(sql), 'sv-B1@macbook');
  await binds(sql, backup, 'sonnet');
  await tick(returning);
  assert.equal(starts(backup.calls).length, 1);
  assert.equal((await sql`select phase from cb.seat_returns where actor = 'sv-B1@macbook'`)[0].phase, 'done');
});

test('#6865: the next sweep resumes a claim whose backup disappeared before the close', async () => {
  const { sql, sup, h, d } = await switchSetup();
  await tick(d); await tick(d);
  await binds(sql, h, 'haiku');
  const pane = h.live.get('sv-b1-macbook')!;
  const [backup] = await sql`update cb.seat_backups set reset_at = now() - interval '1 minute'
    where project = 'sv' and actor = 'sv-B1@macbook' returning reset_at::text as reset`;
  assert.equal(await call('seat_return', { project: 'sv', actor: 'sv-B1@macbook', reset_at: backup.reset, step: 'claim', pane, idle: true }, sup), true);
  h.live.delete('sv-b1-macbook');
  h.calls.length = 0;
  const out = await tick(deps(sup, h.run));
  assert.ok(starts(h.calls)[0]?.args.includes('sonnet'), out.join('\n'));
  assert.deepEqual(exits(h.calls), []);
  await binds(sql, h, 'sonnet');
  await tick(deps(sup, h.run));
  assert.equal(starts(h.calls).length, 1);
  assert.equal((await sql`select phase from cb.seat_returns where actor = 'sv-B1@macbook'`)[0].phase, 'done');
});

test('#4787: the switch off, or anything the seat does on the board between two checks, closes nothing', async () => {
  const off = await switchSetup([HAIKU], false);
  await tick(off.d); await tick(off.d); await tick(off.d);
  assert.deepEqual([exits(off.h.calls), starts(off.h.calls).length], [[], 0]);
  assert.equal(await said(off.sql, /Nothing was switched or closed/), 1);

  const busy = await switchSetup();
  await tick(busy.d);
  await busy.sql`insert into cb.events (actor, project, kind, summary) values ('sv-B1@macbook', 'sv', 'note', 'working again')`;
  await tick(busy.d); // a first sighting again
  assert.deepEqual(exits(busy.h.calls), []);
});

test('#4787: the switch on in a squad the supervisor does not run: told, never switched', async () => {
  const { sql, sup, h } = await switchSetup();
  const { version: _v, ...squad } = (await sql`select cb.squad_get('sv', true) as s`)[0].s;
  await sql`select cb.squad_set('sv', ${sql.json({ ...squad, supervise: false })}, 'ahmed')`;
  const d = deps(sup, h.run);
  await tick(d); await tick(d);
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0]);
  assert.equal(await said(sql, /Nothing was switched or closed/), 1);
});

// #4877 (Q3232): a squad #4806 supervises with no stages switches too
test('#4877: a supervised squad with no stages: its quota-stopped seat moves to the backup and the lead is told', async () => {
  const { sql, h, d } = await switchSetup();
  await sql`select cb.project_pipeline('sv', false, 'ahmed')`;
  await tick(d);
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0], 'one sighting closes nothing');
  assert.deepEqual([await said(sql, /next check.*switches it to haiku/), await said(sql, /Nothing was switched or closed/)], [1, 0]);
  const out = await tick(d);
  assert.deepEqual(exits(h.calls), ['sv-b1-macbook'], out.join('\n'));
  const [start] = starts(h.calls);
  assert.ok(start && start.args.join(' ').includes('--model haiku'), out.join('\n'));
  assert.equal(await holder(sql), 'sv-B1@macbook', 'the card stays its');
  assert.deepEqual((await events(sql, 'switch')).map((e: any) => [e.data.session, e.data.note]), [['sv-B1@macbook', 'sonnet to haiku']]);
  assert.equal((await sql`select model from cb.seat_backups where actor = 'sv-B1@macbook'`)[0].model, 'haiku');
  assert.equal(await said(sql, /switched sv-B1@macbook from sonnet to haiku/), 1);
});

test("#4787: quota words that are not in the CLI's banner spot are told, never switched", async () => {
  const { sql, sup } = await switchSetup();
  // the seat's own last answer quotes the banner: a quota match, but not the CLI's limit message
  const quoted = '● The adapter looks for this line:\n  ⎿ grep\n● Claude usage limit reached is what it matches.\n> ';
  const h = fakeHerdr({ read: (pane) => ({ status: 0, stdout: pane === 'w1:p1' ? '> ' : quoted, stderr: '' }) });
  running(h);
  const d = deps(sup, h.run);
  await tick(d); await tick(d); await tick(d);
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0]);
  assert.equal(await said(sql, /will not switch it.*Nothing was switched or closed/s), 1);
  assert.deepEqual([(await events(sql, 'quota')).length, (await events(sql, 'switch')).length, (await events(sql, 'no_backup')).length], [1, 0, 0]);
});

// R1 on 1d020fc: the board's once-only note was also the second sighting, so any later banner switched at once
// a builder whose screen the test changes between checks
async function screenSetup() {
  const { sql, sup } = await switchSetup();
  const shown = { stdout: BANNER, status: 0 };
  const h = fakeHerdr({ read: (pane) => (pane === 'w1:p1' ? { status: 0, stdout: '> ', stderr: '' } : { ...shown, stderr: '' }) });
  running(h);
  return { sql, sup, h, shown, d: deps(sup, h.run) };
}
const QUOTED = '● The adapter looks for this line:\n● Claude usage limit reached is what it matches.\n> ';

for (const [name, between] of [['an ordinary screen', { stdout: 'all fine\n> ', status: 0 }], ['the words in its own output', { stdout: QUOTED, status: 0 }],
  ['a screen herdr cannot read', { stdout: '', status: 1 }]] as const) {
  test(`#4787: only two checks in a row at the banner spot switch; ${name} between them starts over`, async () => {
    const { h, shown, d } = await screenSetup();
    await tick(d);
    Object.assign(shown, between);
    await tick(d);
    Object.assign(shown, { stdout: BANNER, status: 0 });
    await tick(d);
    assert.deepEqual(exits(h.calls), [], 'one banner after the break');
    await tick(d);
    assert.deepEqual(exits(h.calls), ['sv-b1-macbook'], 'two in a row');
  });
}

test('#4787: a working check between two banners starts over; so does a new supervisor', async () => {
  const { sup, h, d } = await screenSetup();
  await tick(d);
  const busy = fakeHerdr({ status: 'working' });
  running(busy);
  await tick(deps(sup, busy.run, { memory: d.memory }));
  await tick(d);
  assert.deepEqual(exits(h.calls), [], 'one banner after it worked');
  await tick(deps(sup, h.run)); // restarted: it has seen nothing
  assert.deepEqual(exits(h.calls), []);
});

test('#4787: an alert for quoted words counts for no sighting: the real banner must then be seen twice', async () => {
  const { sql, h, shown, d } = await screenSetup();
  shown.stdout = QUOTED;
  await tick(d); await tick(d);
  shown.stdout = BANNER;
  await tick(d);
  assert.deepEqual([exits(h.calls), (await events(sql, 'quota')).length], [[], 1], 'told once, and not switched on the first banner');
  await tick(d);
  assert.deepEqual(exits(h.calls), ['sv-b1-macbook']);
});

// R1 on 1d020fc: the backup was recorded from the squad as saved then, and the one planned before was started
const OTHER = { ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, fallback: [OPUS] } } };
for (const [name, at, closed] of [['before /exit', 'supervise_mark', 0], ['after /exit, before the record', 'cb.seat_switch', 1]] as const) {
  test(`#4787: a squad saved during the close, ${name}: no backup is recorded and the removed one is not started`, async () => {
    const { sql, sup, h, d } = await switchSetup();
    await tick(d);
    let saved = false;
    const gated = gate(sup, (text, send) => {
      if (saved || !text.includes(at)) return send();
      saved = true;
      const save = () => sql`select cb.squad_set('sv', ${sql.json(OTHER)}, 'ahmed')`;
      // the mark: saved right after it, before the re-check. The record: saved right before it
      return at === 'supervise_mark' ? send().then(async (rows: any) => { await save(); return rows; }) : save().then(() => send());
    });
    const out = await tick(deps(gated, h.run, { memory: d.memory }));
    assert.ok(saved, out.join('\n'));
    assert.equal(exits(h.calls).length, closed, out.join('\n'));
    assert.equal((await sql`select count(*)::int as n from cb.seat_backups`)[0].n, 0, out.join('\n'));
    assert.ok(!starts(h.calls).some((c) => c.args.join(' ').includes('--model haiku')), out.join('\n'));
  });
}

test('#4787: a seat that acts after the mark, right before /exit, is not closed', async () => {
  const { sql, sup, h, d } = await switchSetup();
  await tick(d);
  let marked = false;
  const gated = gate(sup, (text, send) => {
    if (marked || !text.includes('supervise_mark')) return send();
    marked = true;
    return send().then(async (rows: any) => { await sql`insert into cb.events (actor, project, kind, summary) values ('sv-B1@macbook', 'sv', 'note', 'working again')`; return rows; });
  });
  const out = await tick(deps(gated, h.run, { memory: d.memory }));
  assert.ok(marked, out.join('\n'));
  assert.deepEqual(exits(h.calls), [], out.join('\n'));
  assert.equal((await sql`select count(*)::int as n from cb.seat_backups`)[0].n, 0);
  assert.equal((await sql`select closing_at from cb.sessions where actor = 'sv-B1@macbook'`)[0].closing_at, null);
});

test('#4787: a stop on the backup goes to the next one; past the last the seat stays and the lead is told once', async () => {
  const { sql, h, d } = await switchSetup([HAIKU, OPUS]);
  await tick(d); await tick(d);
  assert.equal(starts(h.calls).length, 1);
  await binds(sql, h, 'haiku');
  await tick(d); await tick(d);
  assert.equal(starts(h.calls).length, 2);
  assert.ok(starts(h.calls)[1]!.args.join(' ').includes('--model opus'));
  await binds(sql, h, 'opus');
  await tick(d); await tick(d); await tick(d);
  assert.deepEqual([starts(h.calls).length, exits(h.calls).length], [2, 2]);
  assert.equal((await events(sql, 'no_backup')).length, 1);
  assert.equal(await said(sql, /no backup that can start/), 1);
  assert.deepEqual((await events(sql, 'switch')).map((e: any) => e.data.note), ['sonnet to haiku', 'haiku to opus']);
});

test('#4787: no backups: the seat stays; a backup this machine cannot start is passed over; the lead is never switched', async () => {
  const none = await switchSetup([]);
  await tick(none.d); await tick(none.d); await tick(none.d);
  assert.deepEqual(exits(none.h.calls), []);
  assert.equal(await said(none.sql, /no backup that can start/), 1);

  const skip = await switchSetup([{ agent: 'codex', model: 'gpt-5' }, HAIKU]); // codex: its MCP gate is unset here
  await tick(skip.d); await tick(skip.d);
  assert.ok(starts(skip.h.calls)[0]!.args.join(' ').includes('--model haiku'));
  assert.equal((await skip.sql`select n from cb.seat_backups`)[0].n, 2);

  const lead = await switchSetup();
  const h = fakeHerdr({ read: (pane) => ({ status: 0, stdout: pane === 'w1:p1' ? BANNER : '> ', stderr: '' }) });
  running(h);
  const ld = deps(lead.sup, h.run);
  await tick(ld); await tick(ld);
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0]);
});

test('#4787: a dry run of the second check says the switch and does none of it', async () => {
  const { sql, h, sup, d } = await switchSetup();
  await tick(d);
  const out = await tick(deps(sup, h.run, { dryRun: true, memory: d.memory }));
  assert.ok(out.includes('would switch sv-B1@macbook (sonnet to haiku)'), out.join('\n'));
  assert.deepEqual([exits(h.calls), starts(h.calls).length], [[], 0]);
  assert.equal((await sql`select count(*)::int as n from cb.seat_backups`)[0].n, 0);
});

// every project with a squad is checked: claude-board itself has no stages, and its stopped reviewers are why #4787 exists
for (const [name, off] of [
  ['a squad with no stages and supervise off', async (sql: any) => { await sql`select cb.project_pipeline('sv', false, 'ahmed')`;
    await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, supervise: false })}, 'ahmed')`; }],
  ['a squad with supervise off', (sql: any) => sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, supervise: false })}, 'ahmed')`],
] as const) {
  test(`#4787: ${name} has its stopped seat told; nothing is started, restored or closed`, async () => {
    const { sql, sup } = await stopSetup();
    await off(sql);
    await card(sql); // waiting work: a supervised squad would start a builder for it
    await session(sql, 'sv-B2@macbook', 'builder', { live: false });
    await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' }); // down and holding: it would restore it
    const h = fakeHerdr({ read: onPane('w1:p9') });
    running(h);
    const d = deps(sup, h.run);
    await tick(d);
    const out = await tick(d);
    assert.deepEqual((await events(sql, 'quota')).map((e: any) => e.data.session), ['sv-B1@macbook'], out.join('\n'));
    assert.equal((await tells(sql)).length, 1);
    assert.ok(h.calls.every((c) => (c.args[0] === 'agent' && c.args[1] === 'list') || (c.args[0] === 'pane' && c.args[1] === 'read')), JSON.stringify(h.calls));
    assert.equal((await sql`select count(*)::int as n from cb.events where actor = 'supervisor' and data ->> 'what' <> 'quota'`)[0].n, 0);
  });
}

test('#4787: a disabled project that the supervisor does not run is left alone', async () => {
  const { sql, sup } = await stopSetup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, supervise: false })}, 'ahmed')`;
  await sql`select cb.project_state('sv', 'disabled', 'ahmed')`;
  const h = fakeHerdr({ read: onPane('w1:p9') });
  running(h);
  await tick(deps(sup, h.run));
  assert.deepEqual(h.calls, []);
  assert.equal((await events(sql, 'quota')).length, 0);
});

test('#4787: a pane that cannot be read is said once, until it reads again', async () => {
  const { sql, sup } = await stopSetup();
  let broken = true;
  const h = fakeHerdr({ read: () => (broken ? { status: 1, stdout: '', stderr: 'no such pane' } : { status: 0, stdout: '> ', stderr: '' }) });
  h.live.set('sv-b1-macbook', 'w1:p9');
  const d = deps(sup, h.run);
  const said = (out: string[]) => out.filter((l) => l.startsWith('macbook: sv-B1@macbook not checked for a quota stop')).length;
  assert.equal(said(await tick(d)), 1);
  assert.equal(said(await tick(d)), 0);
  broken = false;
  await tick(d);
  broken = true;
  assert.equal(said(await tick(d)), 1);
});

// #7332: one network drop between the supervisor and a machine printed one line per seat (17 lines, three different ssh texts).
// A machine is down when, across every project of the tick, no seat on it could be read and at least one could not; it is said once, and once when
// any seat there reads again; the machine line replaces the seat lines. Any other failure keeps its own line for its seat, once (the lead's rule on PR 785)
const DOWN = /not checked for a quota stop|cannot check/, BACK = /seats checked for a quota stop again/;
const unreadLines = (out: string[]) => out.filter((l) => DOWN.test(l) || BACK.test(l));
const fakeMachine = (bad: Set<string>) => fakeHerdr({ read: (pane) => (bad.has(pane) ? { status: 1, stdout: '', stderr: `Connection timed out ${pane}` } : { status: 0, stdout: '> ', stderr: '' }) });

test('#7332: seats that cannot be checked on one unreachable machine are one line per outage, one line when it is back, and a second outage is a new line', async () => {
  const { sql, sup } = await stopSetup();
  for (const n of ['B2', 'B3']) { await session(sql, `sv-${n}@macbook`, 'builder'); await card(sql, { assignee: `sv-${n}@macbook`, status: 'in_progress' }); }
  const bad = new Set(['w1:p9', 'w1:p10', 'w1:p11']);
  const h = fakeMachine(bad);
  h.live.set('sv-b1-macbook', 'w1:p9'); h.live.set('sv-b2-macbook', 'w1:p10'); h.live.set('sv-b3-macbook', 'w1:p11');
  const d = deps(sup, h.run);
  const first = unreadLines(await tick(d));
  assert.equal(first.length, 1, first.join('\n'));
  for (const seat of ['sv-B1@macbook', 'sv-B2@macbook', 'sv-B3@macbook']) assert.ok(first[0]!.includes(seat), first[0]);
  assert.match(first[0]!, /^macbook: .* not checked for a quota stop \(.+\); trying again next tick$/);
  assert.deepEqual(unreadLines(await tick(d)), [], 'unreadLines once per outage');
  bad.clear();
  assert.deepEqual(unreadLines(await tick(d)), ['macbook: seats checked for a quota stop again']);
  assert.deepEqual(unreadLines(await tick(d)), []);
  for (const p of ['w1:p9', 'w1:p10', 'w1:p11']) bad.add(p);
  assert.equal(unreadLines(await tick(d)).length, 1, 'a second outage is a new line');
});

test('#7332: more than three seats on a machine are counted, not listed', async () => {
  const { sql, sup } = await stopSetup();
  for (const n of ['B2', 'B3', 'B4', 'B5']) { await session(sql, `sv-${n}@macbook`, 'builder'); await card(sql, { assignee: `sv-${n}@macbook`, status: 'in_progress' }); }
  const h = fakeHerdr({ read: () => ({ status: 1, stdout: '', stderr: 'Connection timed out' }) });
  [1, 2, 3, 4, 5].forEach((n) => h.live.set(`sv-b${n}-macbook`, `w1:p${n + 8}`));
  const out = await tick(deps(sup, h.run));
  assert.deepEqual(unreadLines(out), ['macbook: 5 seats not checked for a quota stop (Connection timed out); trying again next tick']);
});

test('#7332: one seat that cannot be read while another on its machine can is said for its seat, once; when none can be read it is one machine line; any seat reading ends it', async () => {
  const { sql, sup } = await stopSetup();
  await session(sql, 'sv-B2@macbook', 'builder'); await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' });
  const bad = new Set<string>();
  const h = fakeMachine(bad);
  h.live.set('sv-b1-macbook', 'w1:p9'); h.live.set('sv-b2-macbook', 'w1:p10');
  const d = deps(sup, h.run);
  bad.add('w1:p9');
  assert.deepEqual(unreadLines(await tick(d)), ['cannot check sv-B1@macbook for a quota stop: Connection timed out w1:p9'], 'B1 fails, B2 reads: B1 is said, no outage');
  assert.deepEqual(unreadLines(await tick(d)), [], 'said once');
  bad.add('w1:p10');
  const down = unreadLines(await tick(d));
  assert.equal(down.length, 1, 'now none reads: down');
  assert.match(down[0]!, /sv-B1@macbook, sv-B2@macbook|sv-B2@macbook, sv-B1@macbook/);
  assert.deepEqual(unreadLines(await tick(d)), [], 'still down: nothing new');
  bad.delete('w1:p10');
  assert.deepEqual(unreadLines(await tick(d)), ['macbook: seats checked for a quota stop again'], 'one seat reads: back, although B1 still fails');
  assert.deepEqual(unreadLines(await tick(d)), [], 'B1 was said already');
});

// the quota check runs once per project: a machine is read across all of them
test('#7332: a seat of one project that cannot be read and a seat of another that can, on one machine, are no outage; both failing are one machine line, and either reading ends it', async () => {
  const { sql, sup } = await setup(['sv', 'two']);
  await session(sql, 'sv-B1@macbook', 'builder'); await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' });
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('macbook', 'two-B1@macbook', 'two-B1@macbook', 'two', 'builder')`;
  await card(sql, { assignee: 'two-B1@macbook', status: 'in_progress', project: 'two' });
  const bad = new Set<string>(['w1:p9']);
  const h = fakeMachine(bad);
  h.live.set('sv-b1-macbook', 'w1:p9'); h.live.set('two-b1-macbook', 'w1:p12');
  const d = deps(sup, h.run);
  assert.deepEqual(unreadLines(await tick(d)), ['cannot check sv-B1@macbook for a quota stop: Connection timed out w1:p9'], 'sv fails, two reads: not down, sv is said, no recovery line');
  bad.add('w1:p12');
  const down = unreadLines(await tick(d));
  assert.equal(down.length, 1, down.join('\n'));
  assert.deepEqual(unreadLines(await tick(d)), []);
  bad.delete('w1:p9');
  assert.deepEqual(unreadLines(await tick(d)), ['macbook: seats checked for a quota stop again', 'cannot check two-B1@macbook for a quota stop: Connection timed out w1:p12'], 'sv reads: back; two still fails, alone: said for its seat');
});

// R4 on PR 785: a seat whose screen was read but whose board write failed is no unreachable machine, and its error is still said
test('#7332: a board write that fails after a good read is said for its seat, once, and is no machine outage', async () => {
  const { sql, sup } = await stopSetup();
  const h = fakeHerdr({ read: onPane('w1:p9') });
  running(h);
  await sql`create function public.refuse_quota() returns trigger language plpgsql as $$ begin raise exception 'board write refused'; end $$`;
  await sql`create trigger refuse_quota before insert on cb.events for each row when (new.data ->> 'what' = 'quota') execute function public.refuse_quota()`;
  try {
    const d = deps(sup, h.run);
    const first = await tick(d);
    assert.equal(first.filter((l) => /^cannot check sv-B1@macbook for a quota stop: .*board write refused/.test(l)).length, 1, first.join('\n'));
    assert.deepEqual(first.filter((l) => /^macbook: /.test(l)), [], 'the machine answered');
    assert.equal((await tick(d)).filter((l) => /cannot check sv-B1@macbook/.test(l)).length, 0, 'said once while it lasts');
  } finally {
    await sql`drop trigger refuse_quota on cb.events`;
    await sql`drop function public.refuse_quota()`;
  }
});

test('#4806: the supervisor says which projects it acts on, at its first tick and when the list changes', async () => {
  const { sql, sup } = await setup(['sv', 'two']);
  await sql`select cb.project_pipeline('two', false, 'ahmed')`;
  const d = deps(sup, fakeHerdr().run);
  const named = async () => (await tick(d)).filter((l) => l.startsWith('acts on'));
  assert.deepEqual(await named(), ['acts on: sv, two']);
  assert.deepEqual(await named(), [], 'said once');
  await sql`select cb.project_state('two', 'disabled', 'ahmed')`;
  assert.deepEqual(await named(), ['acts on: sv, two (winding down)']);
  for (const p of ['sv', 'two']) await sql`select cb.squad_set(${p}, ${sql.json({ ...SQUAD, supervise: false })}, 'ahmed')`;
  assert.deepEqual(await named(), ['acts on: no project (no squad has supervise on)']);
});

// a pipeline lead reads it in the digest, which only pipeline projects get
test('#4816: with no pipeline the lead is told once of a seat down again after a restore; in a pipeline only the digest says it', async () => {
  for (const pipeline of [false, true]) {
    const { sql, sup } = await setup();
    await sql`select cb.project_pipeline('sv', ${pipeline}, 'ahmed')`;
    await session(sql, 'orch@macbook', 'lead');
    await session(sql, 'sv-B2@macbook', 'builder', { live: false });
    await card(sql, { assignee: 'sv-B2@macbook', status: 'in_progress' });
    await call('supervise_log', { project: 'sv', what: 'restore', session: 'sv-B2@macbook', note: null }, sup);
    const d = deps(sup, fakeHerdr().run);
    await tick(d);
    await tick(d);
    assert.equal((await events(sql, 'down_again')).length, 1);
    const told = await tells(sql);
    assert.equal(told.length, pipeline ? 0 : 1, JSON.stringify(told));
    if (!pipeline) assert.match(told[0].summary, /sv-B2@macbook is down again after a restore.*restore it by hand/s);
  }
});

// ---- #4958: the supervisor process and its lease thread, on the worker API with no database address ----
const apiOnly = { skip: !API && 'test/supervise-api-mode.test.ts runs it' };
/** A key of `kind` from the test database, installed as the supervisor's, and the environment that goes with it. */
async function supervisorEnv(sql: any, kind = 'supervisor') {
  const [row] = await sql`select cb.key_issue('testbox', ${kind}, null) as key`;
  const dir = mkdtempSync(join(tmpdir(), 'cb-sup-key-'));
  return { env: worker!.env(row!.key, dir, 'supervisor'), keyFile: join(dir, 'supervisor.key'), id: String(row!.key).split('_')[1]! };
}
/** `cli/supervise.ts` as its own process, against the test's API. No project is supervised here and no runner.json is
 *  found, so its tick asks herdr for nothing. */
function supervise(env: Record<string, string | undefined>, args = ['--once'], timeoutMs = 60_000): Promise<{ code: number | null; out: string }> {
  assert.ok(env.CB_BOARD_URL && !env.CB_DATABASE_URL, 'a supervisor started by a test is given the test API');
  const home = mkdtempSync(join(tmpdir(), 'cb-sup-home-'));
  const child = spawn(process.execPath, ['cli/supervise.ts', ...args], {
    env: { ...process.env, CB_SUPERVISOR_HOME: home, CB_RUNNER_CONFIG: join(home, 'no-runner.json'), CB_MACHINE: 'testbox', ...env },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  child.stdout!.on('data', (b) => { out += b; });
  child.stderr!.on('data', (b) => { out += b; });
  const hung = setTimeout(() => child.kill(), timeoutMs);
  return new Promise((ok) => child.on('close', (code) => { clearTimeout(hung); ok({ code, out }); }));
}
const liveLeases = async (sql: any) => (await sql`select holder from cb.leases where expires_at > now()`).map((r: any) => r.holder);

test('cb supervise runs a tick over the API: takes the lease, and gives it back', apiOnly, async () => {
  const sql = await freshDb(); clients.push(sql);
  const { env } = await supervisorEnv(sql);
  const from = worker!.seen.length;
  const r = await supervise(env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /supervisor up \(cb-supervisor\/[0-9a-f]{7}\)/);
  assert.doesNotMatch(r.out, /tick failed|ECONNREFUSED/);
  const asked = worker!.seen.slice(from);
  for (const fn of ['lease_take', 'board_now', 'supervised_projects', 'sessions_live', 'lease_release']) assert.ok(asked.includes(fn), `${fn}: ${asked}`);
  assert.deepEqual(await liveLeases(sql), []);
});

test('cb supervise over the API exits when another holds the lease; a dry run takes none', apiOnly, async () => {
  const sql = await freshDb(); clients.push(sql);
  const { env } = await supervisorEnv(sql);
  const other = conn('cb-supervisor/test');
  await call('lease_take', { name: 'supervisor', holder: 'another-pc pid 1' }, other);
  const second = await supervise(env);
  assert.equal(second.code, 1, second.out);
  assert.match(second.out, /another supervisor is running: another-pc pid 1 holds the lease/);
  const from = worker!.seen.length;
  const dry = await supervise(env, ['--dry-run']);
  assert.equal(dry.code, 0, dry.out);
  assert.ok(worker!.seen.slice(from).includes('supervised_projects'), dry.out);
  assert.ok(!worker!.seen.slice(from).some((fn) => fn.startsWith('lease_')), `${worker!.seen.slice(from)}`);
  assert.deepEqual(await liveLeases(sql), ['another-pc pid 1']);
});

test('cb supervise with no supervisor key, or another kind of key in its place, stops and names it', apiOnly, async () => {
  const sql = await freshDb(); clients.push(sql);
  const { env } = await supervisorEnv(sql);
  const from = worker!.seen.length;
  const none = await supervise({ ...env, CB_KEY_DIR: mkdtempSync(join(tmpdir(), 'cb-sup-nokey-')) });
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, /no supervisor key.*cb key install supervisor/);
  assert.doesNotMatch(none.out, /^\s+at /m);
  const wrong = await supervise((await supervisorEnv(sql, 'machine')).env);
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.out, /holds a machine key.*cb key install supervisor/);
  assert.doesNotMatch(none.out + wrong.out, /cbk1_/);
  assert.deepEqual(worker!.seen.slice(from), []);
});

test('the lease thread renews over the API, and says when the lease is no longer its own', apiOnly, async () => {
  const sql = await freshDb(); clients.push(sql);
  const { env, keyFile } = await supervisorEnv(sql);
  const board = apiBoard({ url: env.CB_BOARD_URL!, keyFile, code: 'test' }); clients.push(board);
  const { token } = await call('lease_take', { name: 'supervisor', holder: 'testbox pid 1' }, board);
  const until = async (done: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 200; i++) { if (await done()) return; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`timed out: ${what}`);
  };
  const from = worker!.seen.length;
  let lost = '';
  const said: string[] = [];
  const renewal = keepAliveApart(token, { app: 'cb-supervisor/test', via: { mode: 'api', url: env.CB_BOARD_URL!, keyFile },
    every: 100, silentMs: 60_000, abort: () => {}, lost: (why) => { lost = why; }, say: (line) => said.push(line) });
  try {
    await until(() => worker!.seen.slice(from).filter((fn) => fn === 'lease_renew').length >= 2, `two renewals; ${said}`);
    assert.equal(lost, '');
    await sql`delete from cb.leases`;
    await until(() => lost !== '', `the loss; ${said}`);
    assert.match(lost, /no longer this supervisor's/);
  } finally { await renewal.stop(); }
});

// ---- #4969: a revoked supervisor key exits at start and while running, naming cb key check supervisor ----
test('#4969: cb supervise with a revoked supervisor key exits at start and names cb key check supervisor', apiOnly, async () => {
  const sql = await freshDb(); clients.push(sql);
  const { env, id } = await supervisorEnv(sql);
  await sql`select cb.key_revoke(${id})`;
  const from = worker!.seen.length;
  // without --once: before the fix, hello() swallowed 401 and the process kept looping every 60 s
  const r = await supervise(env, [], 8_000);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /refused this machine's supervisor key \(401\): run cb key check supervisor;/);
  assert.doesNotMatch(r.out, /supervisor up|board unreachable|tick failed|cbk1_|^\s+at /m);
  const dry = await supervise(env, ['--dry-run'], 8_000);
  assert.equal(dry.code, 1, dry.out);
  assert.match(dry.out, /cb key check supervisor/);
  assert.deepEqual(worker!.seen.slice(from), []);
});

test('#4969: a supervisor key revoked while running aborts the tick and ends the lease thread like a lost lease', apiOnly, async () => {
  const sql = await freshDb(); clients.push(sql);
  const { env, keyFile, id } = await supervisorEnv(sql);
  const board = apiBoard({ url: env.CB_BOARD_URL!, keyFile, code: 'test', kind: 'supervisor' }); clients.push(board);
  const { token } = await call('lease_take', { name: 'supervisor', holder: 'testbox pid 1' }, board);
  const until = async (done: () => boolean, what: string) => {
    for (let i = 0; i < 200; i++) { if (done()) return; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`timed out: ${what}`);
  };
  const from = worker!.seen.length;
  const did: string[] = [], said: string[] = [];
  const renewal = keepAliveApart(token, { app: 'cb-supervisor/test', via: { mode: 'api', url: env.CB_BOARD_URL!, keyFile },
    every: 100, silentMs: 60_000, abort: () => did.push('abort'), lost: (why) => did.push(why), say: (line) => said.push(line) });
  try {
    await until(() => worker!.seen.slice(from).filter((fn) => fn === 'lease_renew').length >= 2, `two renewals; ${said}`);
    assert.deepEqual(did, []);
    await sql`select cb.key_revoke(${id})`;
    await until(() => did.length >= 2, `revocation; ${said}`);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(did.length, 2, did.join(' | '));
    assert.equal(did[0], 'abort', 'the tick is aborted first');
    assert.match(did[1]!, /refused this machine's supervisor key \(401\): run cb key check supervisor;/);
    assert.equal(renewal.sure(), false);
  } finally { await renewal.stop(); }
});

test('#4969: a key revoked mid-tick ends cb supervise; a proxy 401 without x-cb-proto does not', apiOnly, async () => {
  const stubServer = async (answer: (url: string, n: number) => { status?: number; body?: unknown; bare?: boolean }) => {
    let n = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const r = answer(req.url!, ++n);
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.bare ? {} : { 'x-cb-proto': '1' }) });
        res.end(r.body === undefined ? '<html>sign in</html>' : JSON.stringify(r.body));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'cb-sup-stub-'));
    writeFileSync(join(dir, 'supervisor.key'), `cbk1_0123456789_${'S'.repeat(43)}\n${new URL(url).origin}\n`);
    return {
      env: { CB_BOARD_URL: url, CB_KEY_DIR: dir, CB_DATABASE_URL: '' },
      close: () => { server.closeAllConnections(); server.close(); },
    };
  };
  const ok = (result: unknown) => ({ body: { ok: true, result } });
  const hello = { body: { ok: true, key: '0123456789', kind: 'supervisor', machine: 'testbox', runner: null, release: 'test' } };
  // revoked during supervise_state (inside tick()'s per-project try/catch)
  const mid = await stubServer((url) => {
    if (url === '/w/v1/hello') return hello;
    if (url.endsWith('/lease_take')) return ok({ token: '00000000-0000-0000-0000-000000000001' });
    if (url.endsWith('/lease_renew')) return ok(true);
    if (url.endsWith('/board_now')) return ok({ $date: new Date().toISOString() });
    if (url.endsWith('/supervised_projects')) return ok([{ slug: 'sv' }]);
    if (url.endsWith('/supervise_state')) return { status: 401, body: { ok: false, error: 'unknown or revoked worker key' } };
    return ok([]);
  });
  try {
    const r = await supervise(mid.env, [], 8_000);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /refused this machine's supervisor key \(401\): run cb key check supervisor;/);
    assert.doesNotMatch(r.out, /tick failed/);
  } finally { mid.close(); }
  // bare 401 from a proxy on hello() does not exit: the process goes on when the board answers
  let sawHello = 0;
  const proxy = await stubServer((url) => {
    if (url === '/w/v1/hello' && ++sawHello === 1) return { status: 401, bare: true };
    if (url.endsWith('/lease_take')) return ok({ token: '00000000-0000-0000-0000-000000000002' });
    if (url.endsWith('/lease_renew')) return ok(true);
    if (url.endsWith('/lease_release')) return ok(true);
    if (url.endsWith('/board_now')) return ok({ $date: new Date().toISOString() });
    return ok([]);
  });
  try {
    const r = await supervise(proxy.env, ['--once'], 8_000);
    assert.equal(r.code, 0, r.out);
  } finally { proxy.close(); }
});

// ---- #5008: Codex provider refusal detection and lead notification (never resent, rephrased, switched or closed) ----
test('#7186: a done seat on the refusal menu is reported once to the lead and in sessions', async (t) => {
  process.env.CB_MCP_GATE_OK = 'codex';
  t.after(() => { delete process.env.CB_MCP_GATE_OK; });
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  await session(sql, 'sv-B1@macbook', 'builder', { agent: 'codex', model: 'gpt-6.1-sol' });
  const held = await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' });
  let screen = rewriteMenu;
  const h = fakeHerdr({ status: 'done', read: (pane) => onPane('w1:p9', screen)(pane) });
  h.live.set('orch-macbook', 'w1:p1');
  h.live.set('sv-b1-macbook', 'w1:p9');
  const d = deps(sup, h.run);
  const first = await tick(d);
  const second = await tick(d);
  const notices = await tells(sql);
  assert.equal(notices.length, 1, [...first, ...second].join('\n'));
  assert.match(notices[0].summary, /refusal.*menu/i);
  assert.ok(notices[0].summary.includes(`#${held}`));
  const sessions = () => {
    const r = runCb(['sessions', 'sv'], {});
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  assert.match(sessions(), /sv-B1@macbook[^\n]*stuck \(provider refusal menu\)/);
  for (screen of ['', refusalNotice, 'Refreshing…']) {
    await tick(d);
    assert.match(sessions(), /sv-B1@macbook[^\n]*stuck \(provider refusal menu\)/);
  }
  screen = dismissedMenu;
  await tick(d);
  assert.doesNotMatch(sessions(), /sv-B1@macbook[^\n]*stuck/);
  assert.equal((await tells(sql)).length, 1);
  assert.deepEqual(prompts(h.calls), []);
  assert.deepEqual(exits(h.calls), []);
});

test('#5008: a Codex seat stuck on a provider refusal is logged once, tells the lead with its held card, and never resends, switches or closes', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, fallback: [HAIKU] } } })}, 'ahmed')`;
  await sql`select cb.project_auto_backup('sv', true, 'ahmed')`;
  await session(sql, 'orch@macbook', 'lead');
  await session(sql, 'sv-B1@macbook', 'builder', { agent: 'codex', model: 'gpt-6.1-sol' });
  const held = await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' });
  const REFUSAL_SCREEN = "› Please review this PR\n■ This content can't be shown.\n› \n  gpt-6.1-sol high · 95% left · ~/w/sq-board";
  const h = fakeHerdr({ read: onPane('w1:p9', REFUSAL_SCREEN) });
  h.live.set('orch-macbook', 'w1:p1');
  h.live.set('sv-b1-macbook', 'w1:p9');
  process.env.CB_MCP_GATE_OK = 'codex';
  try {
    // dry run says what it would say and writes nothing
    const dry = await tick(deps(sup, h.run, { dryRun: true }));
    assert.ok(dry.includes('would say sv-B1@macbook is stuck on a provider refusal'), dry.join('\n'));
    assert.equal((await tells(sql)).length, 0);
    assert.equal((await events(sql, 'refused')).length, 0);

    // real ticks (twice, even with auto_backup on): logged once, told once with card id, never switched/closed/prompted
    const d = deps(sup, h.run);
    await tick(d);
    await tick(d);
    const ev = await events(sql, 'refused');
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0].data.session, ev[0].data.note], ['sv-B1@macbook', 'herdr pane w1:p9']);
    const told = await tells(sql);
    assert.equal(told.length, 1, JSON.stringify(told));
    assert.match(told[0].summary, /sv-B1@macbook is stuck on a provider refusal/);
    assert.ok(told[0].summary.includes(`#${held}`), told[0].summary);
    assert.match(told[0].summary, /Nothing was resent, rephrased, switched or closed/);
    assert.ok(!told[0].summary.includes("This content can't be shown"), 'pane text never reaches the board');
    // no prompt, no /exit, no switch, no start
    assert.deepEqual(prompts(h.calls), []);
    assert.deepEqual(exits(h.calls), []);
    assert.equal(starts(h.calls).length, 0);
    assert.equal((await events(sql, 'switch')).length, 0);
    assert.equal((await events(sql, 'quota')).length, 0);
    // sessions_overview shows the seat as stuck
    const row = (await sql`select cb.sessions_overview('sv') as r`)[0].r.find((x: any) => x.actor === 'sv-B1@macbook');
    assert.equal(row.stuck, 'provider refusal');
  } finally { delete process.env.CB_MCP_GATE_OK; }
});

test('#5008: a refused Codex seat holding no cards is not idle-closed and reports no open cards; fresh restart allows a later report', async () => {
  const { sql, sup } = await setup();
  await session(sql, 'orch@macbook', 'lead');
  await session(sql, 'sv-B1@macbook', 'builder', { agent: 'codex', model: 'gpt-6.1-sol', startedMin: 30 });
  const REFUSAL_SCREEN = "■ This content can’t be shown.\n› ";
  const h = fakeHerdr({ read: onPane('w1:p9', REFUSAL_SCREEN) });
  h.live.set('orch-macbook', 'w1:p1');
  h.live.set('sv-b1-macbook', 'w1:p9');
  process.env.CB_MCP_GATE_OK = 'codex';
  try {
    await tick(deps(sup, h.run));
    assert.deepEqual(exits(h.calls), [], 'refused seat has safeToClose: false, so idle close does not close it');
    const told1 = await tells(sql);
    assert.equal(told1.length, 1);
    assert.match(told1[0].summary, /holds no open cards/);
    // restart fresh: started_at moves forward, so a new refusal is reported again
    await sql`update cb.sessions set started_at = clock_timestamp() where actor = 'sv-B1@macbook'`;
    await tick(deps(sup, h.run));
    assert.equal((await tells(sql)).length, 2);
    assert.equal((await events(sql, 'refused')).length, 2);
  } finally { delete process.env.CB_MCP_GATE_OK; }
});

test('#5008: a known refused Codex seat is not closed or restarted when a later pane read fails, while normal idle seats still close', async () => {
  const { sql, sup } = await setup();
  // squad wants builder on gpt-6.1-sol; sv-B1 runs an older model and is quiet 30 min (eligible for both idle close and setting restart)
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { count: 2, agent: 'codex', model: 'gpt-6.1-sol', machine: 'macbook' } } })}, 'ahmed')`;
  await session(sql, 'orch@macbook', 'lead');
  await session(sql, 'sv-B1@macbook', 'builder', { agent: 'codex', model: 'gpt-5.1-codex', startedMin: 30 });
  await session(sql, 'sv-B2@macbook', 'builder', { agent: 'codex', model: 'gpt-6.1-sol', startedMin: 30 });
  const REFUSAL_SCREEN = "■ This content can't be shown.\n› ";
  let failRead = false;
  const h = fakeHerdr({
    read: (pane) => {
      if (pane === 'w1:p9') return failRead ? { status: 1, stdout: '', stderr: 'pane read failed' } : { status: 0, stdout: REFUSAL_SCREEN, stderr: '' };
      return { status: 0, stdout: '• All clear.\n› ', stderr: '' };
    },
  });
  h.live.set('orch-macbook', 'w1:p1');
  h.live.set('sv-b1-macbook', 'w1:p9');
  h.live.set('sv-b2-macbook', 'w1:p8');
  process.env.CB_MCP_GATE_OK = 'codex';
  try {
    const d = deps(sup, h.run);
    // tick 1: B1 is refused (not closed/restarted), B2 is a normal 30-min idle seat (closed normally)
    await tick(d);
    assert.deepEqual(exits(h.calls), ['sv-b2-macbook'], 'normal idle seat closes while refused B1 stays open');
    assert.equal((await events(sql, 'refused')).length, 1);
    // tick 2: B1 pane read now fails -> standing refusal (refused_told=true) still blocks idle close and setting restart
    failRead = true;
    const callsBefore = h.calls.length;
    await tick(d);
    const later = h.calls.slice(callsBefore);
    assert.deepEqual(exits(later), [], 'refused seat must not receive /exit when pane read fails');
    assert.deepEqual(prompts(later), [], 'refused seat must not receive any prompt when pane read fails');
    assert.equal(starts(later).length, 0, 'refused seat must not be restarted when pane read fails');
    assert.equal((await events(sql, 'close')).some((e: any) => e.data.session === 'sv-B1@macbook'), false);
    assert.equal((await events(sql, 'restart')).length, 0);
    assert.equal((await events(sql, 'switch')).length, 0);
  } finally { delete process.env.CB_MCP_GATE_OK; }
});

test('#6857: closing turned off between the plan and the close keeps the seat open', async () => {
  const { sql, sup } = await setup();
  const B1 = 'sv-B1@macbook';
  await session(sql, B1, 'builder', { startedMin: 21 });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  let marked = false;
  const gated = gate(sup, (text, send) => {
    if (marked || !text.includes('supervise_mark')) return send();
    marked = true;
    return send().then(async (rows: any) => { await sql`select cb.supervisor_rule_set('sv', 'close', 'false'::jsonb, 'ahmed')`; return rows; });
  });
  const out = await tick(deps(gated, h.run));
  assert.ok(marked, out.join('\n'));
  assert.ok(!has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.ok(out.includes(`skip closing ${B1}: Ahmed turned closing off for sv`), out.join('\n'));
  // and the next tick plans no close at all
  const next = await tick(deps(sup, h.run));
  assert.ok(!next.some((l) => l.includes(B1)), next.join('\n'));
});

test('#6857 review: closing off still lets a seat on an old model restart (a restart closes through the same path)', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.supervisor_rule_set('sv', 'close', 'false'::jsonb, 'ahmed')`;
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 6, model: 'opus' });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  const out = await tick(deps(sup, h.run));
  assert.ok(has(h.calls, 'agent', 'prompt', 'sv-b1-macbook', '/exit'), out.join('\n'));
  assert.deepEqual((await events(sql, 'restart')).map((e) => e.summary), ['restart sv-B1@macbook (opus to sonnet)']);
});

// #6857 slice 2: every tick writes the project's view; paused plans and shows but acts on nothing
const viewOf = async (sql: any) => (await sql`select cb.supervisor_view_of('sv') as r`)[0].r;

test('#6857: a tick writes what it planned and why into the project view', async () => {
  const { sql, sup } = await setup();
  await card(sql); await card(sql); await card(sql); await card(sql);
  const h = fakeHerdr();
  await tick(deps(sup, h.run));
  const v = await viewOf(sql);
  assert.equal(v.stale, false);
  assert.equal(v.view.paused, false);
  assert.deepEqual(v.view.planned, ['start sv-B1@macbook', 'start sv-B2@macbook'], JSON.stringify(v.view));
  assert.deepEqual(v.view.groups.find((g: any) => g.role === 'builder'), { role: 'builder', repo: 'main', waiting: 4, live: 0, idle: 0, seats: 2 });
  assert.ok(v.view.why.some((w: any) => w.what === 'start' && w.why === '2 cards wait beyond the 2 seats the squad allows'), JSON.stringify(v.view.why));
});

test('#6857: a paused project is planned and shown, never acted on', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.supervisor_rule_set('sv', 'paused', 'true'::jsonb, 'ahmed')`;
  await card(sql);
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run));
  assert.ok(!h.calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'start'), out.join('\n'));
  assert.ok(out.includes('sv: paused: would start sv-B1@macbook'), out.join('\n'));
  assert.equal((await events(sql, 'start')).length, 0);
  const v = await viewOf(sql);
  assert.equal(v.view.paused, true);
  assert.deepEqual(v.view.planned, ['start sv-B1@macbook']);
});

test('#6857: a dry run writes no view', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  await tick(deps(sup, fakeHerdr().run, { dryRun: true }));
  assert.equal((await viewOf(sql)).view, null);
});

test('#6857 (Q4113): with no stages a free Next card starts a builder, and an idle one closes once nothing waits', async () => {
  const { sql, sup } = await setup();
  await sql`select cb.project_pipeline('sv', false, 'ahmed')`;
  const id = await card(sql, { stage: null as any });
  const h = fakeHerdr();
  const out = await tick(deps(sup, h.run));
  assert.ok(h.calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'start' && c.args[2] === 'sv-b1-macbook'), out.join('\n'));
  await sql`update cb.tasks set status = 'done' where id = ${id}`;
  await session(sql, 'sv-B2@macbook', 'builder', { startedMin: 21 });
  const h2 = fakeHerdr();
  h2.live.set('sv-b2-macbook', 'w1:p9');
  const again = await tick(deps(sup, h2.run));
  assert.ok(again.includes('closed sv-B2@macbook'), again.join('\n'));
});

// R1 LOW on 492: a paused project's quota switch is not carried out, so it must not use up another project's starts
test('#6857: a switch a paused project plans leaves this tick\'s starts to the next project', async () => {
  const { sql, sup } = await setup(['sv', 'sw']);
  await session(sql, 'orch@macbook', 'lead');
  await session(sql, 'sv-B1@macbook', 'builder');
  await card(sql, { assignee: 'sv-B1@macbook', status: 'in_progress' });
  await sql`select cb.squad_set('sv', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, fallback: [HAIKU] } } })}, 'ahmed')`;
  await sql`select cb.project_auto_backup('sv', true, 'ahmed')`;
  await sql`select cb.supervisor_rule_set('sv', 'paused', 'true'::jsonb, 'ahmed')`;
  await sql`select cb.squad_set('sw', ${sql.json({ ...SQUAD, roles: { ...SQUAD.roles, builder: { ...SQUAD.roles.builder, count: 3 } } })}, 'ahmed')`;
  const h = fakeHerdr({ read: (pane) => ({ status: 0, stdout: pane === 'w1:p1' ? '> ' : BANNER, stderr: '' }) });
  running(h);
  const d = deps(sup, h.run);
  await tick(d); // first sighting of the stop: no switch yet
  for (let i = 0; i < 3; i++) await card(sql, { project: 'sw' });
  const out = await tick(d);
  assert.ok(out.includes('sv: paused: would switch sv-B1@macbook to its backup 1'), out.join('\n'));
  assert.deepEqual(exits(h.calls), [], out.join('\n'));
  assert.deepEqual(starts(h.calls).map((c) => c.args[2]).sort(), ['sw-b1-macbook', 'sw-b2-macbook', 'sw-b3-macbook'], out.join('\n'));
});

// #6902: the retry memory survives a supervisor restart (a new process: a fresh memory), through the project's view
test('#6902: a restarted supervisor does not retry a start that failed minutes ago', async () => {
  const { sql, sup } = await setup();
  await card(sql);
  const h = fakeHerdr({ start: () => ({ status: 1, stdout: '', stderr: 'model missing' }) });
  await tick(deps(sup, h.run));
  h.live.clear();
  const out = await tick(deps(sup, h.run, { now: Date.now() + 60_000 })); // a fresh memory: a new supervisor process
  assert.equal(h.calls.filter((c) => c.args[1] === 'start' && c.args[2] === 'sv-b1-macbook').length, 1, out.join('\n'));
  const [row] = await sql`select view from cb.supervisor_view where project = 'sv'`;
  assert.ok('sv-B1@macbook' in row.view.memory.failedAt); // B2 took the card instead
  // the memory names seats of every project the supervisor runs: the web's read of the view never carries it
  const v = (await viewOf(sql)).view;
  assert.ok(v.why && !('memory' in v), JSON.stringify(v));
});

test('#6902: a restarted supervisor does not refuse the same restart again', async () => {
  const { sql, sup } = await setup();
  await sql`update cb.projects set squad = jsonb_set(squad, '{roles,builder,seats}', ${sql.json({ 1: { agent: 'codex', model: 'gpt-6.1-sol' } })}) where slug = 'sv'`;
  await session(sql, 'sv-B1@macbook', 'builder', { startedMin: 6, model: 'sonnet' });
  const h = fakeHerdr();
  h.live.set('sv-b1-macbook', 'w1:p9');
  await tick(deps(sup, h.run));
  const again = await tick(deps(sup, h.run)); // a fresh memory
  assert.ok(!again.some((l) => l.includes('cannot start here')), again.join('\n'));
  assert.equal((await events(sql, 'restart')).length, 1);
});
