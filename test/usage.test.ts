// #4349: the session token ledger. The Stop hook (hooks/usage-stop.mjs) sums each assistant turn's usage from a
// synthetic transcript (never a real one) incrementally, and cb.usage_report keeps one cumulative row per session.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from '../server/db.ts';
import { serveBridge, seatKey } from '../cli/bridge.ts';
import { TEST_URL } from './helpers.ts';
import { API, REFUSED, boardAt, freshDb, inRun, relayBoard } from './cb-run.ts';
import { BYTES_PER_RUN, cleanStates, loadState, modelId, report, saveState, scanSession, stateDir, statuslineCost, turn } from '../hooks/usage-stop.mjs';

const clients: any[] = [];
const dirs: string[] = [];
after(async () => { await Promise.all(clients.map((c) => c.end())); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

// text that must never reach the board: it rides in every message's content and the tool output around it
const MARK = 'SYNTHETIC-SECRET-MARKER-4349';
/** A synthetic transcript: per turn a user line with a big tool result, then the assistant message written as
 *  `blocks` lines (one per content block) that repeat its id and usage, as Claude Code writes them. */
function transcript(turns: number, { from = 0, blocks = 3, pad = 200, model = 'claude-test-1' } = {}) {
  const lines: string[] = [];
  const want = [0, 0, 0, 0];
  for (let i = from; i < from + turns; i++) {
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: `${MARK} ${'x'.repeat(pad)}` }] } }));
    const usage = { input_tokens: 2 + (i % 5), output_tokens: 100 + i, cache_read_input_tokens: 1000 + 10 * i, cache_creation_input_tokens: 50 + (i % 7) };
    want[0] += usage.input_tokens; want[1] += usage.output_tokens; want[2] += usage.cache_read_input_tokens; want[3] += usage.cache_creation_input_tokens;
    for (let b = 0; b < blocks; b++) {
      lines.push(JSON.stringify({ type: 'assistant', parentUuid: `u_${i}`, requestId: `req_${i}`, message: { id: `msg_syn_${i}`, model, role: 'assistant',
        content: [{ type: 'text', text: `${MARK} block ${b}` }], usage } }));
      if (b === 0) lines.push(JSON.stringify({ type: 'system', content: 'between blocks' }));
    }
  }
  // a turn Claude Code made up itself (an error notice) costs nothing and is not a model
  lines.push(JSON.stringify({ type: 'assistant', message: { id: 'msg_synthetic', model: '<synthetic>', content: [], usage: { input_tokens: 0, output_tokens: 0 } } }));
  return { text: lines.map((l) => l + '\n').join(''), want };
}
const add = (a: number[], b: number[]) => a.map((x, i) => x + b[i]!);

test('turn: an assistant line with usage counts; other lines, bad JSON and synthetic turns do not', () => {
  assert.deepEqual(turn(JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'x', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } })),
    { id: 'm1', model: 'x', copied: false, counts: [1, 2, 3, 4] });
  assert.equal(turn(JSON.stringify({ type: 'user', message: { content: 'assistant' } })), null);
  assert.equal(turn('{"type":"assistant", broken'), null);
  assert.equal(turn(JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', usage: { output_tokens: 5 } } })), null);
  assert.deepEqual(turn(JSON.stringify({ type: 'assistant', message: { id: 'm2', usage: { input_tokens: -1, output_tokens: 1.5 } } }))?.counts, [0, 0, 0, 0]);
});

test('scanSession: each message counts once though written as several lines; the totals are not zero', () => {
  const d = temp('cb-usage-scan-');
  const f = join(d, 'sess.jsonl');
  const { text, want } = transcript(40);
  writeFileSync(f, text);
  const s = scanSession(f, loadState(d, 'none'));
  assert.deepEqual(s.totals, want);
  assert.ok(want.every((x) => x > 0));
  assert.equal(s.model, 'claude-test-1');
  assert.equal(s.files.main.offset, statSync(f).size);
});

