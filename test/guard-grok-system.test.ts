// #6639, Ahmed's Q4041: a Grok seat's guard is a root-owned hook in /etc/grok/managed_config.toml (an enforced layer: no
// /hooks toggle, no disabled-hooks entry and no allow_managed_hooks_only skips it), running a root-owned copy of the guard
// and of node beside it, so nothing the seat's user can write sits between Grok and the shim. The installer needs root:
// otherwise it prints the one sudo line and writes nothing. --check proves ownership, modes, bytes and the probes. Tests
// use a temp folder for /etc/grok and a stand-in for file ownership (tests do not run as root, and Windows has no uid).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUARD_FILES, checkGrokSystem, grokSudoCommand, grokRequirementsToml, grokSystemPaths, grokSystemToml, installGrokSystem } from '../kit/guard/install.mjs';

const SRC = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const fwd = (p: string) => p.replace(/\\/g, '/');
const rootOwned = () => ({ uid: 0, mode: 0o755 });

function etcDir(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'cb-grok-etc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'etc', 'grok');
}

test('not root: the installer writes nothing and gives the one sudo line to run', (t) => {
  const etc = etcDir(t);
  const r = installGrokSystem(SRC, { etc, isRoot: false, platform: 'linux' });
  assert.equal(r.ok, false);
  assert.equal(r.needsRoot, true);
  assert.equal(r.command, grokSudoCommand(process.execPath, join(SRC, 'install.mjs')));
  assert.match(r.command, /^sudo ".+" ".+install\.mjs" --agents cursor$/);
  assert.equal(existsSync(etc), false);
});

test('as root: a root-owned guard copy, a node copy and managed_config.toml that runs them, fail-closed; --check passes', (t) => {
  const etc = etcDir(t);
  const r = installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' });
  assert.ok(r.ok, r.problems.join('\n'));
  // #6899 R2: the pin is machine-wide, so the installer says what it costs: the owner's own Grok hooks stop too
  assert.match(r.note, /user and project hooks of every Grok on this machine stop/);
  const p = grokSystemPaths(etc);
  for (const f of [p.node, p.shim, join(p.dir, 'core.mjs'), p.config]) assert.ok(existsSync(f), f);
  const toml = readFileSync(p.config, 'utf8');
  assert.equal(toml, grokSystemToml(etc));
  assert.match(toml, /^# Agents Board guard/);
  assert.match(toml, /\[\[hooks\.PreToolUse\]\]\nmatcher = "\.\*"\n/);
  assert.ok(toml.includes(`command = ${JSON.stringify(fwd(p.node))}, args = [${JSON.stringify(fwd(p.shim))}], timeout = 30, failClosed = true`), toml);
  const c = checkGrokSystem(SRC, { etc, owner: rootOwned, platform: 'linux' });
  assert.ok(c.ok, c.problems.join('\n'));
  assert.ok(c.probes >= 7, String(c.probes));
  // a second run changes nothing
  assert.deepEqual(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).changed, []);
});

test('a managed_config.toml the installer did not write is left alone and refused', (t) => {
  const etc = etcDir(t);
  mkdirSync(etc, { recursive: true });
  writeFileSync(join(etc, 'managed_config.toml'), 'model = "x"\n');
  const r = installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /managed_config\.toml.*not written by this installer/);
  assert.equal(readFileSync(join(etc, 'managed_config.toml'), 'utf8'), 'model = "x"\n');
});

