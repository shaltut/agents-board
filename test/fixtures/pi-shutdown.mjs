// #5190(e): fake delivery/liveness plus delivered signal/crash events. No real herdr or Pi operation.
import './pi-herdr.mjs';
import cp from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { registerHooks, syncBuiltinESMExports } from 'node:module';

const exec = cp.execFile, spawn = cp.spawn;
cp.execFile = (command, args, options, callback) => {
  if (command === 'herdr' && args[0] === 'agent' && args[1] === 'get'
      && process.env.CB_TEST_PI_GONE && fs.existsSync(process.env.CB_TEST_PI_GONE)) {
    setTimeout(() => callback(Object.assign(new Error('fake absent agent'), { code: 1, killed: false }), '',
      JSON.stringify({ error: { code: 'agent_not_found' } })), 0);
    return { kill() {} };
  }
  return exec(command, args, options, callback);
};
cp.spawn = (command, args, options) => {
  if (command === process.execPath && resolve(args[0]) === resolve('cli/relay.ts') && options?.detached) {
    fs.appendFileSync(process.env.CB_TEST_RELAY_RELAUNCH, 'relaunch\n'); return { unref() {} };
  }
  return spawn(command, args, options);
};
syncBuiltinESMExports();
const interval = globalThis.setInterval;
let check;
globalThis.setInterval = (callback, ms, ...args) => {
  if (callback.name === 'check') check = callback;
  return interval(callback.name === 'watchdog' ? async () => {
    await callback(...args);
    if (process.env.CB_TEST_WATCH_TICK) fs.writeFileSync(process.env.CB_TEST_WATCH_TICK, 'observed');
  } : callback, ms, ...args);
};
setInterval(() => {
  const file = process.env.CB_TEST_STOP_ACTION;
  if (!file || !fs.existsSync(file)) return;
  const action = fs.readFileSync(file, 'utf8').trim(); fs.rmSync(file);
  if (action === 'check') {
    if (!check) throw new Error('periodic check callback not registered');
    check();
    fs.writeFileSync(process.env.CB_TEST_CHECK_ACK, 'called');
  } else if (action.startsWith('takeover ')) {
    fs.writeFileSync(process.env.CB_TEST_TAKEOVER_LOCK, action.slice('takeover '.length));
    fs.writeFileSync(process.env.CB_TEST_TAKEOVER_HELD, 'synthetic next holder notices\n');
    process.emit('SIGTERM');
  } else if (action === 'crash') Promise.reject(new TypeError('synthetic fixture crash text\n    at synthetic private frame'));
  else process.emit(action);
}, 100).unref();
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (process.env.CB_TEST_SIGNAL_SHORT && url.endsWith('/relay.ts')) {
    const source = String(result.source);
    const changed = source.replace(/(const SIGNAL_DRAIN_MS\s*=\s*)20_000/, (_m, prefix) => `${prefix}2000`);
    if (source === changed) throw new Error('signal fixture could not find the drain constant');
    return { ...result, source: changed };
  }
  if (!(process.env.CB_TEST_RESTART_SHORT || process.env.CB_TEST_SIGNAL_SHORT) || !url.endsWith('/relay-restart.ts')) return result;
  const source = String(result.source);
  const changed = source.replace(/(export const RESTART_GRACE_MS\s*=\s*)60_000/,
    (_m, prefix) => `${prefix}${process.env.CB_TEST_SIGNAL_SHORT ? 2000 : 500}`);
  if (source === changed) throw new Error('restart fixture could not find the grace constant');
  return { ...result, source: changed };
} });
