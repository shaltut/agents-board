// #5007: on Windows, pnpm's node_modules/.pnpm layout puts NTFS directory junctions (e.g. .pnpm/node_modules/@pkg ->
// .pnpm/@pkg/...) alphabetically after their targets. git worktree remove deletes the target first, turning the junction
// into a dangling junction, fails with "Directory not empty" (exit 255) leaving node_modules and later entries behind,
// and still unregisters the worktree. Read-only seats (reviewer/qa/investigator) cannot run Remove-Item.
// cb worktree remove <path> [--force] removes only a linked worktree git registered for this repo, after stopping any
// worktree test Postgres cluster and verifying no process holds it, refusing everything else by name.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ensurePg, pgCtl, testPgPort } from '../db/pg.ts';
import { evaluate } from '../kit/guard/core.mjs';
import { removeWorktree } from '../cli/worktree.ts';
import { freshDb, TEST_URL } from './helpers.ts';

const noSessions = async () => [];
const clients: any[] = [];
const dirs: string[] = [];
after(async () => {
  await Promise.all(clients.map((c) => c.end()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cb-wt-5007-'));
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
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.pgdata/\n');
  writeFileSync(join(repo, 'a.txt'), 'hello\n');
  git('add', '.');
  git('commit', '-m', 'init');
  const addWorktree = (name: string) => {
    const wt = join(root, name);
    git('worktree', 'add', '--detach', wt, 'HEAD');
    return wt;
  };
  const list = () => git('worktree', 'list', '--porcelain');
  return { root, repo, git, addWorktree, list };
}

/** Creates the exact pnpm Windows NTFS junction layout (target alphabetically before junction) inside `wt`. */
function addPnpmJunctionLayout(wt: string) {
  const target = join(wt, 'node_modules', '.pnpm', '@scope+pkg@1.0.0', 'node_modules', '@scope', 'pkg');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'index.js'), 'export const x = 1;\n');
  const linkParent = join(wt, 'node_modules', '.pnpm', 'node_modules', '@scope');
  mkdirSync(linkParent, { recursive: true });
  symlinkSync(target, join(linkParent, 'pkg'), process.platform === 'win32' ? 'junction' : 'dir');
}

const runCb = (args: string[], cwd: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'cb.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'pc', CB_ACTOR: '', HERDR_PANE_ID: '', ...env },
  });

test('reproduction on Windows: git worktree remove fails with Directory not empty on pnpm junction layout, and cb worktree remove cleans it completely', { skip: process.platform !== 'win32' && 'Windows NTFS junctions only' }, async () => {
  const { repo, addWorktree, list } = makeRepo();

  // First reproduce the raw git failure on Windows
  const rawWt = addWorktree('wt-raw');
  addPnpmJunctionLayout(rawWt);
  const raw = spawnSync('git', ['worktree', 'remove', '--force', rawWt], { cwd: repo, encoding: 'utf8' });
  assert.notEqual(raw.status, 0, 'raw git worktree remove fails on dangling NTFS junction');
  assert.match(raw.stderr, /Directory not empty/);
  assert.equal(existsSync(rawWt), true, 'raw git left files behind');
  assert.doesNotMatch(list(), /wt-raw/, 'raw git still unregistered the worktree');

  // Now verify cb worktree remove unlinks junctions first so git worktree remove itself succeeds cleanly (fallback: false)
  for (const force of [false, true]) {
    const wt = addWorktree(`wt-fix-${force ? 'force' : 'clean'}`);
    addPnpmJunctionLayout(wt);
    const res = await removeWorktree(wt, { cwd: repo, force, readSessions: noSessions });
    assert.equal(res.unlinked, 1);
    assert.equal(res.fallback, false);
    assert.equal(existsSync(wt), false, 'worktree folder removed completely');
    assert.doesNotMatch(list(), new RegExp(`wt-fix-${force ? 'force' : 'clean'}`), 'worktree unregistered');
  }
});

