// #5017: cb worktree remove refuses a worktree that is another live seat's recorded working folder (cb.sessions)
// unless the caller is that seat or the project lead, and fails closed with a next step if the board cannot be read.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import postgres from 'postgres';
import { freshDb, TEST_URL } from './helpers.ts'; // first: pins server/db.ts to TEST_URL
import { removeWorktree } from '../cli/worktree.ts';
import { bridgeFiles, seatKey } from '../cli/bridge.ts';
import { claudeEndpointPath } from '../cli/agents/claude.ts';

const { app } = await import('../server/main.ts');
const { sql: serverSql } = await import('../server/db.ts');
const { closeWorker } = await import('../server/worker.ts');

const clients: any[] = [];
const dirs: string[] = [];
after(async () => {
  await Promise.all([...clients.map((c) => c.end()), closeWorker(), serverSql.end()]);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cb-wt-5017-'));
  dirs.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'a.txt'), 'hello\n');
  git('add', '.');
  git('commit', '-m', 'init');
  const addWorktree = (name: string) => {
    const wt = join(root, name);
    git('worktree', 'add', '--detach', wt, 'HEAD');
    return wt;
  };
  const list = () => git('worktree', 'list', '--porcelain');
  return { root, repo, addWorktree, list };
}

const runCb = (args: string[], cwd: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'cb.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'pc', CB_ACTOR: '', HERDR_PANE_ID: '', ...env },
  });