test('scanSession: read in small pieces over many Stops (cut inside a message\'s lines) it gives the same totals', () => {
  const d = temp('cb-usage-pieces-');
  const f = join(d, 'sess.jsonl');
  const { text, want } = transcript(60);
  writeFileSync(f, text);
  const s = loadState(d, 'none');
  let runs = 0;
  while (s.files?.main?.offset !== statSync(f).size && runs < 1000) { scanSession(f, s, { bytes: 4096 }); runs++; }
  assert.ok(runs > 10, `${runs} runs`);
  assert.deepEqual(s.totals, want);
});

test('scanSession: a line still being written counts at the next Stop; appended turns add; subagents count too', () => {
  const d = temp('cb-usage-grow-');
  const f = join(d, 'sess.jsonl');
  const one = transcript(5), two = transcript(5, { from: 5 });
  const cut = one.text.length - 40; // mid-line: the synthetic turn's line is cut
  writeFileSync(f, one.text.slice(0, cut));
  const s = loadState(d, 'none');
  scanSession(f, s);
  assert.deepEqual(s.totals, one.want);
  assert.ok(s.files.main.offset < cut);
  appendFileSync(f, one.text.slice(cut) + two.text);
  scanSession(f, s);
  assert.deepEqual(s.totals, add(one.want, two.want));
  // a subagent's transcript: <dir>/<session>/subagents/agent-*.jsonl
  mkdirSync(join(d, 'sess', 'subagents'), { recursive: true });
  const sub = transcript(4, { from: 100, model: 'claude-test-small' });
  writeFileSync(join(d, 'sess', 'subagents', 'agent-a1.jsonl'), sub.text);
  writeFileSync(join(d, 'sess', 'subagents', 'agent-a1.meta.json'), '{}');
  scanSession(f, s);
  assert.deepEqual(s.totals, add(add(one.want, two.want), sub.want));
  assert.equal(s.model, 'claude-test-1', 'the model is the main transcript\'s');
  // a fork's transcript opens with the parent's last message (no parent of its own), already counted in the main one
  const copied = two.text.split('\n').find((l) => l.includes('msg_syn_9'))!.replace('"parentUuid":"u_9"', '"parentUuid":null');
  const fork = transcript(3, { from: 200 });
  writeFileSync(join(d, 'sess', 'subagents', 'agent-f1.jsonl'), `${JSON.stringify({ type: 'fork-context-ref' })}\n${copied}\n${fork.text}`);
  scanSession(f, s);
  assert.deepEqual(s.totals, add(add(add(one.want, two.want), sub.want), fork.want));
  // nothing new: nothing changes
  const before = JSON.stringify(s);
  scanSession(f, s);
  assert.equal(JSON.stringify(s), before);
  // a transcript that shrank was rewritten: counted again from the start
  writeFileSync(f, two.text);
  scanSession(f, s);
  assert.deepEqual(s.totals, add(add(two.want, sub.want), fork.want));
});

test('statuslineCost: the status line\'s cost for this session when written in the last 10 minutes, else none', () => {
  const cfg = temp('cb-usage-cfg-');
  const now = Date.now();
  assert.equal(statuslineCost('s1', now, cfg), null);
  mkdirSync(join(cfg, 'plugins', 'claude-hud'), { recursive: true });
  writeFileSync(join(cfg, 'plugins', 'claude-hud', 'daily-cost.json'), JSON.stringify({ date: '20261127', sessions: {
    s1: { baseline: 0, total: 1.25, ts: now - 60_000 }, s2: { baseline: 0, total: 3, ts: now - 11 * 60_000 }, s3: { total: 'x', ts: now } } }));
  assert.equal(statuslineCost('s1', now, cfg), 1.25);
  assert.equal(statuslineCost('s2', now, cfg), null);
  assert.equal(statuslineCost('s3', now, cfg), null);
  assert.equal(statuslineCost('nope', now, cfg), null);
});

