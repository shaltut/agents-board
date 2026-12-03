// #5174: fake only the watched mtime and detached relaunch. Herdr is intercepted by the shared Pi fixture.
import './pi-herdr.mjs';
import './no-relaunch.mjs'; // #5857: every relaunch path, startDetached included
import cp from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const stat = fs.statSync, execFile = cp.execFile;
cp.execFile = (command, args, options, callback) => {
  if (command === 'herdr' && args[0] === 'agent' && args[1] === 'get' && process.env.CB_TEST_PI_GETS)
    fs.appendFileSync(process.env.CB_TEST_PI_GETS, `${Date.now()}\n`);
  return execFile(command, args, options, callback);
};
const interval = globalThis.setInterval;
let check;
globalThis.setInterval = (callback, ms, ...args) => interval(callback.name === 'watchdog' ? () => {
  if (!process.env.CB_TEST_WATCHDOG_PAUSE || !fs.existsSync(process.env.CB_TEST_WATCHDOG_PAUSE)) callback(...args);
} : (callback.name === 'check' ? (check = callback) : callback), ms, ...args);
interval(() => {
  if (!check || !process.env.CB_TEST_CHECK_NOW || !fs.existsSync(process.env.CB_TEST_CHECK_NOW)) return;
  fs.rmSync(process.env.CB_TEST_CHECK_NOW);
  check();
  fs.writeFileSync(process.env.CB_TEST_CHECK_ACK, 'called');
}, 100).unref();
fs.statSync = (file, ...args) => {
  const result = stat(file, ...args);
  if (process.env.CB_TEST_RELAY_CHANGE && fs.existsSync(process.env.CB_TEST_RELAY_CHANGE)
      && resolve(String(file)) === resolve('cli/relay.ts')) result.mtimeMs -= 60_000;
  return result;
};
syncBuiltinESMExports();