test('cb worktree remove preserves the target of a live junction/symlink pointing outside the worktree (no pnpm layout, and reached before .pnpm)', async () => {
  const { root, repo, addWorktree, list } = makeRepo();

  // Case 1: top-level node_modules is itself a junction to another checkout's node_modules (no pnpm layout), with and without --force
  for (const force of [false, true]) {
    const outside = join(root, `outside-nm-${force ? 'force' : 'clean'}`);
    mkdirSync(outside);
    writeFileSync(join(outside, 'canary.txt'), 'do not delete\n');
    const wt = addWorktree(`wt-top-junc-${force ? 'force' : 'clean'}`);
    symlinkSync(outside, join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    await removeWorktree(wt, { cwd: repo, force, readSessions: noSessions });
    assert.equal(existsSync(wt), false, 'worktree removed');
    assert.doesNotMatch(list(), new RegExp(`wt-top-junc-${force ? 'force' : 'clean'}`));
    assert.equal(existsSync(join(outside, 'canary.txt')), true, `outside canary must survive (force=${force})`);
  }

  // Case 2: nested outside junction named '-ext' (alphabetically before '.pnpm') beside a pnpm layout
  const outside2 = join(root, 'outside-before-pnpm');
  mkdirSync(outside2);
  writeFileSync(join(outside2, 'canary.txt'), 'do not delete\n');
  const wt2 = addWorktree('wt-before-pnpm');
  mkdirSync(join(wt2, 'node_modules'), { recursive: true });
  symlinkSync(outside2, join(wt2, 'node_modules', '-ext'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform === 'win32') addPnpmJunctionLayout(wt2);

  await removeWorktree(wt2, { cwd: repo, force: true, readSessions: noSessions });
  assert.equal(existsSync(wt2), false);
  assert.doesNotMatch(list(), /wt-before-pnpm/);
  assert.equal(existsSync(join(outside2, 'canary.txt')), true, 'outside canary behind -ext must survive');
});

test('on Windows, cb worktree remove catches volume-GUID junctions (\\?\\Volume{GUID}\\) at root and deep in node_modules without touching targets', { skip: process.platform !== 'win32' && 'Windows volume-GUID junctions only' }, async () => {
  const { root, repo, addWorktree, list } = makeRepo();
  const drive = root.slice(0, 2); // e.g. "C:"
  const mv = spawnSync('mountvol', [drive, '/L'], { encoding: 'utf8', windowsHide: true });
  assert.equal(mv.status, 0, `mountvol ${drive} /L: ${mv.stderr}`);
  const volPrefix = mv.stdout.trim();
  assert.match(volPrefix, /^\\\\\?\\Volume\{[0-9a-f-]+\}\\$/i, `unexpected mountvol output: ${volPrefix}`);
  const asVolPath = (p: string) => volPrefix + p.slice(3);

  for (const force of [false, true]) {
    const outRoot = join(root, `outside-vol-root-${force ? 'f' : 'c'}`);
    const outDeep = join(root, `outside-vol-deep-${force ? 'f' : 'c'}`);
    mkdirSync(outRoot); writeFileSync(join(outRoot, 'canary.txt'), 'root canary\n');
    mkdirSync(outDeep); writeFileSync(join(outDeep, 'canary.txt'), 'deep canary\n');

    const wt = addWorktree(`wt-vol-${force ? 'f' : 'c'}`);
    // Root-level volume-GUID junction (git-ignored name under node_modules and untracked at root when force=true)
    if (force) symlinkSync(asVolPath(outRoot), join(wt, '-vol'), 'junction');
    else { mkdirSync(join(wt, 'node_modules'), { recursive: true }); symlinkSync(asVolPath(outRoot), join(wt, 'node_modules', '-vol'), 'junction'); }
    // Deep volume-GUID junction inside node_modules/pkg/lib + a dangling volume-GUID junction
    mkdirSync(join(wt, 'node_modules', 'pkg'), { recursive: true });
    symlinkSync(asVolPath(outDeep), join(wt, 'node_modules', 'pkg', 'lib'), 'junction');
    symlinkSync(asVolPath(join(root, 'no-such-vol-target')), join(wt, 'node_modules', '-vol-dangling'), 'junction');

    const res = await removeWorktree(wt, { cwd: repo, force, readSessions: noSessions });
    assert.equal(existsSync(wt), false, `worktree removed (force=${force})`);
    assert.doesNotMatch(list(), new RegExp(`wt-vol-${force ? 'f' : 'c'}`));
    assert.equal(res.fallback, false, `git itself succeeds once all volume junctions are unlinked (force=${force})`);
    assert.ok(res.unlinked >= 3, `expected >= 3 unlinked volume junctions, got ${res.unlinked}`);
    assert.equal(existsSync(join(outRoot, 'canary.txt')), true, `root volume junction canary must survive (force=${force})`);
    assert.equal(existsSync(join(outDeep, 'canary.txt')), true, `deep volume junction canary must survive (force=${force})`);
  }

  // Top-level volume-GUID junction pointing to a registered worktree is also refused
  const wtTop = addWorktree('wt-vol-top-target');
  const volAlias = join(root, 'wt-vol-alias');
  symlinkSync(asVolPath(wtTop), volAlias, 'junction');
  await assert.rejects(() => removeWorktree(volAlias, { cwd: repo, force: true, readSessions: noSessions }), /symbolic link or junction.*git worktree list/i);
  assert.equal(existsSync(wtTop), true);
  assert.match(list(), /wt-vol-top-target/);
  await removeWorktree(wtTop, { cwd: repo, force: true, readSessions: noSessions });
});

test('on Windows in a case-sensitive parent folder, a volume-GUID junction differing only by case is unlinked and its canary survives', { skip: process.platform !== 'win32' && 'Windows case-sensitive NTFS only' }, async (t) => {
  const { root, repo, git, list } = makeRepo();
  const csParent = join(root, 'cs-parent');
  mkdirSync(csParent);
  const enable = spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', csParent, 'enable'], { encoding: 'utf8', windowsHide: true });
  if (enable.status !== 0) {
    t.skip(`cannot enable case-sensitive folder on this drive: ${(enable.stderr || enable.stdout).trim()}`);
    return;
  }
  const drive = csParent.slice(0, 2);
  const mv = spawnSync('mountvol', [drive, '/L'], { encoding: 'utf8', windowsHide: true });
  assert.equal(mv.status, 0, `mountvol ${drive} /L: ${mv.stderr}`);
  const volPrefix = mv.stdout.trim();
  const asVolPath = (p: string) => volPrefix + p.slice(3);

  const wt = join(csParent, 'wt');
  const sibling = join(csParent, 'WT');
  git('worktree', 'add', '--detach', wt, 'HEAD');
  mkdirSync(join(sibling, 'x'), { recursive: true });
  writeFileSync(join(sibling, 'x', 'canary.txt'), 'case-sensitive canary\n');

  symlinkSync(asVolPath(join(sibling, 'x')), join(wt, 'x'), 'junction');
  const res = await removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions });
  assert.equal(res.unlinked, 1, 'case-only volume junction must be unlinked');
  assert.equal(res.fallback, false);
  assert.equal(existsSync(wt), false);
  assert.doesNotMatch(list(), /cs-parent\/wt/);
  assert.equal(existsSync(join(sibling, 'x', 'canary.txt')), true, 'outside canary in WT\\x must survive');
});