test('cb.usage_report: one cumulative row per session; the same totals again change nothing; never lower; zeros ignored', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await sql`select cb.iam('pc', 'w1:p1', 'W1@pc', 'demo', 'builder')`;
  const rep = async (sid: string, c: number[], cost: number | null = null, model = 'claude-test-1', pane = 'w1:p1') =>
    (await sql`select cb.usage_report(${'PC'}, ${pane}, ${sid}, ${model}, ${c[0]!}::bigint, ${c[1]!}::bigint, ${c[2]!}::bigint, ${c[3]!}::bigint, ${cost}::numeric) as r`)[0].r;
  const row = async (sid: string) => (await sql`select * from cb.session_usage where session_id = ${sid}`)[0];
  assert.equal(await rep('sid-1', [1, 2, 3, 4]), 'new');
  const r1 = await row('sid-1');
  assert.deepEqual([r1.machine, r1.pane, r1.actor, r1.project, r1.agent, r1.model], ['pc', 'w1:p1', 'W1@pc', 'demo', 'claude', 'claude-test-1']);
  assert.equal(await rep('sid-1', [1, 2, 3, 4]), 'same');
  assert.equal(+(await row('sid-1')).updated_at, +r1.updated_at);
  assert.equal(await rep('sid-1', [5, 6, 7, 8], 0.5), 'updated');
  // a hook that lost its state sends smaller numbers while it catches up: the row keeps the larger
  assert.equal(await rep('sid-1', [2, 2, 2, 2]), 'same');
  const r2 = await row('sid-1');
  assert.deepEqual([r2.input_tokens, r2.output_tokens, r2.cache_read_tokens, r2.cache_write_tokens, r2.cost_usd], ['5', '6', '7', '8', '0.5000']);
  assert.equal(await rep('sid-2', [0, 0, 0, 0]), 'ignored');
  assert.equal(await row('sid-2'), undefined);
  // text where a model id goes is stored as unknown
  assert.equal(await rep('sid-3', [1, 1, 1, 1], null, 'some words with spaces'), 'new');
  assert.equal((await row('sid-3')).model, 'unknown');
  await assert.rejects(rep('bad id!', [1, 1, 1, 1]), /session id/);
  await assert.rejects(rep('sid-4', [-1, 1, 1, 1]), /negative/);
  await assert.rejects(rep('sid-5', [1, 1, 1, 1], null, 'm', 'p'.repeat(101)), /at most 100 characters/);
  // the first report places the row: a later report from another pane cannot move it; another machine is refused
  await sql`select cb.iam('pc', 'w2:p1', 'W2@pc', 'other', 'builder', null, 'gpt-6', null, 'codex')`;
  assert.equal(await rep('sid-1', [9, 9, 9, 9], null, 'claude-test-1', 'w2:p1'), 'updated');
  const r3 = await row('sid-1');
  assert.deepEqual([r3.machine, r3.pane, r3.actor, r3.project, r3.agent, r3.output_tokens], ['pc', 'w1:p1', 'W1@pc', 'demo', 'claude', '9']);
  await assert.rejects(sql`select cb.usage_report('other-box', 'w1:p1', 'sid-1', 'm', 10, 10, 10, 10)`, /another machine/);
  // a pane not bound yet: actor, project and agent are filled in once it is
  assert.equal(await rep('sid-6', [1, 1, 1, 1], null, 'gpt-6', 'w3:p1'), 'new');
  assert.deepEqual([(await row('sid-6')).actor, (await row('sid-6')).agent], [null, null]);
  await sql`select cb.iam('pc', 'w3:p1', 'W3@pc', 'demo', 'builder', null, 'gpt-6', null, 'codex')`;
  assert.equal(await rep('sid-6', [1, 1, 1, 1], null, 'gpt-6', 'w3:p1'), 'updated');
  assert.deepEqual([(await row('sid-6')).actor, (await row('sid-6')).project, (await row('sid-6')).agent], ['W3@pc', 'demo', 'codex']);
});

