// #6639: the guard installer wires the Cursor CLI's Grok build (~/.grok/hooks/cb-guard.json), --check reads it back, and
// the seat prestart refuses every way the hook would not run or would fail open. Temp HOME and seat only: never the real
// ~/.grok or a real seat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_MATCHERS, AGENT_SHIMS, checkAgentWiring, installGuard, wireAgents } from '../kit/guard/install.mjs';
import { cursorRefusal, seatRefusal } from '../cli/agents/seat-prestart.ts';
import { ADAPTERS } from '../cli/agents/index.ts';
import { CURSOR_VERSION, grokPreseed } from '../cli/agents/cursor.ts';
import { isClaudeOnly } from '../cli/agents/env.ts';

const SRC = fileURLToPath(new URL('../kit/guard/', import.meta.url));
const fwd = (p: string) => p.replace(/\\/g, '/');

function world(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'cb-guard-cursor-'));
  const home = join(root, 'home'), target = join(home, '.claude-board', 'guard'), seat = join(root, 'seat');
  for (const d of [home, seat]) mkdirSync(d, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of Object.keys(env)) if (isClaudeOnly(k) || /^CB_|^GROK_/i.test(k)) delete env[k];
  return { root, home, target, seat, env: env as NodeJS.ProcessEnv };
}
type World = ReturnType<typeof world>;
const hookFile = (w: World) => join(w.home, '.grok', 'hooks', 'cb-guard.json');
const trust = (w: World, path = w.seat) => {
  mkdirSync(join(w.home, '.grok'), { recursive: true });
  writeFileSync(join(w.home, '.grok', 'trusted_folders.toml'), grokPreseed(process.platform).add('', path));
};
const goodVersion = () => ({ ok: true as const, version: `grok ${CURSOR_VERSION} (c886b8920efa, public 1.0.104) [unified]` });
const refusal = (w: World, o: Parameters<typeof cursorRefusal>[4] = {}) =>
  cursorRefusal({ ...w.env, CB_ROLE: 'builder', CB_AGENT: 'cursor' }, w.seat, w.home, process.platform, { probeVersion: goodVersion, etc: join(w.root, 'etc-grok'), ...o });
function ready(t: { after: (fn: () => void) => void }) {
  const w = world(t);
  const g = installGuard(SRC, w.target, { agents: ['cursor'] });
  assert.ok(g.ok, JSON.stringify(g));
  const r = wireAgents(w.target, { agents: ['cursor'], env: w.env, home: w.home });
  assert.ok(r.ok, r.problems.join('\n'));
  trust(w);
  return w;
}

test('install and wire: the hook file runs the installed shim with node and no shell, fails closed, and the prestart accepts it', (t) => {
  const w = ready(t);
  assert.equal(AGENT_SHIMS.cursor, 'shim-cursor.mjs');
  const doc = JSON.parse(readFileSync(hookFile(w), 'utf8'));
  assert.deepEqual(doc, { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: fwd(process.execPath), args: [fwd(join(w.target, 'shim-cursor.mjs'))], timeout: 30, failClosed: true }] }] } });
  assert.ok(!readFileSync(hookFile(w), 'utf8').includes(fwd(SRC)), 'never the checkout');
  assert.equal(refusal(w), null);
  assert.equal(AGENT_MATCHERS.cursor, ADAPTERS.cursor.guardInstallSpec('/b', process.platform).matchers[process.platform as 'linux']);
  // a second run changes nothing; --check passes through the hook's own command and arguments
  assert.deepEqual(wireAgents(w.target, { agents: ['cursor'], env: w.env, home: w.home }).changed, []);
  const c = checkAgentWiring(w.target, { agents: ['cursor'], env: w.env, home: w.home });
  assert.ok(c.ok, c.problems.join('\n'));
  assert.ok(c.probes >= 6, String(c.probes));
});

test('GROK_HOME moves the hook folder, for the installer and the prestart alike', (t) => {
  const w = world(t);
  assert.ok(installGuard(SRC, w.target, { agents: ['cursor'] }).ok);
  const gh = join(w.root, 'grok-home');
  const env = { ...w.env, GROK_HOME: gh };
  assert.ok(wireAgents(w.target, { agents: ['cursor'], env, home: w.home }).ok);
  JSON.parse(readFileSync(join(gh, 'hooks', 'cb-guard.json'), 'utf8'));
  mkdirSync(gh, { recursive: true });
  writeFileSync(join(gh, 'trusted_folders.toml'), grokPreseed(process.platform).add('', w.seat));
  assert.equal(cursorRefusal({ ...env, CB_ROLE: 'builder', CB_AGENT: 'cursor' }, w.seat, w.home, process.platform, { probeVersion: goodVersion, etc: join(w.root, 'etc-grok') }), null);
  assert.ok(checkAgentWiring(w.target, { agents: ['cursor'], env, home: w.home }).ok);
});

