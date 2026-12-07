// #6866: checkpoint refs for seat worktrees. No database: temp git repos in the OS temp folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { symlinkSync } from 'node:fs';
import { KEEP, list, restore, take, diffText, underLink } from '../cli/ckpt.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV, windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root: string, rel: string, text: string) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); };
const read = (root: string, rel: string) => readFileSync(join(root, rel), 'utf8');

/** A repo with one commit: a.txt, sub/b.txt, .gitignore (ignored/ and *.log). */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cb-ckpt-')));
  dirs.push(root);
  git(root, 'init', '-q', '-b', 'feat/x');
  git(root, 'config', 'core.autocrlf', 'false'); // byte-exact files whatever the machine's setting
  put(root, 'a.txt', 'a1\n');
  put(root, 'sub/b.txt', 'b1\n');
  put(root, '.gitignore', 'ignored/\n*.log\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'one');
  return root;
}
const SEAT = 'abc123def456';
const treeFiles = (root: string, ref: string) => git(root, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean).sort();

test('take leaves branch, HEAD, index and files alone and writes a ref under refs/cb/ckpt/<seat>/', () => {
  const root = repo();
  put(root, 'a.txt', 'a2\n'); // a change
  put(root, 'new.txt', 'n\n'); // untracked
  git(root, 'add', 'a.txt'); // a staged change too
  const head = git(root, 'rev-parse', 'HEAD'), branch = git(root, 'symbolic-ref', 'HEAD'), status = git(root, 'status', '--porcelain');
  const t = take(root, SEAT);
  assert.equal(t.skipped, false);
  assert.match(t.ref!, /^refs\/cb\/ckpt\/abc123def456\/\d{6}$/);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'symbolic-ref', 'HEAD'), branch);
  assert.equal(git(root, 'status', '--porcelain'), status, 'the real index and the files are as they were');
  assert.equal(git(root, 'log', '--oneline', '-1'), git(root, 'log', '--oneline', '-1', head), 'no commit on the branch');
  assert.deepEqual(treeFiles(root, t.ref!), ['.gitignore', 'a.txt', 'new.txt', 'sub/b.txt']);
  assert.equal(git(root, 'show', `${t.ref}:a.txt`), 'a2');
  assert.equal(git(root, 'log', '-1', '--format=%an <%ae>|%cn', t.ref!), 'cb-ckpt <cb-ckpt@localhost>|cb-ckpt');
  assert.equal(git(root, 'rev-parse', `${t.ref}^`), head, 'its parent is HEAD');
});

test('ignored files, secret names and nested checkouts never reach the tree', () => {
  const root = repo();
  put(root, 'ignored/big.bin', 'x');
  put(root, 'run.log', 'x');
  for (const s of ['.env', '.env.local', 'deep/.env', 'server.pem', 'tls.key', 'id_rsa', 'id_ed25519.pub', '.pgpass', '.netrc',
    'credentials.json', 'conf/secrets.yaml', 'api_token.txt', 'cert.p12', 'store.PFX', 'app.jks', '.npmrc', 'DB_PASSWORD.txt', 'my-apikey']) put(root, s, 'secret');
  const nested = join(root, 'other');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  put(nested, 'x.txt', 'x');
  git(nested, 'add', '-A');
  git(nested, 'commit', '-q', '-m', 'n');
  const t = take(root, SEAT);
  assert.deepEqual(treeFiles(root, t.ref!), ['.gitignore', 'a.txt', 'sub/b.txt']);
  assert.equal(git(root, 'ls-tree', t.ref!, 'other'), '', 'no gitlink for the nested checkout');
});

test('an unchanged worktree takes no new checkpoint; a change takes the next number', () => {
  const root = repo();
  const a = take(root, SEAT);
  assert.equal(take(root, SEAT).skipped, true);
  put(root, 'a.txt', 'a3\n');
  const b = take(root, SEAT);
  assert.equal(b.n, a.n! + 1);
  assert.deepEqual(list(root, SEAT).map((e) => e.n), [b.n, a.n]);
});

