// A startup smoke check in a read-only, no-child-process Node process. Load the real candidate and run its first
// inbox check, with an in-memory seat and synthetic board/agent I/O. Import alone misses errors caught by check().
import fs from 'node:fs';
import cp from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const target = fs.realpathSync(resolve(process.argv[2]));
const root = dirname(dirname(target)), pane = `load-check-${process.pid}`;
process.argv = [process.execPath, target, '--child', '--pane', pane, '--agent', 'pi'];
process.env.CB_MACHINE = 'preflight';
process.env.HERDR_PANE_ID = pane;
process.env.CB_FAULTS_OFF = '1';
const state = { checked: false, bridged: false, failed: false };
const blocked = () => { throw new Error('unexpected preflight side effect'); };
const memory = new Map();
const read = fs.readFileSync, list = fs.readdirSync;
fs.readFileSync = (file, options) => {
  if (basename(String(file)).startsWith('.env')) throw Object.assign(new Error('not present'), { code: 'ENOENT' });
  const value = memory.get(String(file));
  if (!value) return read(file, options);
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? value.toString(encoding) : Buffer.from(value);
};
fs.writeFileSync = (file, value) => { memory.set(String(file), Buffer.from(String(value))); };
fs.appendFileSync = (_file, value) => {
  if (/check failed:|crashed:|not started:|bridge failed:|listen[^\n]*failed:/.test(String(value))) state.failed = true;
};
fs.rmSync = (file) => { memory.delete(String(file)); };
fs.renameSync = (from, to) => { memory.set(String(to), memory.get(String(from))); memory.delete(String(from)); };
fs.utimesSync = () => {};
fs.readdirSync = (file, options) => resolve(String(file)) === resolve(tmpdir()) ? [] : list(file, options);
const agentReply = (args) => {
  if (args[0] === 'agent' && args[1] === 'list') return { result: { agents: [{ name: 'load-check', pane_id: pane, agent: 'pi' }] } };
  if (args[0] === 'agent' && args[1] === 'get') return { result: { agent: { agent_status: 'idle' } } };
  return blocked(); // an empty synthetic inbox must never submit terminal input
};
cp.spawnSync = (file, args) => file === 'herdr'
  ? { status: 0, stdout: JSON.stringify(agentReply(args)), stderr: '' } : { status: 1, stdout: '', stderr: '' };
cp.execFile = (file, args, _options, done) => {
  if (file !== 'herdr') return blocked();
  queueMicrotask(() => done(null, JSON.stringify(agentReply(args)), ''));
  return { kill() {} };
};
cp.spawn = cp.exec = cp.execSync = cp.execFileSync = blocked;
net.connect = net.createConnection = tls.connect = http.request = http.get = https.request = https.get = blocked;
net.Server.prototype.listen = blocked;
globalThis.fetch = blocked;
globalThis.setInterval = () => ({ unref() {} });
syncBuiltinESMExports();

const emptyInbox = () => ({ actor: 'load-check@preflight', project: null, agent: 'pi', last_event: 0, hold: null,
  broadcasts: [], messages: [], answers: [], sent_back: [], events: [], next_work: [], memory: [], asks: [],
  answer_copies: [], bugs: [], huddles: [] });
const sql = Object.assign(blocked, {
  unsafe: async (query) => {
    const fn = /\bcb\.(\w+)\(/.exec(query)?.[1];
    if (fn === 'inbox_ping') { state.checked = true; return [{ result: emptyInbox() }]; }
    if (fn === 'seat_code') return [{ result: true }];
    return blocked();
  },
  listen: async () => {}, end: async () => {},
});
globalThis.__cbRelayLoad = { sql, bridge: () => { state.bridged = true; } };
const wrappers = new Map([
  [join(root, 'db', 'pg-auth.ts'), 'export const localAuth = () => ({});'],
  [join(root, 'cli', 'bridge.ts'), 'export const serveBridge = async () => { globalThis.__cbRelayLoad.bridge(); return async () => {}; };'],
]);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'postgres') return { url: 'cb-relay-load:postgres', shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === 'cb-relay-load:postgres') return { format: 'module', shortCircuit: true,
      source: 'export default () => globalThis.__cbRelayLoad.sql;' };
    const u = new URL(url);
    if (u.protocol !== 'file:' || u.searchParams.has('relayLoadOriginal')) return next(url, context);
    const override = wrappers.get(fileURLToPath(u));
    if (!override) return next(url, context);
    u.searchParams.set('relayLoadOriginal', '1');
    return { format: 'module', shortCircuit: true, source: `export * from ${JSON.stringify(u.href)};\n${override}` };
  },
});
try {
  await import(pathToFileURL(target).href);
  if (state.checked && state.bridged && !state.failed) {
    process.stdout.write('cb-relay-load-ok\n');
    process.exit(0);
  }
} catch {} // no source text, paths, stack, inbox data or environment values leave this child
process.exit(1);
