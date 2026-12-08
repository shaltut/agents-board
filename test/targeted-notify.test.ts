// #3219: project-scoped cb.notify() payloads and fail-open relay filtering.
// Proves: (1) DB triggers emit table:project on project-scoped writes, both projects on project moves, and bare table
// (untargeted) on global/cross-project writes (broadcasts, global memory, lock messages, questions, asks);
// (2) web invalidation (keysFor + tableOf) still maps every payload to the right table keys;
// (3) a live relay skips other-project wakes without EVER dropping a notice meant for it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { freshDb, postgres, TEST_URL } from './helpers.ts';
import { seatKey } from '../cli/bridge.ts';
import { clearClaudeEndpoint, claudeEndpointPath } from '../cli/agents/claude.ts';
import { tableOf } from '../cli/notice-wake.ts';
import { keysFor, TABLE_KEYS } from '../web/src/lib/invalidate.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }
const webDb = () => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-web' } }); clients.push(c); return c; };

const M = 'testbox';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(50); }
  return false;
}
function sockPath(name: string) {
  const tag = `${name}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  return process.platform === 'win32' ? String.raw`\\.\pipe\cb-t3219-${tag}` : join(tmpdir(), `cb-t3219-${tag}.sock`);
}
function fakeInbox(path: string, token: string) {
  const got: any[] = [];
  const srv = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n'); buf = lines.pop()!;
      if (lines.length && JSON.parse(lines[0]!).token !== token) return c.destroy();
      for (const l of lines.slice(1)) if (l) got.push(JSON.parse(l));
    });
    c.on('error', () => {});
  });
  const ready = new Promise<void>((res, rej) => { srv.once('error', rej); srv.listen(path, () => res()); });
  return { got, ready, close: () => new Promise<void>((res) => srv.close(() => res())) };
}

test('cb.notify emits table:project for project writes and bare table (untargeted) for global/cross-project writes (#3219)', async () => {
  const sql = await db();
  const web = webDb();
  await sql`select cb.ensure_project('alpha'), cb.ensure_project('beta')`;
  await sql`select cb.iam(${M}, 'p1', 'W1@testbox', 'alpha', 'builder')`;
  await sql`select cb.iam(${M}, 'p2', 'W2@testbox', 'beta')`;

  const heard: string[] = [];
  const listener = postgres(TEST_URL, { onnotice: () => {}, max: 1 });
  clients.push(listener);
  await listener.listen('cb', (p) => heard.push(p));

  const capture = async (fn: () => Promise<unknown>) => {
    heard.length = 0;
    await fn();
    await until(() => heard.length > 0, 2000);
    await wait(100);
    return [...heard];
  };

  // 1. Task add & log in alpha -> scoped to alpha
  const addP = await capture(() => sql`select cb.task_add(project => 'alpha', title => 'Alpha card', actor => 'W1@testbox')`);
  assert.ok(addP.includes('tasks:alpha'), `got ${addP}`);
  assert.ok(addP.includes('events:alpha'), `got ${addP}`);
  assert.ok(addP.every((p) => p.endsWith(':alpha')), `expected only :alpha, got ${addP}`);

  const logP = await capture(() => sql`select cb.log(project => 'alpha', summary => 'progress note', task_id => '1', actor => 'W1@testbox')`);
  assert.deepEqual(logP, ['events:alpha']);

  // 2. Moving a task across projects notifies BOTH old and new project
  const moveP = await capture(() => sql`select cb.task_update('1', '{"project":"beta"}'::jsonb, 'W1@testbox')`);
  assert.ok(moveP.includes('tasks:alpha'), `missing old project: ${moveP}`);
  assert.ok(moveP.includes('tasks:beta'), `missing new project: ${moveP}`);

  // 3. Project broadcast -> scoped; global broadcast -> untargeted bare 'events'
  const projBc = await capture(() => sql`select cb.broadcast('alpha heads up', 'alpha', 'W1@testbox', false)`);
  assert.deepEqual(projBc, ['events:alpha']);
  const globBc = await capture(() => sql`select cb.broadcast('everyone freeze', null, 'W1@testbox', true)`);
  assert.deepEqual(globBc, ['events']);

  // 4. Project memory -> scoped; global memory -> untargeted bare 'memories' and 'events'
  const projMem = await capture(() => sql`select cb.mem_add(project => 'alpha', title => 'Alpha fact', kind => 'fact', body => '', actor => 'W1@testbox')`);
  assert.ok(projMem.includes('memories:alpha') && projMem.includes('events:alpha'), `got ${projMem}`);
  const globMem = await capture(() => sql`select cb.mem_add(project => 'global', title => 'Global fact', kind => 'fact', body => '', actor => 'ahmed')`);
  assert.ok(globMem.includes('memories') && globMem.includes('events'), `got ${globMem}`);

  // 5. Lock force-release message (project NULL) -> untargeted bare 'events'
  await sql`select cb.lock_take('db', 'W1@testbox')`;
  const lockP = await capture(() => sql`select cb.lock_release('db', 'W2@testbox', true)`);
  assert.ok(lockP.includes('events'), `got ${lockP}`);

  // 6. Question answer (can cross projects via reply_to) -> untargeted bare 'questions' and 'events'
  await sql`select cb.ask(project => 'beta', body => 'Cross-project q?', options => '[{"label":"Yes"},{"label":"No"}]'::jsonb, reply_to => ${sql.json({ machine: M, pane: 'p1' })}, actor => 'W1@testbox')`;
  const ansP = await capture(() => web`select cb.answer('1', 'Yes', 'ahmed')`);
  assert.ok(ansP.includes('questions'), `missing untargeted questions: ${ansP}`);
  assert.ok(ansP.includes('events'), `missing untargeted events: ${ansP}`);

  // 7. Ahmed ask (can cross projects via to_actor) -> untargeted bare 'asks' and 'events'
  const askP = await capture(() => web`select cb.ask_open('W1@testbox', 'Status check?', null, 'beta', 'ahmed')`);
  assert.ok(askP.includes('asks'), `missing untargeted asks: ${askP}`);
  assert.ok(askP.includes('events'), `missing untargeted events: ${askP}`);

  // 7b. Post-rebind recipients: W1 joins alpha huddle and holds alpha card, then rebinds to beta.
  // Huddle lines and held-card edits/reassignments in alpha must notify beta too (not gamma).
  await sql`select cb.ensure_project('gamma')`;
  const hud = (await sql`select cb.huddle_open('Alpha sync', '["W1@testbox"]'::jsonb, null, 'ahmed', 'alpha') as id`)[0]!.id;
  const held = (await sql`select cb.task_add(project => 'alpha', title => 'Held alpha card', status => 'in_progress', assignee => 'W1@testbox', actor => 'ahmed') as id`)[0]!.id;
  await sql`select cb.iam(${M}, 'p1', 'W1@testbox', 'beta')`;

  const hudSayP = await capture(() => sql`select cb.huddle_say(${String(hud)}, 'still in alpha huddle', 'ahmed')`);
  assert.ok(hudSayP.includes('events:alpha') && hudSayP.includes('events:beta'), `missing rebound huddle member project: ${hudSayP}`);
  assert.ok(!hudSayP.includes('events:gamma'), `should not wake unrelated gamma: ${hudSayP}`);

  const heldNoteP = await capture(() => sql`select cb.log(project => 'alpha', summary => 'ping on held card', task_id => ${String(held)}, actor => 'ahmed')`);
  assert.ok(heldNoteP.includes('events:alpha') && heldNoteP.includes('events:beta'), `missing rebound assignee project on note: ${heldNoteP}`);

  const reassignP = await capture(() => sql`select cb.task_update(${String(held)}, '{"assignee":"W2@testbox"}'::jsonb, 'ahmed')`);
  assert.ok(reassignP.includes('events:alpha') && reassignP.includes('events:beta'), `missing rebound previous-assignee project: ${reassignP}`);

  // Board-generated direct message with project='alpha' addressed to W1 (now in beta) must also notify beta
  const partMsgP = await capture(() => sql`insert into cb.events (actor, project, kind, summary, data) values ('board', 'alpha', 'message', 'part closed', '{"to":"W1@testbox"}'::jsonb)`);
  assert.ok(partMsgP.includes('events:alpha') && partMsgP.includes('events:beta'), `missing rebound message recipient project: ${partMsgP}`);

  // 8. Web SSE tableOf() maps every payload back to TABLE_KEYS (never falls back to 'all')
  for (const p of [...addP, ...logP, ...moveP, ...projBc, ...globBc, ...projMem, ...globMem, ...ansP, ...askP, ...hudSayP, ...heldNoteP, ...reassignP, ...partMsgP]) {
    const t = tableOf(p);
    assert.ok(t in TABLE_KEYS, `tableOf(${p}) = ${t} not in TABLE_KEYS`);
    assert.notEqual(keysFor(new Set([t])), 'all');
  }
});

test('live relay skips other-project notices and never drops any notice meant for it (#3219)', { timeout: 60_000 }, async () => {
  const sql = await db();
  const web = webDb();
  await sql`select cb.ensure_project('alpha'), cb.ensure_project('beta')`;
  const pane = `p-t3219-${process.pid}`, sock = sockPath('live');
  const key = seatKey(M, pane);
  const files = [join(tmpdir(), `cb-relay-${key}.pid`), join(tmpdir(), `cb-relay-${key}.log`),
    join(tmpdir(), `cb-relay-${key}.bridge`), join(tmpdir(), `cb-relay-${key}.held`), claudeEndpointPath(M, pane)];
  const cleanup = () => { for (const f of files) fs.rmSync(f, { force: true }); clearClaudeEndpoint(M, pane, sock); };
  cleanup();

  await sql`select cb.iam(${M}, ${pane}, 'W1@testbox', 'alpha', 'builder')`;
  await sql`select cb.iam(${M}, 'p-other', 'W2@testbox', 'beta')`;
  await sql`select cb.iam(${M}, 'p-alpha2', 'W3@testbox', 'alpha')`; // a same-project sender: the tell fence (#6178) refuses beta's W2
  const inbox = fakeInbox(sock, 'tok');
  await inbox.ready;

  const env = {
    ...process.env,
    CB_DATABASE_URL: TEST_URL,
    CB_BOARD_URL: '',
    CB_MACHINE: M,
    HERDR_PANE_ID: pane,
    CLAUDE_CODE_MESSAGING_SOCKET: sock,
    CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
    CB_RELAY_SETTLE_MS: '0',
  };
  const relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--pane', pane, '--agent', 'claude'], { stdio: 'ignore', env });
  const text = () => inbox.got.map((g: any) => String(g.message?.content ?? '')).join('\n');
  const lastSeen = async () => Number((await sql`select extract(epoch from last_seen) as t from cb.sessions where machine = ${M} and pane = ${pane}`)[0].t);

  try {
    // Wait until relay is up, its binding is vouched, and the startup onlisten wake (<= 750 ms) has settled
    assert.ok(await until(() => fs.existsSync(join(tmpdir(), `cb-relay-${key}.bridge`)), 10_000), 'relay up');
    await wait(1200);
    const seenBeforeBeta = await lastSeen();

    // 1. Write in unrelated project beta: alpha relay MUST skip (last_seen must NOT advance within 1.5 s)
    await sql`select cb.task_add(project => 'beta', title => 'Beta noise', actor => 'W2@testbox')`;
    await sql`select cb.log(project => 'beta', summary => 'beta chatter', actor => 'W2@testbox')`;
    await wait(1500);
    assert.equal(await lastSeen(), seenBeforeBeta, 'alpha relay woke for beta-only writes');

    // 2. Same-project message (alpha) -> MUST deliver promptly
    await sql`select cb.tell('W1@testbox', 'alpha direct ping?', 'W3@testbox')`;
    // Note: cb.tell resolves W1@testbox's bound project ('alpha'); the sender W3 is in alpha too
    assert.ok(await until(() => text().includes('alpha direct ping?'), 4000), `missed same-project tell: ${text()}`);

    // 3. Global broadcast (project NULL) -> MUST deliver promptly
    await web`select cb.broadcast('global maintenance now', null, 'ahmed', true)`;
    assert.ok(await until(() => text().includes('global maintenance now'), 4000), `missed global broadcast: ${text()}\nLOG:\n${fs.readFileSync(files[1]!, 'utf8')}`);

    // 4. Cross-project question answer (question in beta, reply_to alpha pane) -> MUST deliver promptly
    await sql`select cb.ask(project => 'beta', body => 'Cross project answer?', options => '[{"label":"Go"},{"label":"Stop"}]'::jsonb, reply_to => ${sql.json({ machine: M, pane })}, actor => 'W1@testbox')`;
    await web`select cb.answer('1', 'Go', 'ahmed')`;
    assert.ok(await until(() => text().includes('Cross project answer?'), 4000), `missed cross-project answer: ${text()}`);

    // 5. Cross-project Ahmed ask (project beta, to_actor W1@testbox in alpha) -> MUST deliver promptly
    await web`select cb.ask_open('W1@testbox', 'Urgent cross-project ask', null, 'beta', 'ahmed')`;
    assert.ok(await until(() => text().includes('Urgent cross-project ask'), 4000), `missed cross-project Ahmed ask: ${text()}`);

    // 6. Global memory confirmed by Ahmed -> MUST deliver promptly
    await web`select cb.mem_add(project => 'global', title => 'Global rule for all seats', kind => 'rule', body => '', actor => 'ahmed')`;
    assert.ok(await until(() => text().includes('Global rule for all seats'), 4000), `missed global memory: ${text()}`);

    // 7. Rebind pane from alpha to beta while still in an alpha huddle and holding alpha cards:
    //    once beta is vouched (proven by gamma noise causing 0 wake), alpha huddle lines and
    //    held-card cancel/reassignment MUST still deliver promptly (well before the 30 s safety poll).
    await sql`select cb.ensure_project('gamma')`;
    const hud = (await sql`select cb.huddle_open('Alpha huddle', '["W1@testbox"]'::jsonb, null, 'ahmed', 'alpha') as id`)[0]!.id;
    const held1 = (await sql`select cb.task_add(project => 'alpha', title => 'Held card to reassign', status => 'in_progress', assignee => 'W1@testbox', actor => 'ahmed') as id`)[0]!.id;
    const held2 = (await sql`select cb.task_add(project => 'alpha', title => 'Held card to cancel', status => 'in_progress', assignee => 'W1@testbox', actor => 'ahmed') as id`)[0]!.id;
    assert.ok(await until(() => text().includes('Held card to cancel'), 4000), 'initial held card notice delivered');

    await sql`select cb.iam(${M}, ${pane}, 'W1@testbox', 'beta')`;
    await wait(1400);
    // Prove the beta binding is vouched and actively filtering (unrelated gamma noise does not wake)
    const seenOnBeta = await lastSeen();
    await sql`select cb.task_add(project => 'gamma', title => 'Gamma noise', actor => 'W2@testbox')`;
    await wait(1500);
    assert.equal(await lastSeen(), seenOnBeta, 'beta relay woke for unrelated gamma noise (not vouched?)');

    await sql`select cb.tell('W1@testbox', 'now in beta?', 'W2@testbox')`;
    assert.ok(await until(() => text().includes('now in beta?'), 4000), `missed message after rebind to beta: ${text()}`);

    // Post-rebind alpha huddle line -> must arrive promptly (<< 30 s safety poll)
    await web`select cb.huddle_say(${String(hud)}, 'post-rebind alpha huddle line', 'ahmed')`;
    assert.ok(await until(() => text().includes('post-rebind alpha huddle line'), 4000), `missed post-rebind alpha huddle line: ${text()}`);

    // Post-rebind held-card reassignment (previous assignee W1) -> must arrive promptly
    const beforeReassign = inbox.got.length;
    await web`select cb.task_update(${String(held1)}, '{"assignee":"W2@testbox"}'::jsonb, 'ahmed')`;
    assert.ok(await until(() => inbox.got.slice(beforeReassign).some((g: any) => String(g.message?.content ?? '').includes('Held card to reassign')), 4000), `missed post-rebind reassignment wake: ${text()}`);

    // Post-rebind held-card cancellation (current assignee W1) -> must arrive promptly
    await web`select cb.task_move(${String(held2)}, 'cancelled', 'stop now', 'ahmed')`;
    assert.ok(await until(() => text().includes('stop now'), 4000), `missed post-rebind cancel wake: ${text()}`);
  } finally {
    try { relay.kill(); } catch {}
    await inbox.close();
    cleanup();
  }
});

test('worker API mode: relay skips other-project SSE notices (0 inbox_ping calls) and delivers its own + global + cross-project (#3219)', { timeout: 60_000 }, async () => {
  const sql = await db();
  const web = webDb();
  const { apiBoardFor } = await import('./api-board.ts');
  const worker = await apiBoardFor();
  const keysDir = fs.mkdtempSync(join(tmpdir(), 'cb-t3219-keys-'));
  await sql`select cb.ensure_project('alpha'), cb.ensure_project('beta')`;
  const pane = `p-t3219-api-${process.pid}`, sock = sockPath('api');
  const key = seatKey(M, pane);
  const files = [join(tmpdir(), `cb-relay-${key}.pid`), join(tmpdir(), `cb-relay-${key}.log`),
    join(tmpdir(), `cb-relay-${key}.bridge`), join(tmpdir(), `cb-relay-${key}.held`), claudeEndpointPath(M, pane)];
  const cleanup = () => { for (const f of files) fs.rmSync(f, { force: true }); clearClaudeEndpoint(M, pane, sock); fs.rmSync(keysDir, { recursive: true, force: true }); };
  for (const f of files) fs.rmSync(f, { force: true });

  await sql`select cb.iam(${M}, ${pane}, 'W1@testbox', 'alpha', 'builder')`;
  await sql`select cb.iam(${M}, 'p-other', 'W2@testbox', 'beta')`;
  await sql`select cb.iam(${M}, 'p-alpha2', 'W3@testbox', 'alpha')`; // a same-project sender: the tell fence (#6178) refuses beta's W2
  const issued = (await sql`select cb.key_issue(${M}, 'machine') as key`)[0]!.key as string;
  const apiEnv = worker.env(issued, keysDir, 'machine');
  const inbox = fakeInbox(sock, 'tok');
  await inbox.ready;

  const env = {
    ...process.env,
    ...apiEnv,
    CB_MACHINE: M,
    HERDR_PANE_ID: pane,
    CLAUDE_CODE_MESSAGING_SOCKET: sock,
    CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
    CB_RELAY_SETTLE_MS: '0',
  };
  const relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--pane', pane, '--agent', 'claude'], { stdio: 'ignore', env });
  const text = () => inbox.got.map((g: any) => String(g.message?.content ?? '')).join('\n');
  const pings = () => worker.seen.filter((fn) => fn === 'inbox_ping').length;

  try {
    assert.ok(await until(() => fs.existsSync(join(tmpdir(), `cb-relay-${key}.bridge`)), 10_000), 'API relay up');
    await wait(1200);
    const beforeBeta = pings();

    // Unrelated project beta writes: 0 inbox_ping calls over the worker API
    await sql`select cb.task_add(project => 'beta', title => 'Beta API noise', actor => 'W2@testbox')`;
    await sql`select cb.log(project => 'beta', summary => 'beta API chatter', actor => 'W2@testbox')`;
    await wait(1500);
    assert.equal(pings(), beforeBeta, `API relay called inbox_ping on beta-only writes (${pings() - beforeBeta} extra calls)`);

    // Same-project tell + global broadcast + cross-project answer: all deliver promptly
    await sql`select cb.tell('W1@testbox', 'api alpha ping?', 'W3@testbox')`;
    assert.ok(await until(() => text().includes('api alpha ping?'), 5000), `missed API alpha tell: ${text()}`);

    await web`select cb.broadcast('api global notice', null, 'ahmed', true)`;
    assert.ok(await until(() => text().includes('api global notice'), 5000), `missed API global broadcast: ${text()}`);

    await sql`select cb.ask(project => 'beta', body => 'API cross-project q?', options => '[{"label":"Yes"},{"label":"No"}]'::jsonb, reply_to => ${sql.json({ machine: M, pane })}, actor => 'W1@testbox')`;
    await web`select cb.answer('1', 'Yes', 'ahmed')`;
    assert.ok(await until(() => text().includes('API cross-project q?'), 5000), `missed API cross-project answer: ${text()}`);

    // Post-rebind API mode: join alpha huddle + hold alpha card, rebind to beta, prove beta is vouched via gamma noise,
    // then verify alpha huddle line and held-card reassignment deliver promptly (well before 30 s poll).
    await sql`select cb.ensure_project('gamma')`;
    const hud = (await sql`select cb.huddle_open('API alpha huddle', '["W1@testbox"]'::jsonb, null, 'ahmed', 'alpha') as id`)[0]!.id;
    const held = (await sql`select cb.task_add(project => 'alpha', title => 'API held alpha card', status => 'in_progress', assignee => 'W1@testbox', actor => 'ahmed') as id`)[0]!.id;
    assert.ok(await until(() => text().includes('API held alpha card'), 5000), 'initial API held card notice delivered');

    await sql`select cb.iam(${M}, ${pane}, 'W1@testbox', 'beta')`;
    await wait(1400);
    const beforeGamma = pings();
    await sql`select cb.task_add(project => 'gamma', title => 'Gamma API noise', actor => 'W2@testbox')`;
    await wait(1500);
    assert.equal(pings(), beforeGamma, `API beta relay called inbox_ping on gamma-only write (${pings() - beforeGamma} extra calls)`);

    await web`select cb.huddle_say(${String(hud)}, 'api post-rebind huddle line', 'ahmed')`;
    assert.ok(await until(() => text().includes('api post-rebind huddle line'), 5000), `missed API post-rebind huddle line: ${text()}`);

    await web`select cb.task_update(${String(held)}, '{"assignee":"W2@testbox"}'::jsonb, 'ahmed')`;
    assert.ok(await until(() => text().includes('edited assignee'), 5000), `missed API post-rebind reassignment wake: ${text()}`);
  } finally {
    try { relay.kill(); } catch {}
    await inbox.close();
    await worker.close();
    cleanup();
  }
});