test(`retention keeps the last ${KEEP} numbered checkpoints of a seat (3 here, for speed)`, () => {
  const root = repo();
  for (let i = 0; i < 6; i++) { put(root, 'a.txt', `v${i}\n`); take(root, SEAT, 3); }
  const ns = list(root, SEAT).map((e) => e.n);
  assert.deepEqual(ns, [6, 5, 4], 'the oldest three are gone');
});

test('list shows this worktree only unless all; another seat is apart', () => {
  const root = repo();
  take(root, SEAT);
  put(root, 'a.txt', 'z\n');
  take(root, 'ffffffffffff');
  const wt = join(root, '..', `${root.split(/[\\/]/).pop()}-wt`);
  dirs.push(wt);
  git(root, 'worktree', 'add', '-q', wt, '-b', 'other');
  put(wt, 'w.txt', 'w');
  take(wt, SEAT);
  assert.equal(list(root, SEAT).length, 1);
  assert.equal(list(wt, SEAT).length, 1);
  assert.equal(list(root, null).length, 3, 'every seat and worktree with --all');
});

const owner = { machine: 'pc', pane: 'p1', role: 'builder', readSessions: async () => [{ actor: 'me', pane: 'p1', cwd: null, live: true, role: 'builder' }] };

test('restore brings back an edited, a deleted and an added file; ignored files stay; a pre-restore ref is written', async () => {
  const root = repo();
  put(root, 'gone.txt', 'keep me\n');
  put(root, 'ignored/cache', 'c1');
  const t = take(root, SEAT);
  put(root, 'a.txt', 'broken\n');
  rmSync(join(root, 'gone.txt'));
  rmSync(join(root, 'sub/b.txt'));
  put(root, 'junk.txt', 'junk');
  put(root, 'ignored/cache', 'c2');
  const dry = await restore(root, SEAT, t.n!, { ...owner, yes: false });
  assert.equal(dry.applied, false);
  assert.match(dry.out, /a\.txt/);
  assert.equal(read(root, 'a.txt'), 'broken\n', 'without --yes nothing changes');
  const r = await restore(root, SEAT, t.n!, { ...owner, yes: true });
  assert.equal(r.applied, true);
  assert.equal(read(root, 'a.txt'), 'a1\n');
  assert.equal(read(root, 'gone.txt'), 'keep me\n');
  assert.equal(read(root, 'sub/b.txt'), 'b1\n');
  assert.equal(existsSync(join(root, 'junk.txt')), false);
  assert.equal(read(root, 'ignored/cache'), 'c2', 'ignored files are never touched');
  assert.match(r.pre, /^refs\/cb\/ckpt\/abc123def456\/pre-/);
  assert.equal(git(root, 'show', `${r.pre}:a.txt`), 'broken');
  assert.equal(git(root, 'show', `${r.pre}:junk.txt`), 'junk');
});

test('a verify mismatch puts the pre-restore state back and fails naming both refs', async () => {
  const root = repo();
  const t = take(root, SEAT);
  put(root, 'a.txt', 'mine\n');
  await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, afterApply: () => put(root, 'a.txt', 'tampered\n') }),
    /refs\/cb\/ckpt\/abc123def456\/000001 did not verify.*refs\/cb\/ckpt\/abc123def456\/pre-/s);
  assert.equal(read(root, 'a.txt'), 'mine\n');
});

test('restore is refused when another live seat works in, under or above the worktree; fine for a dead seat or yourself', async () => {
  const root = repo();
  const t = take(root, SEAT);
  const other = (cwd: string, live = true) => ({ ...owner, yes: true, readSessions: async () => [{ actor: 'me', pane: 'p1', cwd: root, live: true, role: 'builder' }, { actor: 'B9@pc', pane: 'p9', cwd, live, role: 'builder' }] });
  for (const cwd of [root, join(root, 'sub'), join(root, '..')])
    await assert.rejects(restore(root, SEAT, t.n!, other(cwd)), /live seat B9@pc.*refusing/s, cwd);
  assert.equal((await restore(root, SEAT, t.n!, other(root, false))).applied, true, 'a dead seat does not count');
  assert.equal((await restore(root, SEAT, t.n!, other(join(tmpdir(), 'elsewhere')))).applied, true);
  await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, readSessions: async () => { throw new Error('board down'); } }), /could not read live sessions.*board down/s);
});