const apiCall = (key: string, fn: string, args: object = {}) =>
  app.request(`/w/v1/call/${fn}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ args }),
  });

test('#5017 unit: removeWorktree fails closed on unreadable board, refuses another live seat\'s recorded folder (exact/subdir), documents unrecorded-cwd scope, and allows self, project lead, stale or other-machine seats', async () => {
  const { root, repo, addWorktree, list } = makeRepo();
  const wt = addWorktree('wt-owned');
  const sub = join(wt, 'pkg');
  mkdirSync(sub);

  // Missing readSessions fails closed
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true }),
    /could not read live sessions.*git worktree remove/i,
  );
  assert.equal(existsSync(wt), true);

  // Failing readSessions fails closed
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, readSessions: async () => { throw new Error('ECONNREFUSED'); } }),
    /could not read live sessions.*ECONNREFUSED.*refusing to remove/i,
  );
  assert.equal(existsSync(wt), true);

  // Another live seat whose recorded cwd is the worktree -> refused
  const sessions = [
    { actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wt, live: true },
    { actor: 'B2@pc', machine: 'pc', pane: 'p2', project: 'demo', role: 'builder', lead: false, cwd: repo, live: true },
    { actor: 'orch@pc', machine: 'pc', pane: 'p0', project: 'demo', role: 'lead', lead: true, cwd: repo, live: true },
    { actor: 'other-orch@pc', machine: 'pc', pane: 'p9', project: 'other', role: 'lead', lead: true, cwd: repo, live: true },
  ];
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => sessions }),
    /working folder of live seat B1@pc \(p1\).*cb tell/i,
  );
  assert.equal(existsSync(wt), true);
  assert.match(list(), /wt-owned/);

  // Another live seat whose recorded cwd is INSIDE the worktree (subdir) -> refused
  const inSub = [{ actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: sub, live: true }];
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => inSub }),
    /working folder of live seat B1@pc/i,
  );

  // Missing HERDR_PANE_ID cannot remove a live seat's recorded worktree
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: '', readSessions: async () => sessions }),
    /working folder of live seat B1@pc \(p1\).*pane/i,
  );

  // Lead of another project, or a lead bound with no project, cannot remove a live seat's worktree in demo (#5063)
  const sessionsWithNoProjLead = [
    ...sessions,
    { actor: 'noproj-orch@pc', machine: 'pc', pane: 'p8', project: null, role: 'lead', lead: true, cwd: repo, live: true },
  ];
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p9', readSessions: async () => sessionsWithNoProjLead }),
    /working folder of live seat B1@pc \(p1\)/i,
  );
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p8', readSessions: async () => sessionsWithNoProjLead }),
    /working folder of live seat B1@pc \(p1\)/i,
  );
  // A project lead cannot remove an unbound-project live seat's worktree either
  const unboundOwner = [
    { actor: 'unbound@pc', machine: 'pc', pane: 'p7', project: null, role: 'builder', lead: false, cwd: wt, live: true },
    { actor: 'orch@pc', machine: 'pc', pane: 'p0', project: 'demo', role: 'lead', lead: true, cwd: repo, live: true },
  ];
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p0', readSessions: async () => unboundOwner }),
    /working folder of live seat unbound@pc \(p7\)/i,
  );

  // Sibling prefix (wt-owned-other) does NOT block wt-owned
  const wtOther = addWorktree('wt-owned-other');
  const siblingSessions = [{ actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wtOther, live: true }];
  await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => siblingSessions });
  assert.equal(existsSync(wt), false);
  assert.equal(existsSync(wtOther), true);

  // Documented scope: a live seat with no recorded cwd (null/empty) is not checked (help says so explicitly),
  // and removeWorktree reports how many live seats had no recorded folder so cb worktree remove prints one line.
  const wtNoCwd = addWorktree('wt-nocwd');
  const noCwdSessions = [
    { actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: null, live: true },
    { actor: 'B3@pc', machine: 'pc', pane: 'p3', project: 'demo', role: 'builder', lead: false, cwd: '', live: true },
    { actor: 'B2@pc', machine: 'pc', pane: 'p2', project: 'demo', role: 'builder', lead: false, cwd: repo, live: true },
  ];
  const noCwdRes = await removeWorktree(wtNoCwd, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => noCwdSessions });
  assert.equal(existsSync(wtNoCwd), false);
  assert.equal(noCwdRes.unchecked, 2, 'must count other live seats with no recorded folder');

  // Stale (live: false) or another machine does NOT block
  const wtStale = addWorktree('wt-stale');
  const nonLive = [
    { actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wtStale, live: false },
    { actor: 'B1@mac', machine: 'mac', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wtStale, live: true },
  ];
  await removeWorktree(wtStale, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => nonLive });
  assert.equal(existsSync(wtStale), false);

  // Same seat (callerPane p1) removes its own worktree
  const wtSelf = addWorktree('wt-self');
  const selfSessions = [{ actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wtSelf, live: true }];
  await removeWorktree(wtSelf, { cwd: repo, force: true, machine: 'pc', callerPane: 'p1', readSessions: async () => selfSessions });
  assert.equal(existsSync(wtSelf), false);

  // Same-project lead (callerPane p0) removes another live seat's worktree
  const wtLead = addWorktree('wt-lead');
  const leadSessions = [
    { actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wtLead, live: true },
    { actor: 'orch@pc', machine: 'pc', pane: 'p0', project: 'demo', role: 'lead', lead: true, cwd: repo, live: true },
  ];
  await removeWorktree(wtLead, { cwd: repo, force: true, machine: 'pc', callerPane: 'p0', readSessions: async () => leadSessions });
  assert.equal(existsSync(wtLead), false);
});

test('#5017 help: cb help worktree and cb help json document recorded-folder scope, unchecked notice/JSON field, and accident-guard framing', () => {
  const { repo } = makeRepo();
  const h = runCb(['help', 'worktree'], repo);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /recorded/i, 'help must document recorded-folder scope');
  assert.match(h.stdout, /no recorded/i, 'help must state live seats without a recorded folder are not checked');
  assert.match(h.stdout, /note:.*not checked/i, 'help must document the unchecked live-seats notice line');
  assert.match(h.stdout, /unchecked/i, 'help must document the unchecked JSON field');
  assert.match(h.stdout, /accident guard.*not a security boundary/i, 'help must state this is an accident guard, not a security boundary');

  const hj = runCb(['help', 'json'], repo);
  assert.equal(hj.status, 0, hj.stderr);
  assert.match(hj.stdout, /worktree remove\s+\{removed, unlinked, fallback, cluster, unchecked\}/, 'cb help json must list unchecked in worktree remove shape');
});

test('#5017 e2e (Postgres + Worker API): cb.seat_cwd enforces calling seat actor, machine_sessions is scoped to key machine, cb iam saves cwd, and cb worktree remove protects live worktrees', async () => {
  await closeWorker();
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  const { repo, addWorktree, list } = makeRepo();

  const wt1 = addWorktree('wt-e2e-1');
  const wt2 = addWorktree('wt-e2e-2');

  // B1 binds from wt1 -> cb iam saves wt1 as B1's cwd
  const iam1 = runCb(['iam', 'B1@pc', 'demo', '--role', 'builder'], wt1, { HERDR_PANE_ID: 'p1' });
  assert.equal(iam1.status, 0, iam1.stderr);
  const iam2 = runCb(['iam', 'B2@pc', 'demo', '--role', 'builder'], repo, { HERDR_PANE_ID: 'p2' });
  assert.equal(iam2.status, 0, iam2.stderr);
  const iamLead = runCb(['iam', 'demo-orch@pc', 'demo', '--role', 'lead'], repo, { HERDR_PANE_ID: 'p0' });
  assert.equal(iamLead.status, 0, iamLead.stderr);

  // cb.seat_cwd: another seat cannot clear or overwrite B1@pc's folder (SQL actor check)
  await assert.rejects(
    async () => await sql`select cb.seat_cwd('pc', 'p1', '', 'B2@pc')`,
    /belongs to B1@pc, not B2@pc/i,
  );
  await assert.rejects(
    async () => await sql`select cb.seat_cwd('pc', 'p1', ${repo}, 'B2@pc')`,
    /belongs to B1@pc, not B2@pc/i,
  );
  const [stillWt1] = await sql`select cwd from cb.sessions where machine = 'pc' and pane = 'p1'`;
  assert.equal(stillWt1!.cwd, wt1, 'B1 cwd untouched after refused cross-seat seat_cwd');

  // Worker API: machine_sessions is scoped to the key's own machine (403 for another machine);
  // seat_cwd refuses another seat's pane (400 from SQL actor check) and succeeds for the owning seat.
  const pcKey = (await sql`select cb.key_issue('pc', 'machine', null) as key`)[0]!.key as string;
  const macKey = (await sql`select cb.key_issue('mac', 'machine', null) as key`)[0]!.key as string;
  const ownList = await apiCall(pcKey, 'machine_sessions', { machine: 'pc' });
  assert.equal(ownList.status, 200);
  const ownBody = await ownList.json() as any;
  assert.ok(ownBody.result.some((r: any) => r.actor === 'B1@pc' && r.cwd === wt1));

  const crossMachine = await apiCall(macKey, 'machine_sessions', { machine: 'pc' });
  assert.equal(crossMachine.status, 403, 'machine key must not read another machine\'s sessions');

  const crossSeatApi = await apiCall(pcKey, 'seat_cwd', { machine: 'pc', pane: 'p1', cwd: '', actor: 'B2@pc' });
  assert.equal(crossSeatApi.status, 400, 'worker API seat_cwd must refuse clearing another seat\'s folder');
  const ownSeatApi = await apiCall(pcKey, 'seat_cwd', { machine: 'pc', pane: 'p1', cwd: wt1, actor: 'B1@pc' });
  assert.equal(ownSeatApi.status, 200);

  // sessions_overview exposes cwd
  const [{ o }] = await sql`select cb.sessions_overview('demo') as o`;
  const b1 = o.find((x: any) => x.actor === 'B1@pc');
  assert.equal(b1?.cwd, wt1, 'sessions_overview exposes B1 cwd');

  // Unreachable board -> fails closed with a next step; worktree stays intact
  const offline = runCb(['worktree', 'remove', '--force', wt1], repo, { CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/closed', HERDR_PANE_ID: 'p0' });
  assert.notEqual(offline.status, 0);
  assert.match(offline.stderr, /could not read live sessions.*refusing to remove/i);
  assert.equal(existsSync(wt1), true);
  assert.match(list(), /wt-e2e-1/);

  // B2 cannot remove B1's live worktree, even with --as B1@pc, --as demo-orch@pc, or empty HERDR_PANE_ID
  for (const [paneEnv, extra] of [
    ['p2', []],
    ['p2', ['--as', 'B1@pc']],
    ['p2', ['--as', 'demo-orch@pc']],
    ['', ['--as', 'B1@pc']],
    ['', ['--as', 'demo-orch@pc']],
  ] as [string, string[]][]) {
    const deny = runCb(['worktree', 'remove', '--force', wt1, ...extra], repo, { HERDR_PANE_ID: paneEnv, CB_ACTOR: 'demo-orch@pc' });
    assert.notEqual(deny.status, 0, `expected refusal for pane=${paneEnv} extra=${extra.join(' ')}`);
    assert.match(deny.stderr, /working folder of live seat B1@pc \(p1\)/i);
    assert.equal(existsSync(wt1), true);
  }

  // B1 (the seat itself, running from repo) removes its own worktree cleanly
  const selfOk = runCb(['worktree', 'remove', '--force', wt1, '--json'], repo, { HERDR_PANE_ID: 'p1' });
  assert.equal(selfOk.status, 0, selfOk.stderr);
  assert.equal(existsSync(wt1), false);
  assert.doesNotMatch(list(), /wt-e2e-1/);

  // Lead removes another live seat's worktree cleanly
  await sql`select cb.seat_cwd('pc', 'p1', ${wt2}, 'B1@pc')`;
  const leadOk = runCb(['worktree', 'remove', '--force', wt2, '--json'], repo, { HERDR_PANE_ID: 'p0' });
  assert.equal(leadOk.status, 0, leadOk.stderr);
  assert.equal(existsSync(wt2), false);
  assert.doesNotMatch(list(), /wt-e2e-2/);

  // CLI text output prints one line when other live seats on this machine have no recorded working folder,
  // and omits it when all other live seats have a recorded folder.
  const wtCleanNotice = addWorktree('wt-e2e-clean-notice');
  const cleanOut = runCb(['worktree', 'remove', '--force', wtCleanNotice], repo, { HERDR_PANE_ID: 'p2' });
  assert.equal(cleanOut.status, 0, cleanOut.stderr);
  assert.doesNotMatch(cleanOut.stdout, /not checked/i);

  const wtNotice = addWorktree('wt-e2e-notice');
  await sql`select cb.iam('pc', 'p-null-1', 'B3@pc', 'demo', 'builder')`;
  await sql`select cb.iam('pc', 'p-null-2', 'B4@pc', 'demo', 'builder')`;
  const textOut = runCb(['worktree', 'remove', '--force', wtNotice], repo, { HERDR_PANE_ID: 'p2' });
  assert.equal(textOut.status, 0, textOut.stderr);
  assert.equal(existsSync(wtNotice), false);
  assert.match(textOut.stdout, /2 live seats.*no recorded working folder.*not checked/i);
});

test('#5063: pane takeover clears stale cwd in cb.iam and cb.inbox, and a lead bound with no project cannot bypass another project\'s seat', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.ensure_project('other')`;
  const { repo, addWorktree } = makeRepo();
  const wtTakeover = addWorktree('wt-5063-takeover');
  const wtSid = addWorktree('wt-5063-sid');
  const wtLead = addWorktree('wt-5063-lead');

  // 1. cb.iam: new actor taking over a pane clears the previous seat's cwd (never inherited)
  await sql`select cb.iam('pc', 'p-to', 'B1@pc', 'demo', 'builder')`;
  await sql`select cb.seat_cwd('pc', 'p-to', ${wtTakeover}, 'B1@pc')`;
  // Same actor re-binding in the same project keeps cwd
  await sql`select cb.iam('pc', 'p-to', 'B1@pc', 'demo', 'builder')`;
  const [sameRebind] = await sql`select cwd from cb.sessions where machine = 'pc' and pane = 'p-to'`;
  assert.equal(sameRebind!.cwd, wtTakeover, 'same actor + same project rebind keeps cwd');
  // Another actor taking over the pane clears cwd
  await sql`select cb.iam('pc', 'p-to', 'B2@pc', 'demo', 'builder')`;
  const [actorTakeover] = await sql`select actor, cwd from cb.sessions where machine = 'pc' and pane = 'p-to'`;
  assert.equal(actorTakeover!.actor, 'B2@pc');
  assert.equal(actorTakeover!.cwd, null, 'new actor taking over pane must clear stale cwd');
  // Same actor moving to another project (e.g. from the dashboard) keeps cwd so its worktree stays protected
  await sql`select cb.seat_cwd('pc', 'p-to', ${wtTakeover}, 'B2@pc')`;
  await sql`select cb.iam('pc', 'p-to', 'B2@pc', 'other', 'builder')`;
  const [projSwitch] = await sql`select project, cwd from cb.sessions where machine = 'pc' and pane = 'p-to'`;
  assert.equal(projSwitch!.project, 'other');
  assert.equal(projSwitch!.cwd, wtTakeover, 'same actor moving to another project must keep cwd');

  // 2. cb.inbox: new agent session_id on a reused pane clears stale cwd; same session_id keeps it
  await sql`select cb.iam('pc', 'p-sid', 'B1@pc', 'demo', 'builder')`;
  await sql`select cb.seat_cwd('pc', 'p-sid', ${wtSid}, 'B1@pc')`;
  await sql`select cb.inbox('pc', 'p-sid', 0, 'sid-1')`;
  const [sameSid] = await sql`select cwd from cb.sessions where machine = 'pc' and pane = 'p-sid'`;
  assert.equal(sameSid!.cwd, wtSid, 'initial/same session_id in cb.inbox keeps cwd');
  await sql`select cb.inbox('pc', 'p-sid', 0, 'sid-2')`;
  const [newSid] = await sql`select actor, project, cwd from cb.sessions where machine = 'pc' and pane = 'p-sid'`;
  assert.equal(newSid!.project, null);
  assert.equal(newSid!.cwd, null, 'new session_id taking over pane in cb.inbox must clear stale cwd');

  // 3. CLI E2E: a lead bound with no project cannot remove a live seat's worktree in demo
  const iamOwner = runCb(['iam', 'B1@pc', 'demo', '--role', 'builder'], wtLead, { HERDR_PANE_ID: 'p-own' });
  assert.equal(iamOwner.status, 0, iamOwner.stderr);
  const iamNoProjLead = runCb(['iam', 'noproj-orch@pc', '--role', 'lead'], repo, { HERDR_PANE_ID: 'p-npl' });
  assert.equal(iamNoProjLead.status, 0, iamNoProjLead.stderr);
  const deny = runCb(['worktree', 'remove', '--force', wtLead], repo, { HERDR_PANE_ID: 'p-npl' });
  assert.notEqual(deny.status, 0, 'lead bound with no project must be refused for demo worktree');
  assert.match(deny.stderr, /working folder of live seat B1@pc \(p-own\)/i);
  assert.equal(existsSync(wtLead), true);
});