// PR 208 review H1: a worker key may call cb.usage_report, bound to its machine. Two machines reporting the same new
// session id at once: the second must not see "no such row", wait for the first and then write over it.
test('a report that waits behind another machine\'s first report of the same session is refused and changes nothing', { timeout: 60_000 }, async () => {
  const sql = await freshDb(); clients.push(sql);
  const first = connect(TEST_URL, { max: 1 }), second = connect(TEST_URL, { max: 1, app: 'cb-test/second-report' });
  clients.push(first, second);
  let later!: Promise<string>;
  await first.begin(async (tx: any) => {
    await tx`select cb.usage_report('box-a', 'w1:p1', 'sid-race', 'model-a', 5, 5, 5, 5, 1)`;
    later = second`select cb.usage_report('box-b', 'w1:p1', 'sid-race', 'model-b', 900, 900, 900, 900, 9) as r`
      .then(([x]: any) => `written: ${x.r}`, (e: any) => `refused: ${e.message}`);
    let waiting = false;
    for (const end = Date.now() + 20_000; !waiting && Date.now() < end;) {
      waiting = !!(await sql`select 1 from pg_stat_activity where datname = current_database()
        and application_name = 'cb-test/second-report' and wait_event_type = 'Lock'`).length;
      if (!waiting) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(waiting, 'the second report is waiting for the first');
  });
  assert.match(await later, /^refused: .*another machine/);
  const rows = await sql`select machine, model, input_tokens, output_tokens, cost_usd from cb.session_usage where session_id = 'sid-race'`;
  assert.deepEqual(rows.map((r: any) => [r.machine, r.model, r.input_tokens, r.output_tokens, r.cost_usd]), [['box-a', 'model-a', '5', '5', '1.0000']]);
});

const cb = (args: string[], env: Record<string, string> = {}) => {
  const run = inRun('cli/cb.ts', { CB_ACTOR: 'orch', HERDR_PANE_ID: '', CB_MACHINE: 'testbox', ...env }, args);
  const r = spawnSync(process.execPath, [run.script, ...args], { encoding: 'utf8', timeout: 60_000, cwd: run.cwd, env: run.env });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};

test('cb.usage_summary and cb usage: one project or all, the sessions active in the window, cost only where reported', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await sql`select cb.iam('pc', 'w1:p1', 'W1@pc', 'demo', 'builder')`;
  await sql`select cb.iam('pc', 'w2:p1', 'W2@pc', 'other', 'builder')`;
  await sql`select cb.usage_report('pc', 'w1:p1', 'sid-a', 'claude-test-1', 1000, 20000, 3000000, 40000, 1.5)`;
  await sql`select cb.usage_report('pc', 'w1:p1', 'sid-b', 'claude-test-1', 10, 20, 30, 40)`;
  await sql`select cb.usage_report('pc', 'w2:p1', 'sid-c', 'claude-test-1', 7, 7, 7, 7, 2)`;
  await sql`select cb.usage_report('pc', 'w2:p1', 'sid-old', 'claude-test-1', 9, 9, 9, 9, 9)`;
  await sql`update cb.session_usage set updated_at = now() - interval '3 days' where session_id = 'sid-old'`;
  const [{ s }] = await sql`select cb.usage_summary('demo', '24 hours') as s`;
  assert.equal(s.totals.sessions, 2);
  assert.equal(s.totals.output_tokens, 20020);
  assert.equal(Number(s.totals.cost_usd), 1.5);
  assert.equal(s.totals.costed, 1);
  assert.match(s.note, /main session's last model.*subagents/);
  assert.deepEqual(s.sessions.map((r: any) => r.session_id), ['sid-a', 'sid-b']);
  const [{ all }] = await sql`select cb.usage_summary(null, '7 days') as all`;
  assert.equal(all.totals.sessions, 4);

  const r = cb(['usage', 'demo']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^2 sessions in demo active in the last 24h/);
  assert.match(r.out, /\n  in 1010 · out 20k · cache read 3\.0M · cache write 40k · \$1\.50 \(1 of 2 reported a cost\)\n/);
  assert.doesNotMatch(r.out, /by agent:/, 'single agent needs no breakdown');
  assert.match(r.out, /\n  W1@pc sid-a claude\/claude-test-1: in 1000 · out 20k[^\n]*\$1\.50\n  W1@pc sid-b claude\/claude-test-1: in 10 · out 20 · cache read 30 · cache write 40$/);
  const j = cb(['usage', '--all', '--since', '7d', '--json']);
  assert.equal(j.code, 0, j.err);
  const parsed = JSON.parse(j.out);
  assert.equal(parsed.totals.sessions, 4);
  assert.deepEqual(parsed.by_agent.map((g: any) => [g.agent, g.sessions]), [['claude', 4]]);
  const bad = cb(['usage', 'demo', '--since', 'yesterday']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /--since takes a number and m, h, d or w/);
});

test('#4965: usage_report keeps each session\'s agent; usage_summary and cb usage show and compare by agent', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('pc', 'w1:p1', 'B1@pc', 'demo', 'builder', null, 'sonnet', null, 'claude')`;
  await sql`select cb.iam('pc', 'w1:p2', 'B2@pc', 'demo', 'builder', null, 'gpt-6', null, 'codex')`;
  await sql`select cb.iam('pc', 'w1:p3', 'B3@pc', 'demo', 'builder', null, 'gemini-4', null, 'agy')`;

  await sql`select cb.usage_report('pc', 'w1:p1', 'sid-cl', 'claude-sonnet-4', 100, 500, 1000, 50, 1.25)`;
  await sql`select cb.usage_report('pc', 'w1:p2', 'sid-cx', 'gpt-6', 200, 800, 400, 0, 0.5)`;
  await sql`select cb.usage_report('pc', 'w1:p3', 'sid-ag', null, 50, 300, 0, 0, null)`;
  // a pre-#4965 row has no agent: another pane (or a pane reused by another actor) cannot stamp its agent onto it; its own seat fills it
  await sql`insert into cb.session_usage (session_id, machine, pane, actor, project, model, input_tokens, output_tokens)
    values ('sid-pre', 'pc', 'w1:p1', 'B1@pc', 'demo', 'claude-old', 10, 20),
           ('sid-pre-stay', 'pc', 'w9:p9', 'Old@pc', 'demo', 'claude-old', 5, 10)`;
  await sql`select cb.iam('pc', 'w9:p9', 'Other@pc', 'demo', 'builder', null, 'gpt-6', null, 'codex')`;
  assert.equal((await sql`select cb.usage_report('pc', 'w9:p9', 'sid-pre-stay', 'claude-old', 5, 10, 0, 0) as r`)[0].r, 'same');
  assert.equal((await sql`select agent from cb.session_usage where session_id = 'sid-pre-stay'`)[0].agent, null);
  assert.equal((await sql`select cb.usage_report('pc', 'w1:p2', 'sid-pre', 'claude-old', 10, 20, 0, 0) as r`)[0].r, 'same');
  assert.equal((await sql`select agent from cb.session_usage where session_id = 'sid-pre'`)[0].agent, null);
  assert.equal((await sql`select cb.usage_report('pc', 'w1:p1', 'sid-pre', 'claude-old', 10, 20, 0, 0) as r`)[0].r, 'updated');
  assert.equal((await sql`select agent from cb.session_usage where session_id = 'sid-pre'`)[0].agent, 'claude');
  // rebinding the pane to another agent never rewrites a session already recorded
  await sql`select cb.iam('pc', 'w1:p2', 'B2@pc', 'demo', 'builder', null, 'gemini-4', null, 'agy')`;
  assert.equal((await sql`select cb.usage_report('pc', 'w1:p2', 'sid-cx', 'gpt-6', 210, 800, 400, 0, 0.5) as r`)[0].r, 'updated');
  assert.equal((await sql`select agent from cb.session_usage where session_id = 'sid-cx'`)[0].agent, 'codex');

  await sql`select cb.ensure_project('quiet')`;
  const [{ empty }] = await sql`select cb.usage_summary('quiet', '24 hours') as empty`;
  assert.deepEqual([empty.totals.sessions, empty.by_agent, empty.sessions], [0, [], []]);

  const [{ s }] = await sql`select cb.usage_summary('demo', '24 hours') as s`;
  assert.deepEqual(
    s.by_agent.map((g: any) => [g.agent, g.sessions, g.output_tokens, g.cost_usd == null ? null : Number(g.cost_usd), g.costed]),
    [['claude', 2, 520, 1.25, 1], ['codex', 1, 800, 0.5, 1], ['agy', 1, 300, null, 0], [null, 1, 10, null, 0]],
  );
  const bySid = Object.fromEntries(s.sessions.map((x: any) => [x.session_id, x.agent]));
  assert.deepEqual(bySid, { 'sid-cl': 'claude', 'sid-cx': 'codex', 'sid-ag': 'agy', 'sid-pre': 'claude', 'sid-pre-stay': null });

  const out = cb(['usage', 'demo']);
  assert.equal(out.code, 0, out.err);
  assert.match(out.out, /\n  by agent:\n    claude \(2\): in 110 · out 520 · cache read 1000 · cache write 50 · \$1\.25 \(1 of 2 reported a cost\)\n    codex \(1\): in 210 · out 800 · cache read 400 · cache write 0 · \$0\.50 \(1 of 1 reported a cost\)\n    agy \(1\): in 50 · out 300 · cache read 0 · cache write 0 · no cost reported\n    unknown \(1\): in 5 · out 10 · cache read 0 · cache write 0 · no cost reported\n/);
  assert.match(out.out, /\n  B1@pc sid-cl claude\/claude-sonnet-4: /);
  assert.match(out.out, /\n  B2@pc sid-cx codex\/gpt-6: /);
  assert.match(out.out, /\n  B3@pc sid-ag agy: /);
  assert.match(out.out, /\n  Old@pc sid-pre- claude-old: /);
});

const hookRun = (env: Record<string, string>) =>
  inRun('hooks/usage-stop.mjs', { CB_MACHINE: 'testbox', CLAUDE_CONFIG_DIR: temp('cb-usage-nocfg-'), ...env });
/** The board at a port of this machine, in this run's kind. */
const onPort = (port: number): Record<string, string> => API ? boardAt(`http://127.0.0.1:${port}`) : { CB_DATABASE_URL: `postgres://cb@127.0.0.1:${port}/claude_board` };
const hook = (stdin: unknown, env: Record<string, string>) => {
  const run = hookRun(env);
  const t = Date.now();
  const r = spawnSync(process.execPath, [run.script], { input: typeof stdin === 'string' ? stdin : JSON.stringify(stdin),
    encoding: 'utf8', timeout: 30_000, cwd: run.cwd, env: run.env });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - t };
};
// the same, without blocking this process: a board or relay served from here must keep answering while the hook runs
const hookAsync = (stdin: unknown, env: Record<string, string>) => new Promise<{ code: number | null; out: string; err: string; ms: number }>((resolve) => {
  const run = hookRun(env);
  const t = Date.now();
  const c = spawn(process.execPath, [run.script], { cwd: run.cwd, env: run.env });
  let out = '', err = '';
  c.stdout.on('data', (b) => { out += b; });
  c.stderr.on('data', (b) => { err += b; });
  c.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t }));
  c.stdin.end(JSON.stringify(stdin));
});

