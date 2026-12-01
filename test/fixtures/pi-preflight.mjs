// The test owns the replacement; every Pi/herdr interaction is fake.
import './pi-herdr.mjs';
import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const real = cp.spawn;
cp.spawn = (command, args, options) => {
  if (command === process.execPath && options?.detached && resolve(args[0]) === resolve(process.env.CB_TEST_RELAY_SOURCE)) {
    appendFileSync(process.env.CB_TEST_RELAY_RELAUNCH, 'relaunch\n');
    return { unref() {} };
  }
  return real(command, args, options);
};
syncBuiltinESMExports();