test('#5017 concurrency: cb.seat_cwd refuses an old actor waiting behind a concurrent pane rebind without overwriting the new actor\'s cwd', async () => {
  const sql = await freshDb(); clients.push(sql);
  const conn2 = postgres(TEST_URL, { onnotice: () => {}, max: 1 }); clients.push(conn2);
  await sql`select cb.ensure_project('demo')`;
  const { repo, addWorktree } = makeRepo();
  const wtOld = addWorktree('wt-race-old');
  const wtNew = addWorktree('wt-race-new');

  await sql`select cb.iam('pc', 'p-race', 'B1@pc', 'demo', 'builder')`;
  await sql`select cb.seat_cwd('pc', 'p-race', ${wtOld}, 'B1@pc')`;

  // Hold an uncommitted pane rebind open on conn2 (row locked for B2@pc with wtNew)
  await conn2.unsafe('begin');
  await conn2`update cb.sessions set actor = 'B2@pc', cwd = ${wtNew} where machine = 'pc' and pane = 'p-race'`;

  // Concurrently, the old actor calls seat_cwd; it must block on the row lock, then refuse after commit
  const oldCall = sql`select cb.seat_cwd('pc', 'p-race', ${repo}, 'B1@pc')`.then(
    () => ({ ok: true as const }),
    (err: Error) => ({ ok: false as const, err }),
  );
  await new Promise((r) => setTimeout(r, 250));
  await conn2.unsafe('commit');

  const outcome = await oldCall;
  assert.equal(outcome.ok, false, 'stale actor seat_cwd must be refused after concurrent rebind');
  assert.match(outcome.err.message, /belongs to B2@pc, not B1@pc/i);
  const [row] = await sql`select actor, cwd from cb.sessions where machine = 'pc' and pane = 'p-race'`;
  assert.equal(row!.actor, 'B2@pc');
  assert.equal(row!.cwd, wtNew, 'new actor cwd must remain intact after concurrent stale seat_cwd');
});