test('restore is refused for reviewer, qa and investigator', async () => {
  const root = repo();
  const t = take(root, SEAT);
  for (const role of ['reviewer', 'qa', 'investigator'])
    await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, role }), new RegExp(`a ${role} seat does not restore`));
  // the role from the board when CB_ROLE is not set
  await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, role: undefined,
    readSessions: async () => [{ actor: 'R1', pane: 'p1', cwd: null, live: true, role: 'reviewer' }] }), /a reviewer seat does not restore/);
});

test('diff shows what changed since a checkpoint, untracked files too', () => {
  const root = repo();
  const t = take(root, SEAT);
  put(root, 'a.txt', 'a9\n');
  put(root, 'fresh.txt', 'f\n');
  const d = diffText(root, SEAT, t.n!);
  assert.match(d, /a\.txt/);
  assert.match(d, /fresh\.txt/);
  assert.match(d, /\+a9/);
});

test('the Stop hook starts the take detached with stdio ignored, at most once per gap, and only in a pane', async () => {
  const { run, GAP_MS } = await import('../hooks/ckpt-stop.mjs');
  const state = mkdtempSync(join(tmpdir(), 'cb-ckpt-state-'));
  dirs.push(state);
  const calls: any[] = [];
  const spawn = (cmd: string, args: string[], opts: any) => { calls.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
  const env = { HERDR_PANE_ID: `wT:p${process.pid}` };
  assert.equal(run({ cwd: '/r' }, { env: {}, spawn, stateDir: state }), 'no pane');
  assert.equal(run({ cwd: '/r' }, { env: { ...env, CB_CKPT_OFF: '1' }, spawn, stateDir: state }), 'off');
  assert.equal(run({}, { env, spawn, stateDir: state }), 'no cwd');
  assert.equal(run({ cwd: '/r' }, { env, spawn, stateDir: state, now: 1_000_000 }), 'started');
  assert.equal(run({ cwd: '/r' }, { env, spawn, stateDir: state, now: 1_000_000 + GAP_MS - 1 }), 'too soon');
  assert.equal(run({ cwd: '/r' }, { env, spawn, stateDir: state, now: 1_000_000 + GAP_MS }), 'started');
  assert.equal(calls.length, 2);
  assert.match(calls[0].args[0], /cli[/\\]ckpt\.ts$/);
  assert.deepEqual(calls[0].args.slice(1), ['take', '/r', env.HERDR_PANE_ID]);
  assert.deepEqual([calls[0].opts.detached, calls[0].opts.stdio, calls[0].opts.windowsHide, calls[0].opts.cwd], [true, 'ignore', true, tmpdir()], 'the child never holds the worktree open');
});

test('the hook for real: its child takes a checkpoint of the worktree', async () => {
  const root = repo();
  put(root, 'a.txt', 'hooked\n');
  const state = mkdtempSync(join(tmpdir(), 'cb-ckpt-state-'));
  dirs.push(state);
  const hook = join(import.meta.dirname, '..', 'hooks', 'ckpt-stop.mjs');
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ cwd: root }), encoding: 'utf8', windowsHide: true,
    env: { ...ENV, HERDR_PANE_ID: `wT:p${process.pid}`, CB_MACHINE: 'testbox', TEMP: state, TMP: state, TMPDIR: state } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'a hook prints nothing');
  let refs = '';
  for (let i = 0; i < 100 && !refs; i++) { await new Promise((res) => setTimeout(res, 200)); refs = git(root, 'for-each-ref', 'refs/cb/ckpt/'); }
  assert.match(refs, /refs\/cb\/ckpt\/[0-9a-f]{12}\/000001/);
});

