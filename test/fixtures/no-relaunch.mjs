// #5857: a relay test that owns the replacement relay intercepts every way the relay starts a detached copy of itself,
// and records 'relaunch' instead: Node's detached spawn, and cli/detach.ts's PowerShell start (#5799), decided here
// before PowerShell or CreateProcess runs. So no such test can start a real relay that outlives it.
import cp from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const RELAY = resolve('cli/relay.ts');
const record = () => fs.appendFileSync(process.env.CB_TEST_RELAY_RELAUNCH, 'relaunch\n');
const spawn = cp.spawn, spawnSync = cp.spawnSync;
cp.spawn = (command, args, options) => {
  if (command === process.execPath && resolve(args[0]) === RELAY && options?.detached) { record(); return { unref() {} }; }
  return spawn(command, args, options);
};
cp.spawnSync = (command, args, options) => {
  // startDetached: the command line it would start is in CB_DETACH_COMMAND (quoted words; relay.ts by any path)
  const line = options?.env?.CB_DETACH_COMMAND;
  if (/^powershell(\.exe)?$/i.test(command) && typeof line === 'string' && /relay\.ts"? /.test(line)) {
    record();
    return { status: 0, signal: null, stdout: `pid ${process.pid} plain\n`, stderr: '', output: [] };
  }
  return spawnSync(command, args, options);
};
syncBuiltinESMExports();