test('the Stop hook: sends numbers only, prints nothing, exits 0; no herdr pane or a dead board costs nothing', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  await sql`select cb.iam('testbox', ${`p-usage-${process.pid}`}, 'W1@testbox', 'demo', 'builder')`;
  const d = temp('cb-usage-hook-');
  const f = join(d, 'sess.jsonl');
  const { text, want } = transcript(30);
  writeFileSync(f, text);
  const stdin = { hook_event_name: 'Stop', session_id: 'syn-session-1', transcript_path: f, stop_hook_active: false };
  const env = { HERDR_PANE_ID: `p-usage-${process.pid}`, CB_USAGE_STATE_DIR: d };

  const r = hook(stdin, env);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '');
  assert.equal(r.err, '');
  const [row] = await sql`select * from cb.session_usage where session_id = 'syn-session-1'`;
  assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens].map(Number), want);
  assert.deepEqual([row.machine, row.actor, row.project, row.model, row.cost_usd], ['testbox', 'W1@testbox', 'demo', 'claude-test-1', null]);
  assert.doesNotMatch(JSON.stringify(row), new RegExp(MARK));
  assert.doesNotMatch(JSON.stringify(row), /sess\.jsonl/);
  const state = JSON.parse(readFileSync(join(d, 'cb-usage', 'syn-session-1.json'), 'utf8'));
  assert.deepEqual(state.sent, { model: 'claude-test-1', input: want[0], output: want[1], cacheRead: want[2], cacheWrite: want[3], cost: null });
  assert.doesNotMatch(JSON.stringify(state), new RegExp(MARK));
  assert.equal(state.tried_at, undefined, 'a send that succeeded leaves no back-off');

  // the status line's fresh cost rides along
  const cfg = temp('cb-usage-cfg2-');
  mkdirSync(join(cfg, 'plugins', 'claude-hud'), { recursive: true });
  writeFileSync(join(cfg, 'plugins', 'claude-hud', 'daily-cost.json'), JSON.stringify({ sessions: { 'syn-session-1': { total: 0.75, ts: Date.now() } } }));
  assert.equal(hook(stdin, { ...env, CLAUDE_CONFIG_DIR: cfg }).code, 0);
  assert.equal((await sql`select cost_usd from cb.session_usage where session_id = 'syn-session-1'`)[0].cost_usd, '0.7500');

  // no herdr pane: not a board session, nothing read or written
  const d2 = temp('cb-usage-nopane-');
  const n = hook({ ...stdin, session_id: 'syn-session-2' }, { HERDR_PANE_ID: '', CB_USAGE_STATE_DIR: d2 });
  assert.equal(n.code, 0);
  assert.equal(existsSync(join(d2, 'cb-usage', 'syn-session-2.json')), false);
  // garbage on stdin, a bad session id: exit 0, silent
  for (const bad of ['not json', { session_id: '../../etc', transcript_path: f }]) {
    const b = hook(bad, { ...env, CB_USAGE_STATE_DIR: d2 });
    assert.deepEqual([b.code, b.out, b.err], [0, '', '']);
  }
  // a board that refuses: exit 0 at once, silent
  const dead = hook({ ...stdin, session_id: 'syn-session-3' }, { ...env, ...REFUSED });
  assert.deepEqual([dead.code, dead.out, dead.err], [0, '', '']);
  // a board that takes the connection and never answers: the deadline (DEADLINE_MS 1.9 s) ends the hook, exit 0, silent
  const hung = net.createServer((s) => { s.on('error', () => {}); });
  await new Promise<void>((r) => hung.listen(0, '127.0.0.1', () => r()));
  try {
    const asleep = onPort((hung.address() as net.AddressInfo).port);
    const h = await hookAsync({ ...stdin, session_id: 'syn-session-4' }, { ...env, ...asleep });
    assert.deepEqual([h.code, h.out, h.err], [0, '', '']);
    assert.ok(h.ms > 1000 && h.ms < 10_000, `${h.ms} ms: the deadline, not an early exit, ended it (slack for a loaded machine)`);
    // the next Stop, the board still silent: no new attempt for RETRY_MS, so it is fast (and the attempt mark stays)
    const st4 = () => JSON.parse(readFileSync(join(d, 'cb-usage', 'syn-session-4.json'), 'utf8'));
    const tried = st4().tried_at;
    assert.equal(typeof tried, 'number');
    appendFileSync(f, transcript(1, { from: 500 }).text);
    const again = await hookAsync({ ...stdin, session_id: 'syn-session-4' }, { ...env, ...asleep });
    assert.deepEqual([again.code, again.out, again.err], [0, '', '']);
    assert.equal(st4().tried_at, tried, 'no new attempt while backing off');
    assert.ok(again.ms < 1000, `${again.ms} ms`);
    console.log(`# board silent: first Stop ${h.ms} ms, the next ${again.ms} ms`);
  } finally { hung.close(); }
});