test('the prestart refuses a hook that would not run or would fail open', (t) => {
  const w = ready(t);
  const good = readFileSync(hookFile(w), 'utf8');
  const edit = (f: (d: any) => void) => { const d = JSON.parse(good); f(d); writeFileSync(hookFile(w), JSON.stringify(d)); };
  const cases: [string, () => void, RegExp][] = [
    ['no failClosed', () => edit((d) => { delete d.hooks.PreToolUse[0].hooks[0].failClosed; }), /failClosed/],
    ['failClosed false', () => edit((d) => { d.hooks.PreToolUse[0].hooks[0].failClosed = false; }), /failClosed/],
    ['a short timeout', () => edit((d) => { d.hooks.PreToolUse[0].hooks[0].timeout = 5; }), /timeout/],
    ['no timeout (Grok\'s default is 5 s)', () => edit((d) => { delete d.hooks.PreToolUse[0].hooks[0].timeout; }), /timeout/],
    ['a narrow matcher', () => edit((d) => { d.hooks.PreToolUse[0].matcher = 'Bash'; }), /matcher/],
    ['a shell command line', () => edit((d) => { const h = d.hooks.PreToolUse[0].hooks[0]; h.command = `${h.command} ${h.args[0]}`; delete h.args; }), /node/],
    ['another shim', () => edit((d) => { d.hooks.PreToolUse[0].hooks[0].args = [fwd(join(w.target, 'shim-codex.mjs'))]; }), /shim-cursor/],
    ['a repeated key', () => writeFileSync(hookFile(w), good.replace('"hooks": {', '"hooks": {}, "hooks": {')), /repeats the key/],
    ['no file', () => rmSync(hookFile(w)), /install/],
  ];
  for (const [name, change, want] of cases) {
    change();
    assert.match(refusal(w) ?? 'none', want, name);
    writeFileSync(hookFile(w), good);
  }
  assert.equal(refusal(w), null);
});

test('the prestart refuses a disabled guard, a managed-only pin, an untrusted folder, project Grok files and another version', (t) => {
  const w = ready(t);
  writeFileSync(join(w.home, '.grok', 'disabled-hooks'), 'user/cb-guard:pre_tool_use[0].hooks[0]\n');
  assert.match(refusal(w) ?? '', /disabled/);
  rmSync(join(w.home, '.grok', 'disabled-hooks'));
  for (const f of [join(w.home, '.grok', 'requirements.toml'), join(w.home, '.grok', 'managed_config.toml'), join(w.root, 'etc-grok', 'requirements.toml')]) {
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, 'allow_managed_hooks_only = true\n');
    assert.match(refusal(w) ?? '', /managed/, f);
    rmSync(f);
  }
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
  const w = ready(t);
  assert.match(seatRefusal('cursor', 'm', 'p1', { ...w.env, CB_AGENT: 'cursor' }, w.seat, w.home) ?? '', /CB_ROLE/);
  assert.match(seatRefusal('cursor', 'm', 'p1', { ...w.env, CB_ROLE: 'builder', CB_AGENT: 'codex' }, w.seat, w.home) ?? '', /CB_AGENT/);
  assert.doesNotMatch(seatRefusal('cursor', 'm', 'p1', { ...w.env, CB_ROLE: 'builder', CB_AGENT: 'cursor' }, w.seat, w.home) ?? '', /no prestart rule/);
});

test('--check names what is wrong with the wiring', (t) => {
  const w = ready(t);
  const d = JSON.parse(readFileSync(hookFile(w), 'utf8'));
  d.hooks.PreToolUse[0].hooks[0].failClosed = false;
  writeFileSync(hookFile(w), JSON.stringify(d));
  const c = checkAgentWiring(w.target, { agents: ['cursor'], env: w.env, home: w.home });
  assert.equal(c.ok, false);
  assert.ok(c.problems.some((p: string) => /cursor: .*failClosed/.test(p)), c.problems.join('\n'));
});