test('on Windows, an 8.3 short-name worktree path is not misreported as a symbolic link or junction', { skip: process.platform !== 'win32' && 'Windows 8.3 short names only' }, async (t) => {
  const { root, repo, addWorktree, list } = makeRepo();
  const wt = addWorktree('worktree-long-name-5007');
  const dirOut = spawnSync('cmd.exe', ['/d', '/c', 'dir', '/x', root], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
  const m = /\b([A-Z0-9_~-]{1,8}~\d+)\s+worktree-long-name-5007\b/i.exec(dirOut);
  if (!m) {
    t.skip('8.3 short names are disabled on this volume');
    return;
  }
  const shortPath = join(root, m[1]!);
  await assert.rejects(
    () => removeWorktree(shortPath, { cwd: repo, force: true, readSessions: noSessions }),
    /full worktree path.*git worktree list/i,
  );
  assert.equal(existsSync(wt), true);
  assert.match(list(), /worktree-long-name-5007/);
  await removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions });
});

test('a failed link walk stops before git worktree remove, says git was not run, and names what to do next', async () => {
  const { repo, addWorktree, list } = makeRepo();
  const wt = addWorktree('wt-walk-fail');
  await assert.rejects(
    () => removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions, unlinkLinks: () => { throw new Error('EACCES: permission denied, scandir'); } }),
    /EACCES: permission denied.*git worktree remove was not run.*Fix permissions or remove the link by hand/i,
  );
  assert.equal(existsSync(join(wt, 'a.txt')), true, 'worktree files untouched');
  assert.match(list(), /wt-walk-fail/, 'worktree still registered');
  await removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions });
});

