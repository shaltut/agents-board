// #6639: a Grok seat starts only on the root-owned /etc/grok hook (Ahmed's Q4041); the user-level hook in ~/.grok/hooks
// (--user) is for a hand-run Grok and is never accepted for a seat. The installer's --user wiring and its --check, and the
// seat prestart's refusals. Temp HOME, temp /etc/grok, a stand-in for root ownership: never the real ~/.grok or /etc.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_MATCHERS, AGENT_SHIMS, checkAgentWiring, grokSystemPaths, installGrokSystem, installGuard, wireAgents } from '../kit/guard/install.mjs';
import { cursorRefusal, seatRefusal } from '../cli/agents/seat-prestart.ts';
import { ADAPTERS } from '../cli/agents/index.ts';
import { CURSOR_VERSION, grokPreseed } from '../cli/agents/cursor.ts';
import { isClaudeOnly } from '../cli/agents/env.ts';

const SRC = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const fwd = (p: string) => p.replace(/\\/g, '/');
const PLATFORM = 'linux' as const; // the platform a Grok seat runs on; the tests themselves may run on Windows
const rootOwned = () => ({ uid: 0, mode: 0o755 });

function world(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'cb-guard-cursor-'));
  const home = join(root, 'home'), target = join(home, '.claude-board', 'guard'), seat = join(root, 'seat'), etc = join(root, 'etc', 'grok');
  for (const d of [home, seat]) mkdirSync(d, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of Object.keys(env)) if (isClaudeOnly(k) || /^CB_|^GROK_/i.test(k)) delete env[k];
  return { root, home, target, seat, etc, env: env as NodeJS.ProcessEnv };
}
type World = ReturnType<typeof world>;
const userHook = (w: World) => join(w.home, '.grok', 'hooks', 'cb-guard.json');
const trust = (w: World, path = w.seat) => {
  mkdirSync(join(w.home, '.grok'), { recursive: true });
  writeFileSync(join(w.home, '.grok', 'trusted_folders.toml'), grokPreseed(PLATFORM).add('', path));
};
const goodVersion = () => ({ ok: true as const, version: `grok ${CURSOR_VERSION} (c886b8920efa, public 1.0.104) [unified]` });
const refusal = (w: World, o: Parameters<typeof cursorRefusal>[4] = {}, platform: NodeJS.Platform = PLATFORM) =>
  cursorRefusal({ ...w.env, CB_ROLE: 'builder', CB_AGENT: 'cursor' }, w.seat, w.home, platform, { probeVersion: goodVersion, etc: w.etc, owner: rootOwned, ...o });
function userWired(t: { after: (fn: () => void) => void }) {
  const w = world(t);
  assert.ok(installGuard(SRC, w.target, { agents: ['cursor'] }).ok);
  const r = wireAgents(w.target, { agents: ['cursor'], env: w.env, home: w.home });
  assert.ok(r.ok, r.problems.join('\n'));
  return w;
}
function seatReady(t: { after: (fn: () => void) => void }) {
  const w = world(t);
  const r = installGrokSystem(SRC, { etc: w.etc, isRoot: true, platform: PLATFORM });
  assert.ok(r.ok, r.problems.join('\n'));
  trust(w);
  return w;
}

test('--user: the hand-run hook file runs the installed shim with node and no shell, fails closed; --check reads it back', (t) => {
  const w = userWired(t);
  assert.equal(AGENT_SHIMS.cursor, 'shim-cursor.mjs');
  const doc = JSON.parse(readFileSync(userHook(w), 'utf8'));
  assert.deepEqual(doc, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: fwd(process.execPath), args: [fwd(join(w.target, 'shim-cursor.mjs'))], timeout: 30, failClosed: true }] }] } });
  assert.ok(!readFileSync(userHook(w), 'utf8').includes(fwd(SRC)), 'never the checkout');
  assert.equal(AGENT_MATCHERS.cursor, ADAPTERS.cursor.guardInstallSpec('/b', process.platform).matchers[process.platform as 'linux']);
  assert.deepEqual(wireAgents(w.target, { agents: ['cursor'], env: w.env, home: w.home }).changed, []);
  const c = checkAgentWiring(w.target, { agents: ['cursor'], env: w.env, home: w.home });
  assert.ok(c.ok, c.problems.join('\n'));
  assert.ok(c.probes >= 6, String(c.probes));
});

test('--user: GROK_HOME moves the hand-run hook folder', (t) => {
  const w = world(t);
  assert.ok(installGuard(SRC, w.target, { agents: ['cursor'] }).ok);
  const gh = join(w.root, 'grok-home'), env = { ...w.env, GROK_HOME: gh };
  assert.ok(wireAgents(w.target, { agents: ['cursor'], env, home: w.home }).ok);
  JSON.parse(readFileSync(join(gh, 'hooks', 'cb-guard.json'), 'utf8'));
  assert.ok(checkAgentWiring(w.target, { agents: ['cursor'], env, home: w.home }).ok);
});