test('--check refuses what a seat\'s user could change, a drifted copy, an edited hook and a missing install', (t) => {
  const etc = etcDir(t);
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).ok);
  const p = grokSystemPaths(etc);
  const check = (owner: (f: string) => { uid: number; mode: number }) => checkGrokSystem(SRC, { etc, owner, probes: false, platform: 'linux' });
  const only = (path: string, v: { uid: number; mode: number }) => (f: string) => (fwd(f) === fwd(path) ? v : rootOwned());
  assert.match(check(only(p.config, { uid: 1000, mode: 0o644 })).problems.join('\n'), /managed_config\.toml.*not owned by root/);
  assert.match(check(only(p.shim, { uid: 0, mode: 0o666 })).problems.join('\n'), /shim-cursor\.mjs.*writable/);
  assert.match(check(only(p.node, { uid: 1000, mode: 0o755 })).problems.join('\n'), /node.*not owned by root/);
  assert.match(check(only(p.dir, { uid: 0, mode: 0o777 })).problems.join('\n'), /cb-guard.*writable/);
  // (the folder as --check reads it: its real path. On macOS the temp folder is a link, /var -> /private/var: #7277)
  assert.match(check(only(realpathSync(etc), { uid: 1000, mode: 0o755 })).problems.join('\n'), /not owned by root/, 'a folder above the hook counts');
  assert.match(check(only(dirname(realpathSync(etc)), { uid: 1000, mode: 0o755 })).problems.join('\n'), /not owned by root/, 'and so does the one above that');
  assert.ok(check(rootOwned).ok);

  writeFileSync(p.shim, readFileSync(p.shim, 'utf8') + '\n// changed\n');
  assert.match(check(rootOwned).problems.join('\n'), /shim-cursor\.mjs.*differs from this checkout/);
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).ok);

  writeFileSync(p.config, readFileSync(p.config, 'utf8').replace(', failClosed = true', ''));
  assert.match(check(rootOwned).problems.join('\n'), /managed_config\.toml.*not what this checkout writes/);
  rmSync(etc, { recursive: true, force: true });
  const gone = check(rootOwned);
  assert.equal(gone.ok, false);
  assert.match(gone.problems.join('\n'), /sudo ".+" ".+install\.mjs" --agents cursor/);
});

// #7277: the Mac runner's temp folder is a link (/var/folders is /private/var/folders), and --check reads the folders above the hook by their real
// path, as it must (a link in the way is the folder it points at). A link of our own makes that case here, on any platform that can link.
test('--check judges the folders above the hook by their real path: an etc reached through a link', { skip: process.platform === 'win32' }, (t) => {
  const real = etcDir(t); // (not made yet: the install makes it)
  const linkRoot = mkdtempSync(join(tmpdir(), 'cb-grok-link-'));
  t.after(() => rmSync(linkRoot, { recursive: true, force: true }));
  mkdirSync(dirname(dirname(real)), { recursive: true });
  symlinkSync(dirname(dirname(real)), join(linkRoot, 'l'), 'dir');
  const etc = join(linkRoot, 'l', 'etc', 'grok'); // the folder, named through the link: installed and checked by that name (managed_config.toml holds its paths)
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).ok);
  const check = (owner: (f: string) => { uid: number; mode: number }) => checkGrokSystem(SRC, { etc, owner, probes: false, platform: 'linux' });
  const only = (path: string, v: { uid: number; mode: number }) => (f: string) => (fwd(f) === fwd(path) ? v : rootOwned());
  assert.ok(check(rootOwned).ok, 'a link in the name is no problem by itself');
  assert.match(check(only(realpathSync(etc), { uid: 1000, mode: 0o755 })).problems.join('\n'), /not owned by root/, 'the folder the link leads to is the one judged');
  assert.match(check(only(dirname(realpathSync(etc)), { uid: 1000, mode: 0o755 })).problems.join('\n'), /not owned by root/);
  assert.ok(check(only(etc, { uid: 1000, mode: 0o755 })).ok, 'the name through the link is never read: only the real path is');
});

test('Windows has no root-owned Grok layer: --check fails there by name', () => {
  const c = checkGrokSystem(SRC, { etc: 'C:/nowhere', platform: 'win32', owner: rootOwned });
  assert.equal(c.ok, false);
  assert.match(c.problems.join('\n'), /Windows/);
  assert.match(installGrokSystem(SRC, { etc: 'C:/nowhere', platform: 'win32', isRoot: true }).problems.join('\n'), /Windows/);
});

// #6639 review: a nested Grok (or a hook a project or the user adds) could rewrite a call after the guard judged it. Grok's
// allow_managed_hooks_only (26-config-reference.md, accepted in managed_config.toml; it only ever tightens) leaves only the
// managed hooks running. Top level, before the first table; --check names it when it is gone
test('managed_config.toml sets allow_managed_hooks_only = true above its hook table, and --check refuses a file without it', (t) => {
  const etc = etcDir(t);
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).ok);
  const p = grokSystemPaths(etc);
  const toml = readFileSync(p.config, 'utf8');
  const at = toml.indexOf('\nallow_managed_hooks_only = true\n');
  assert.ok(at > 0 && at < toml.indexOf('[[hooks.PreToolUse]]'), toml);
  writeFileSync(p.config, toml.replace('allow_managed_hooks_only = true\n', ''));
  const c = checkGrokSystem(SRC, { etc, owner: rootOwned, platform: 'linux' });
  assert.equal(c.ok, false);
  assert.match(c.problems.join('\n'), /allow_managed_hooks_only/);
});