test('#5017 relay regression: starting and restarting the relay with a controlled herdr launch-cwd fixture never overwrites a worktree cwd recorded by cb iam', { timeout: 60_000 }, async () => {
  // Cross-OS contract check: cli/relay.ts must never invoke seat_cwd at all (herdr reports launch cwd, not worktree cwd).
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, '..', 'cli', 'relay.ts'), 'utf8'), /\bseat_cwd\b/, 'cli/relay.ts must never write seat_cwd');

  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  const { root, repo, addWorktree } = makeRepo();
  const wt = addWorktree('wt-relay-keep');

  // Always use a per-pid isolated pane name and isolated machine name (never touch the host's live HERDR_PANE_ID).
  const M = `testbox-${process.pid}`;
  const pane = `p-relay-${process.pid}`;
  const otherPane = `p-other-${process.pid}`;
  const k = seatKey(M, pane);
  const files = [
    join(tmpdir(), `cb-relay-${k}.pid`),
    join(tmpdir(), `cb-relay-${k}.log`),
    join(tmpdir(), `cb-relay-${k}.held`),
    bridgeFiles(k).info,
    claudeEndpointPath(M, pane),
  ];
  const rmFiles = () => { for (const f of files) rmSync(f, { force: true }); };
  rmFiles();

  // Controlled herdr fixture on PATH: reports `repo` as this test pane's launch folder, so any relay code that reads
  // `herdr agent list` and writes seat_cwd would overwrite `wt` even on machines with no live host herdr pane.
  const binDir = join(root, 'fake-bin');
  mkdirSync(binDir);
  const agentListJson = JSON.stringify({ id: 'cli:agent:list', result: { agents: [{ pane_id: pane, cwd: repo }] } });
  const jsonFile = join(binDir, 'agent-list.json');
  writeFileSync(jsonFile, agentListJson);
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'herdr.cmd'), `@echo off\r\ntype "${jsonFile}"\r\n`);
  } else {
    const sh = join(binDir, 'herdr');
    writeFileSync(sh, `#!/bin/sh\ncat "${jsonFile}"\n`);
    chmodSync(sh, 0o755);
  }
  const fixturePath = `${binDir}${delimiter}${process.env.PATH ?? ''}`;

  const sockPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\cb-test-5017-${process.pid}-${Date.now()}`
    : join(root, 'inbox.sock');
  const srv = net.createServer((s) => s.end());
  await new Promise<void>((ok) => srv.listen(sockPath, ok));

  const children: ReturnType<typeof spawn>[] = [];
  const stopAll = async () => {
    for (const c of children) {
      if (c.exitCode === null) {
        c.kill();
        await new Promise((r) => c.once('exit', r));
      }
    }
    children.length = 0;
  };

  try {
    // Bind B1 inside the worktree via cb iam -> records wt as B1's cwd
    const iam1 = runCb(['iam', `B1@${M}`, 'demo', '--role', 'builder'], wt, { CB_MACHINE: M, HERDR_PANE_ID: pane });
    assert.equal(iam1.status, 0, iam1.stderr);
    const iam2 = runCb(['iam', `B2@${M}`, 'demo', '--role', 'builder'], repo, { CB_MACHINE: M, HERDR_PANE_ID: otherPane });
    assert.equal(iam2.status, 0, iam2.stderr);

    const relayEnv = {
      ...process.env,
      PATH: fixturePath,
      CB_DATABASE_URL: TEST_URL,
      CB_BOARD_URL: '',
      CB_MACHINE: M,
      CB_AGENT: '',
      CB_RELAY_SETTLE_MS: '0',
      HERDR_PANE_ID: pane,
      CLAUDE_CODE_MESSAGING_SOCKET: sockPath,
      CLAUDE_CODE_MESSAGING_TOKEN: 'tok',
    };

    const runRelayCycle = async (label: string) => {
      // Backdate last_seen so we can prove the relay actually completed inbox_ping + post-ping hooks
      await sql`update cb.sessions set last_seen = now() - interval '10 seconds' where machine = ${M} and pane = ${pane}`;
      const before = (await sql`select last_seen from cb.sessions where machine = ${M} and pane = ${pane}`)[0]!.last_seen as Date;
      const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'cli', 'relay.ts'), '--child', '--pane', pane], {
        cwd: repo,
        stdio: 'ignore',
        env: relayEnv,
      });
      children.push(child);
      let advanced = false;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const [{ last_seen }] = await sql`select last_seen from cb.sessions where machine = ${M} and pane = ${pane}`;
        if (new Date(last_seen).getTime() > before.getTime() + 1000) { advanced = true; break; }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(advanced, true, `${label}: relay must complete an inbox_ping heartbeat within 15 s`);
      // Give post-inbox hooks a brief moment to run if any existed
      await new Promise((r) => setTimeout(r, 500));
      await stopAll();
    };

    // Start relay once, then restart relay a second time from the main repo launch folder
    await runRelayCycle('initial start');
    await runRelayCycle('restart');

    const [afterRelay] = await sql`select cwd from cb.sessions where machine = ${M} and pane = ${pane}`;
    assert.equal(afterRelay!.cwd, wt, 'relay start/restart must never overwrite worktree cwd recorded by cb iam');

    // Another seat is STILL refused from removing B1's worktree
    const deny = runCb(['worktree', 'remove', '--force', wt], repo, { CB_MACHINE: M, HERDR_PANE_ID: otherPane });
    assert.notEqual(deny.status, 0, 'B2 must still be refused after B1 relay start/restart');
    assert.match(deny.stderr, new RegExp(`working folder of live seat B1@${M}`, 'i'));
    assert.equal(existsSync(wt), true);
  } finally {
    await stopAll();
    await new Promise<void>((ok) => srv.close(() => ok()));
    rmFiles();
  }
});
