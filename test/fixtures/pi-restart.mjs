// #5174: fake only the watched mtime and detached relaunch. Herdr is intercepted by the shared Pi fixture.
import './pi-herdr.mjs';
import cp from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const stat = fs.statSync, spawn = cp.spawn;
fs.statSync = (file, ...args) => {
  const result = stat(file, ...args);
  if (process.env.CB_TEST_RELAY_CHANGE && fs.existsSync(process.env.CB_TEST_RELAY_CHANGE)
      && resolve(String(file)) === resolve('cli/relay.ts')) result.mtimeMs -= 60_000;
  return result;
};
cp.spawn = (command, args, options) => {
  if (command === process.execPath && resolve(args[0]) === resolve('cli/relay.ts') && options?.detached) {
    fs.appendFileSync(process.env.CB_TEST_RELAY_RELAUNCH, 'relaunch\n');
    return { unref() {} }; // the test starts and owns the replacement, so no detached process escapes cleanup
  }
  return spawn(command, args, options);
};
syncBuiltinESMExports();