// every live seat has a relay, so this is the path the hook takes in production: it rides the relay's connection
test('the Stop hook reports through its seat\'s relay bridge when one is up', { timeout: 60_000 }, async () => {
  const sql = await freshDb(); clients.push(sql);
  const pane = `p-usage-bridge-${process.pid}`;
  const relay = relayBoard('testbox'); clients.push(relay);
  const served: string[] = [];
  const stop = await serveBridge(relay.db, seatKey('testbox', pane), relay.url, undefined, { served: (t: string) => served.push(t) });
  try {
    const d = temp('cb-usage-bridge-');
    const f = join(d, 'sess.jsonl');
    const { text, want } = transcript(8);
    writeFileSync(f, text);
    const h = await hookAsync({ hook_event_name: 'Stop', session_id: 'syn-bridge', transcript_path: f }, { HERDR_PANE_ID: pane, CB_USAGE_STATE_DIR: d });
    assert.deepEqual([h.code, h.out, h.err], [0, '', '']);
    assert.ok(served.includes('usage_report'), `served: ${served.join(' | ')}`);
    const [row] = await sql`select * from cb.session_usage where session_id = 'syn-bridge'`;
    assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens].map(Number), want);
  } finally { await stop(); }
});

test('the Stop hook on a large transcript reads at most BYTES_PER_RUN a Stop and catches up over the next ones', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  const d = temp('cb-usage-big-');
  const f = join(d, 'big.jsonl');
  const part = transcript(2000, { pad: 4000 });
  let want = [0, 0, 0, 0], i = 0;
  writeFileSync(f, '');
  // ~2000 turns of ~5 KB each, repeated (with fresh ids) to well over a whole run's bytes
  while (statSync(f).size < BYTES_PER_RUN * 1.5) {
    const p = i === 0 ? part : transcript(2000, { from: 2000 * i, pad: 4000 });
    appendFileSync(f, p.text); want = add(want, p.want); i++;
  }
  const stdin = { hook_event_name: 'Stop', session_id: 'syn-big', transcript_path: f };
  const env = { HERDR_PANE_ID: `p-big-${process.pid}`, CB_USAGE_STATE_DIR: d };
  const first = hook(stdin, env);
  assert.equal(first.code, 0, first.err);
  const offset = JSON.parse(readFileSync(join(d, 'cb-usage', 'syn-big.json'), 'utf8')).files.main.offset;
  assert.ok(offset > 0 && offset <= BYTES_PER_RUN, `read ${offset} bytes`);
  for (let k = 0; k < 20 && JSON.parse(readFileSync(join(d, 'cb-usage', 'syn-big.json'), 'utf8')).files.main.offset < statSync(f).size; k++)
    assert.equal(hook(stdin, env).code, 0);
  const [row] = await sql`select * from cb.session_usage where session_id = 'syn-big'`;
  assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens].map(Number), want);
});

test('the hook sends only a model id, and deletes state files untouched for 7 days', () => {
  assert.equal(modelId('claude-test-1'), 'claude-test-1');
  assert.equal(modelId('some words with spaces'), 'unknown');
  assert.equal(modelId(null), null);
  assert.equal(report({ totals: [1, 2, 3, 4], model: 'x'.repeat(101) }, null).model, 'unknown');
  const d = temp('cb-usage-clean-');
  saveState(d, 'old-one', loadState(d, 'old-one'));
  saveState(d, 'new-one', loadState(d, 'new-one'));
  const eightDays = Date.now() - 8 * 24 * 3600_000;
  utimesSync(join(stateDir(d), 'old-one.json'), new Date(eightDays), new Date(eightDays));
  cleanStates(d);
  assert.equal(existsSync(join(stateDir(d), 'old-one.json')), false);
  assert.equal(existsSync(join(stateDir(d), 'new-one.json')), true);
});
