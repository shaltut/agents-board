// Preload for test/runner-drain-cli.test.ts: in place of cli/runner.ts (the child `cb runner` starts) it only says it is up and
// waits for a stop file, so the parent's own signal handling can be tried without a board. cb.ts itself runs untouched.
import fs from 'node:fs';
if (process.argv[1]?.endsWith('runner.ts') && process.env.CB_TEST_RUNNER_STUB_STOP) {
  fs.writeFileSync(process.env.CB_TEST_RUNNER_STUB_STOP + '.up', '');
  while (!fs.existsSync(process.env.CB_TEST_RUNNER_STUB_STOP)) await new Promise((ok) => setTimeout(ok, 50));
  process.exit(0);
}