test('--user --check names what is wrong with the hand-run wiring', (t) => {
  const w = userWired(t);
  const d = JSON.parse(readFileSync(userHook(w), 'utf8'));
  d.hooks.PreToolUse[0].hooks[0].failClosed = false;
  writeFileSync(userHook(w), JSON.stringify(d));
  const c = checkAgentWiring(w.target, { agents: ['cursor'], env: w.env, home: w.home });
  assert.equal(c.ok, false);
  assert.ok(c.problems.some((p: string) => /cursor: .*failClosed/.test(p)), c.problems.join('\n'));
});

test('#7299: a fail-closed Cursor hook still needs its full timeout', (t) => {
  const w = userWired(t);
  const doc = JSON.parse(readFileSync(userHook(w), 'utf8'));
  for (const timeout of [15, 29]) {
    doc.hooks.PreToolUse[0].hooks[0].timeout = timeout;
    writeFileSync(userHook(w), JSON.stringify(doc));
    const result = checkAgentWiring(w.target, { agents: ['cursor'], env: w.env, home: w.home });
    assert.equal(result.ok, false, String(timeout));
    assert.match(result.problems.join('\n'), /timeout of at least 30 s/);
    assert.equal(result.probes, 0);
  }
});

test('a seat starts on the root-owned hook, and never on the user hook alone', (t) => {
  const w = seatReady(t);
  assert.equal(refusal(w), null);
  const u = userWired(t);
  trust(u);
  assert.match(refusal(u) ?? '', /root-owned.*sudo ".+" ".+install\.mjs" --agents cursor/);
});

test('the prestart refuses a root hook a seat\'s user could change, an edited one, or none on Windows', (t) => {
  const w = seatReady(t);
  const p = grokSystemPaths(w.etc);
  assert.match(refusal(w, { owner: (f: string) => (fwd(f) === fwd(p.shim) ? { uid: 1000, mode: 0o644 } : rootOwned()) }) ?? '', /not owned by root/);
  const good = readFileSync(p.config, 'utf8');
  writeFileSync(p.config, good.replace(', failClosed = true', ''));
  assert.match(refusal(w) ?? '', /not what this checkout writes/);
  writeFileSync(p.config, good);
  assert.equal(refusal(w), null);
  assert.match(refusal(w, {}, 'win32') ?? '', /Windows/);
});

test('the prestart refuses an untrusted folder, a project Grok folder and another grok version', (t) => {
  const w = seatReady(t);
  trust(w, join(w.root, 'elsewhere'));
  assert.match(refusal(w) ?? '', /trust/);
  writeFileSync(join(w.home, '.grok', 'trusted_folders.toml'), `[folders.${JSON.stringify(w.seat)}]\ntrusted = false\n`);
  assert.match(refusal(w) ?? '', /trust/);
  trust(w);
  mkdirSync(join(w.seat, '.grok', 'hooks'), { recursive: true });
  assert.match(refusal(w) ?? '', /\.grok/);
  rmSync(join(w.seat, '.grok'), { recursive: true });
  assert.match(refusal(w, { probeVersion: () => ({ ok: true, version: 'grok 2.0.14 (x) [unified]' }) }) ?? '', /2\.0\.14.*2\.0\.13|expected/);
  assert.match(refusal(w, { probeVersion: () => ({ ok: false, error: 'not found on PATH' }) }) ?? '', /not found/);
  assert.equal(refusal(w), null);
});

test('seatRefusal knows cursor: a pane without CB_ROLE or with another CB_AGENT is refused first', (t) => {
  const w = seatReady(t);
  assert.match(seatRefusal('cursor', 'm', 'p1', { ...w.env, CB_AGENT: 'cursor' }, w.seat, w.home) ?? '', /CB_ROLE/);
  assert.match(seatRefusal('cursor', 'm', 'p1', { ...w.env, CB_ROLE: 'builder', CB_AGENT: 'codex' }, w.seat, w.home) ?? '', /CB_AGENT/);
  assert.doesNotMatch(seatRefusal('cursor', 'm', 'p1', { ...w.env, CB_ROLE: 'builder', CB_AGENT: 'cursor' }, w.seat, w.home) ?? '', /no prestart rule/);
});

// #6639 review: a link in the root-owned folder is no proof of anything (a root-owned link can point at a file a seat's user owns,
// and lstat of a link reports mode 0777): every file and folder of the install is a plain one
test('the prestart refuses a link where the root install has a file or a folder', (t) => {
  const w = seatReady(t);
  const p = grokSystemPaths(w.etc);
  for (const [what, link] of [['file', p.shim], ['file', p.config], ['file', p.node], ['file', join(p.dir, 'core.mjs')], ['folder', p.dir]] as const) {
    const r = refusal(w, { owner: (f: string) => (fwd(f) === fwd(link) ? { uid: 0, mode: 0o777, link: true } : rootOwned()) }) ?? '';
    assert.match(r, new RegExp(`${what} .* is a link`), link);
  }
  assert.equal(refusal(w), null);
});