// #6899: Grok's features.writeback syncs a session's history to the vendor, and a seat's session carries board messages. The
// key is accepted only in /etc/grok/requirements.toml (not managed_config.toml), so the same sudo install writes that file too.
test('the installer also writes requirements.toml with features.writeback = false, left alone when foreign, byte-checked by --check', (t) => {
  const etc = etcDir(t);
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).ok);
  const p = grokSystemPaths(etc);
  assert.equal(p.requirements, join(etc, 'requirements.toml'));
  const toml = readFileSync(p.requirements, 'utf8');
  assert.equal(toml, grokRequirementsToml());
  assert.match(toml, /^# Agents Board guard for Grok seats/);
  assert.match(toml, /\n\[features\]\nwriteback = false\n$/);
  // both files carry allow_managed_hooks_only (Grok's docs disagree which one holds it; it only tightens), top level
  const at = toml.indexOf('\nallow_managed_hooks_only = true\n');
  assert.ok(at > 0 && at < toml.indexOf('[features]'), toml);
  assert.deepEqual(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' }).changed, [], 'a second run changes nothing');
  type Own = { uid: number; mode: number; link?: boolean };
  const check = (owner: (f: string) => Own = rootOwned) => checkGrokSystem(SRC, { etc, owner, probes: false, platform: 'linux' });
  assert.ok(check().ok, check().problems.join('\n'));
  // not root's, writable, a link, edited, missing: each is a problem naming the file
  const only = (path: string, v: Own) => (f: string) => (fwd(f) === fwd(path) ? v : rootOwned());
  assert.match(check(only(p.requirements, { uid: 1000, mode: 0o644 })).problems.join('\n'), /requirements\.toml.*not owned by root/);
  assert.match(check(only(p.requirements, { uid: 0, mode: 0o666 })).problems.join('\n'), /requirements\.toml.*writable/);
  assert.match(check(only(p.requirements, { uid: 0, mode: 0o777, link: true })).problems.join('\n'), /requirements\.toml.*is a link/);
  writeFileSync(p.requirements, toml.replace('writeback = false', 'writeback = true'));
  assert.match(check().problems.join('\n'), /requirements\.toml is not what this checkout writes \(allow_managed_hooks_only, features\.writeback = false\)/);
  rmSync(p.requirements);
  assert.match(check().problems.join('\n'), /requirements\.toml is missing: run sudo/);
  // a requirements.toml the installer did not write is left as it is
  writeFileSync(p.requirements, '[features]\nfoo = 1\n');
  const r = installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux' });
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /requirements\.toml.*not written by this installer/);
  assert.equal(readFileSync(p.requirements, 'utf8'), '[features]\nfoo = 1\n');
});

// #6965: copyFileSync (libuv) gives a copy its source's owner, so run as root from a checkout a user owns, the guard copies,
// the node copy and the shims came out owned by that user and --check refused them. Every path the root install leaves
// behind is handed to root (uid 0, gid 0) by the installer itself, whoever owned the source
test('as root: every file and folder the install leaves is chowned to root, whoever owned the source (#6965)', (t) => {
  const etc = etcDir(t);
  const calls: Array<[string, number, number]> = [];
  const chown = (f: string, uid: number, gid: number) => { calls.push([fwd(f), uid, gid]); };
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux', chown }).ok);
  const p = grokSystemPaths(etc);
  const want = [etc, p.dir, p.node, p.config, p.requirements, ...[...GUARD_FILES, 'shim-cursor.mjs'].map((f) => join(p.dir, f))].map(fwd);
  for (const f of want) assert.ok(calls.some(([c]) => c === f), `not chowned: ${f}`);
  assert.deepEqual(calls.filter(([, u, g]) => u !== 0 || g !== 0), [], 'only to root:root');
  // a second run, nothing changed, still hands everything to root (a file a user chowned back is repaired)
  calls.length = 0;
  assert.ok(installGrokSystem(SRC, { etc, isRoot: true, platform: 'linux', chown }).ok);
  for (const f of want) assert.ok(calls.some(([c]) => c === f), `not chowned on a repeat run: ${f}`);
  // not root: nothing is chowned, nothing written
  calls.length = 0;
  assert.equal(installGrokSystem(SRC, { etc: join(etc, 'x'), isRoot: false, platform: 'linux', chown }).needsRoot, true);
  assert.deepEqual(calls, []);
});