test('cb worktree remove refuses main checkout, unregistered folders, symlinks, cwd inside target, locked and dirty worktrees by name', async () => {
  const { root, repo, git, addWorktree, list } = makeRepo();

  // Main checkout
  await assert.rejects(() => removeWorktree(repo, { cwd: repo, force: true, readSessions: noSessions }), /main checkout.*refusing/i);
  assert.equal(existsSync(join(repo, 'a.txt')), true);

  // Unregistered folder (refusal names next step)
  const stranger = join(root, 'not-a-worktree');
  mkdirSync(stranger);
  writeFileSync(join(stranger, 'secret.txt'), 'keep\n');
  await assert.rejects(() => removeWorktree(stranger, { cwd: repo, force: true, readSessions: noSessions }), /not a registered linked worktree.*git worktree list/i);
  assert.equal(existsSync(join(stranger, 'secret.txt')), true);

  // Symlink / junction pointing to a registered worktree (live and dangling; refusal names next step)
  const wt = addWorktree('wt-real');
  const alias = join(root, 'wt-alias');
  symlinkSync(wt, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => removeWorktree(alias, { cwd: repo, force: true, readSessions: noSessions }), /symbolic link or junction.*git worktree list/i);
  assert.equal(existsSync(wt), true);
  assert.match(list(), /wt-real/);

  const dangling = join(root, 'wt-dangling');
  symlinkSync(join(root, 'does-not-exist'), dangling, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => removeWorktree(dangling, { cwd: repo, force: true, readSessions: noSessions }), /symbolic link or junction.*git worktree list/i);

  // Current working directory inside target worktree
  await assert.rejects(() => removeWorktree(wt, { cwd: wt, force: true, readSessions: noSessions }), /current directory is inside/i);
  assert.equal(existsSync(wt), true);

  // Locked worktree
  git('worktree', 'lock', '--reason', 'active review', wt);
  await assert.rejects(() => removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions }), /locked worktree.*active review/i);
  assert.equal(existsSync(wt), true);
  git('worktree', 'unlock', wt);

  // Dirty worktree without --force refused; with --force removed
  writeFileSync(join(wt, 'a.txt'), 'modified\n');
  await assert.rejects(() => removeWorktree(wt, { cwd: repo, force: false, readSessions: noSessions }), /modified or untracked files.*--force/i);
  assert.equal(existsSync(wt), true);
  assert.match(list(), /wt-real/);

  await removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions });
  assert.equal(existsSync(wt), false);
  assert.doesNotMatch(list(), /wt-real/);

  // Outside any git repository
  const nonRepo = mkdtempSync(join(tmpdir(), 'cb-wt-nogit-'));
  dirs.push(nonRepo);
  await assert.rejects(() => removeWorktree(stranger, { cwd: nonRepo, force: true, readSessions: noSessions }), /not inside a git repository/i);
});

test('on Windows, cb worktree remove refuses while another process holds the worktree, leaving it registered and intact, then succeeds once free', { skip: process.platform !== 'win32' && 'Windows handle lock only' }, async () => {
  const { repo, addWorktree, list } = makeRepo();
  const wt = addWorktree('wt-held');
  const sub = join(wt, 'deep');
  mkdirSync(sub);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: sub, stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 400));
    await assert.rejects(() => removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions }), /process still holds/i);
    assert.equal(existsSync(join(wt, 'a.txt')), true, 'files stay untouched');
    assert.match(list(), /wt-held/, 'worktree stays registered');
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
  await removeWorktree(wt, { cwd: repo, force: true, readSessions: noSessions });
  assert.equal(existsSync(wt), false);
  assert.doesNotMatch(list(), /wt-held/);
});

