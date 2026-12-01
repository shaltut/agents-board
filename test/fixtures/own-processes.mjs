// Preloaded (node --import) into the cb children of test/update-install.test.ts (#4919). cb update lists every process
// on the machine, so a runner of another checkout made it refuse. Here the list keeps only the lines that name
// CB_TEST_PROCESSES_NAMING (the test's own temp folder): cb still asks the real system, and judges what the test started.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const mine = process.env.CB_TEST_PROCESSES_NAMING;
if (!mine) throw new Error('own-processes.mjs needs CB_TEST_PROCESSES_NAMING');
const real = cp.spawnSync;
const listsAll = (cmd, args) => cmd === 'ps' ? args.includes('-axww') : cmd === 'powershell.exe' && args.some((x) => x.startsWith('Get-CimInstance Win32_Process |'));
const ours = (out) => String(out).split(/\r?\n/).filter((l) => l.includes(mine)).join('\n');
cp.spawnSync = (...a) => {
  const r = real(...a);
  const [cmd, args] = a;
  if (listsAll(cmd, args) && r.status === 0) r.stdout = ours(r.stdout);
  return r;
};
const asyncReal = cp.execFile;
cp.execFile = (cmd, args, options, done) => asyncReal(cmd, args, options, (error, out, err) => {
  done(error, !error && listsAll(cmd, args) ? ours(out) : out, err);
});
syncBuiltinESMExports(); // so cb's named imports see both process-list boundaries