test('cb ckpt through the CLI: take, list, diff and an unknown word, with no board (restore reads it)', () => {
  const root = repo();
  put(root, 'a.txt', 'cli\n');
  const cb = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '..', 'cli', 'cb.ts'), 'ckpt', ...args],
    { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...ENV, HERDR_PANE_ID: `wT:p${process.pid}`, CB_MACHINE: 'testbox', CB_AGENT: '', CB_ROLE: '', CB_ACTOR: '', CLAUDE_CODE_MESSAGING_SOCKET: '' } });
  const t = cb('take');
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^checkpoint 1 \(refs\/cb\/ckpt\/[0-9a-f]{12}\/000001\)/);
  assert.match(cb('take').stdout, /nothing changed/);
  assert.match(cb('list').stdout, /^1 {2}\d+m ago {2}head [0-9a-f]{8}/);
  put(root, 'a.txt', 'later\n');
  assert.match(cb('diff', '1').stdout, /\+later/);
  const bad = cb('bogus');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown ckpt command "bogus": list, diff, take, restore/);
  assert.match(cb('diff', 'x').stderr, /a checkpoint number from cb ckpt list/);
});

test('review: an untracked secret never reaches the object store, not even as a loose blob', () => {
  const root = repo();
  put(root, '.env', 'TOKEN=not-a-real-one-6866\n');
  put(root, 'deep/server.pem', 'pem-6866\n');
  put(root, 'credentials.json', '{"k": "not-a-real-one-6866"}\n');
  take(root, SEAT);
  for (const f of ['.env', 'deep/server.pem', 'credentials.json']) {
    const hash = git(root, 'hash-object', f); // no -w: computes only
    const r = spawnSync('git', ['cat-file', '-e', hash], { cwd: root, env: ENV, windowsHide: true });
    assert.notEqual(r.status, 0, `${f} is in the object store`);
  }
});

test('review: restore refuses to overwrite a file the current snapshot cannot see (now ignored), before any change', async () => {
  const root = repo();
  put(root, 'notes.txt', 'v1\n');
  const t = take(root, SEAT);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'notes.txt\n');
  put(root, 'notes.txt', 'my new notes\n');
  put(root, 'a.txt', 'edited\n');
  await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true }), /notes\.txt.*not in a checkpoint/s);
  assert.equal(read(root, 'notes.txt'), 'my new notes\n');
  assert.equal(read(root, 'a.txt'), 'edited\n', 'nothing changed');
  assert.equal(git(root, 'for-each-ref', 'refs/cb/ckpt/abc123def456/pre-*'), '', 'no pre-restore ref either');
});

test('R1: restore follows the seat capabilities (CB_CAPS), so a library role without write cannot restore', async () => {
  const root = repo();
  const t = take(root, SEAT);
  for (const caps of ['review', 'qa,research', 'none'])
    await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, role: 'auditor', caps }), /a auditor seat does not restore/, caps);
  await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, role: undefined, caps: 'review' }), /seat does not restore/);
  // a library role with write may; so may a built-in that writes, with no CB_CAPS (an older pane)
  assert.equal((await restore(root, SEAT, t.n!, { ...owner, yes: true, role: 'auditor', caps: 'build,write' })).applied, true);
  assert.match((await restore(root, SEAT, t.n!, { ...owner, yes: false, role: 'builder' })).out, /already match/);
  await assert.rejects(restore(root, SEAT, t.n!, { ...owner, yes: true, role: 'qa' }), /a qa seat does not restore/, 'built-in read-only, no CB_CAPS');
});

test('R1: a path under a linked folder is never deleted by a restore (the link could lead outside the worktree)', () => {
  const root = repo();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cb-ckpt-out-')));
  dirs.push(outside);
  symlinkSync(outside, join(root, 'linked'), 'junction');
  assert.equal(underLink(root, 'linked/x.txt'), true);
  assert.equal(underLink(root, 'sub/b.txt'), false);
  assert.equal(underLink(root, 'a.txt'), false);
});

test('R1: a file left out only by its name (token-service.ts) is counted, so take can say so', () => {
  const root = repo();
  put(root, 'src/token-service.ts', 'export {}\n');
  put(root, 'src/Password-Reset.ts', 'export {}\n');
  const t = take(root, SEAT);
  assert.equal(t.left, 2);
  assert.deepEqual(treeFiles(root, t.ref!), ['.gitignore', 'a.txt', 'sub/b.txt']);
});
