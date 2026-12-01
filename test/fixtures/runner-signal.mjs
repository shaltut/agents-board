// Signal-path regression only. Every termination request is intercepted and ends only an owned ChildProcess handle.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const action = process.env.CB_TEST_RUNNER_SIGNAL_ACTION, trace = process.env.CB_TEST_RUNNER_SIGNAL_TRACE;
if (action && trace) {
  const roots = new Map(), spawn = cp.spawn, exec = cp.execFile;
  cp.spawn = (...args) => {
    const child = spawn(...args), marker = args[1]?.find((x) => typeof x === 'string' && x.endsWith('.nostart'));
    if (marker && child.pid) roots.set(child.pid, { child, marker });
    return child;
  };
  cp.execFile = (command, args, options, done) => {
    if (command === 'taskkill') {
      fs.appendFileSync(trace, 'owned-stop\n');
      roots.get(Number(args[1]))?.child.kill('SIGKILL');
      setTimeout(() => done(null, '', ''), 30); return {};
    }
    if (command === 'powershell.exe') {
      const input = args[args.indexOf('-Command') + 1]?.match(/\$recordsJsonBase64 = '([A-Za-z0-9+/=]+)'/);
      if (input) {
        fs.appendFileSync(trace, 'owned-stop\n');
        const rows = JSON.parse(Buffer.from(input[1], 'base64').toString('utf8')).map((r) => {
          const root = roots.get(Number(r.pid));
          const killed = !!root && root.child.kill('SIGKILL');
          return { index: r.index, status: killed ? 'killed' : 'gone' };
        });
        setTimeout(() => done(null, JSON.stringify(rows), ''), 30); return {};
      }
      fs.appendFileSync(trace, 'orphan-inspection-after-abort\n');
      const text = [...roots].map(([pid, r]) => `${pid}\tnode -- ${r.marker}`).join('\n');
      setTimeout(() => done(null, text, ''), 30); return {};
    }
    return exec(command, args, options, done);
  };
  syncBuiltinESMExports();
  const timer = setInterval(() => {
    if (!fs.existsSync(action)) return;
    const signal = fs.readFileSync(action, 'utf8').trim(); fs.rmSync(action);
    process.emit(signal);
  }, 50);
  timer.unref();
}