test('cb worktree remove stops a worktree test Postgres cluster before removing, and refuses if stopping fails', { timeout: 120_000, skip: process.platform !== 'win32' && 'Windows worktree cluster only' }, async () => {
  const { repo, addWorktree, list } = makeRepo();

  // Failure to stop cluster refuses removal and leaves worktree intact
  const wtFail = addWorktree('wt-pg-fail');
  mkdirSync(join(wtFail, '.pgdata'), { recursive: true });
  writeFileSync(join(wtFail, '.pgdata', 'PG_VERSION'), '16\n');
  await assert.rejects(
    () => removeWorktree(wtFail, { cwd: repo, force: true, readSessions: noSessions, stopCluster: () => ({ ok: false, message: 'pg_ctl stop timed out' }) }),
    /could not stop the test Postgres cluster.*pg_ctl stop timed out/i,
  );
  assert.equal(existsSync(wtFail), true);
  assert.match(list(), /wt-pg-fail/);
  await removeWorktree(wtFail, { cwd: repo, force: true, readSessions: noSessions });

  // Real running worktree Postgres cluster is stopped cleanly and worktree is removed
  const wtPg = addWorktree('wt-pg-live');
  const pgDir = join(wtPg, '.pgdata');
  const port = testPgPort(wtPg, 'win32');
  try {
    ensurePg(pgDir, port, false);
    assert.equal(spawnSync(pgCtl, ['-D', pgDir, 'status'], { stdio: 'ignore' }).status, 0, 'cluster running before remove');
    addPnpmJunctionLayout(wtPg);
    const res = await removeWorktree(wtPg, { cwd: repo, force: true, readSessions: noSessions });
    assert.equal(existsSync(wtPg), false, 'worktree with cluster and pnpm junctions removed');
    assert.doesNotMatch(list(), /wt-pg-live/);
    assert.ok(res.cluster, 'cluster stop reported');
    assert.notEqual(spawnSync(pgCtl, ['-D', pgDir, 'status'], { stdio: 'ignore' }).status, 0, 'cluster stopped');
  } finally {
    if (existsSync(pgDir)) spawnSync(pgCtl, ['-D', pgDir, 'stop', '-m', 'immediate', '-w'], { stdio: 'ignore' });
  }
});

test('CLI cb worktree remove works with --json against the board, fails closed when board is unreachable, and is allowed by the board guard (kit/guard/core.mjs) for every seat role', async () => {
  const sql = await freshDb(); clients.push(sql);
  const { repo, addWorktree, list } = makeRepo();
  const wt = addWorktree('wt-cli');
  if (process.platform === 'win32') addPnpmJunctionLayout(wt);

  const closed = runCb(['worktree', 'remove', wt, '--json'], repo, { CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/closed' });
  assert.notEqual(closed.status, 0);
  assert.match(closed.stderr, /could not read live sessions.*refusing to remove/i);
  assert.equal(existsSync(wt), true, 'worktree untouched when board cannot be read');

  const r = runCb(['worktree', 'remove', wt, '--json'], repo);
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(existsSync(wt), false);
  assert.doesNotMatch(list(), /wt-cli/);
  assert.equal(parsed.removed.replace(/\\/g, '/').toLowerCase(), wt.replace(/\\/g, '/').toLowerCase());

  const bad = runCb(['worktree', 'remove', repo], repo);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /main checkout/i);

  for (const role of ['reviewer', 'qa', 'investigator', 'builder', 'lead']) {
    for (const cmd of ['cb worktree remove C:/w/review-264-r1-ad657c5', 'cb worktree remove --force C:/w/review-264-r1-ad657c5']) {
      const verdict = evaluate({ tool: 'shell', command: cmd, role, agent: 'codex' });
      assert.equal(verdict.allow, true, `${role} should be allowed: ${cmd} (got ${verdict.reason})`);
    }
  }
});
