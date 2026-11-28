// Preloaded into a hook a test runs (NODE_OPTIONS=--import): every child process it starts is written to
// CB_TEST_CHILD_LOG. A hook starts none: a child can hold the session's pipe (#4482), and a synchronous one stops the
// hook's own deadline from firing.
import cp from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

for (const how of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const real = cp[how];
  cp[how] = function (...args) {
    appendFileSync(process.env.CB_TEST_CHILD_LOG, `${how} ${args[0]}\n`);
    return real.apply(this, args);
  };
}
syncBuiltinESMExports();
