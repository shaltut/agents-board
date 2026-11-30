// #5017: cb worktree remove refuses a worktree that is a live seat's working folder (cb.sessions) unless the caller
// is that seat or the lead, and fails closed with a next step if the board cannot be read.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { freshDb, TEST_URL } from './helpers.ts';
import { removeWorktree } from '../cli/worktree.ts';

const clients: any[] = [];
const dirs: string[] = [];
after(async () => {
  await Promise.all(clients.map((c) => c.end()));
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
    env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'pc', HERDR_PANE_ID: '', ...env },
  });

test('#5017 unit: removeWorktree fails closed when board sessions cannot be read, refuses another live seat\'s worktree (exact or subdir), and allows self, lead, stale or other-machine seats', async () => {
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

  // Another live seat whose cwd is the worktree -> refused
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

  // Another live seat whose cwd is INSIDE the worktree (subdir) -> refused
  const inSub = [{ actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: sub, live: true }];
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => inSub }),
    /working folder of live seat B1@pc/i,
  );

  // Unbound pane or missing HERDR_PANE_ID cannot remove a live seat's worktree
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: '', readSessions: async () => sessions }),
    /working folder of live seat B1@pc \(p1\).*pane/i,
  );

  // Lead of another project cannot remove a live seat's worktree in demo
  await assert.rejects(
    async () => await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p9', readSessions: async () => sessions }),
    /working folder of live seat B1@pc \(p1\)/i,
  );

  // Sibling prefix (wt-owned-other) does NOT block wt-owned
  const wtOther = addWorktree('wt-owned-other');
  const siblingSessions = [{ actor: 'B1@pc', machine: 'pc', pane: 'p1', project: 'demo', role: 'builder', lead: false, cwd: wtOther, live: true }];
  await removeWorktree(wt, { cwd: repo, force: true, machine: 'pc', callerPane: 'p2', readSessions: async () => siblingSessions });
  assert.equal(existsSync(wt), false);
  assert.equal(existsSync(wtOther), true);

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

test('#5017 e2e (Postgres): cb iam saves cwd, cb worktree remove refuses another live seat, resists --as spoofing, allows owner and lead, and fails closed when board is unreachable', async () => {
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

  // sessions_overview exposes cwd
  const [{ o }] = await sql`select cb.sessions_overview('demo') as o`;
  const b1 = o.find((x: any) => x.actor === 'B1@pc');
  assert.ok(b1?.cwd, 'sessions_overview exposes B1 cwd');

  // Unreachable board -> fails closed with a next step; worktree stays intact
  const offline = runCb(['worktree', 'remove', '--force', wt1], repo, { CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/closed', HERDR_PANE_ID: 'p0' });
  assert.notEqual(offline.status, 0);
  assert.match(offline.stderr, /could not read live sessions.*refusing to remove/i);
  assert.equal(existsSync(wt1), true);
  assert.match(list(), /wt-e2e-1/);

  // B2 cannot remove B1's live worktree, even with --as B1@pc, --as demo-orch@pc, or clearing HERDR_PANE_ID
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
  await sql`select cb.seat_cwd('pc', 'p1', ${wt2})`;
  const leadOk = runCb(['worktree', 'remove', '--force', wt2, '--json'], repo, { HERDR_PANE_ID: 'p0' });
  assert.equal(leadOk.status, 0, leadOk.stderr);
  assert.equal(existsSync(wt2), false);
  assert.doesNotMatch(list(), /wt-e2e-2/);
});
