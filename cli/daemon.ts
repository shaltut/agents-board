// A daemon cb starts as a child (cb supervise: cli/supervise.ts). #6356: on Windows a Ctrl-C in the pane reaches the parent and the child
// together. The parent used to be a spawnSync, which a Ctrl-C ends at once: the prompt came back while the child was still giving
// its lease back, and the next start was refused. The parent now holds the stop signals and stays until the child has ended, so
// the prompt returns when the lease is back. It does not pass the signal on: it is the child's own, from the same console (on
// Windows a kill() would be a TerminateProcess, the very thing that skips the release).
import { spawn } from 'node:child_process';

/** Runs node on script with args, stdio inherited; answers its exit code (1 when it cannot start or ended by a signal). */
export function runDaemon(script: string, args: string[], proc: NodeJS.Process = process): Promise<number> {
  return new Promise((done) => {
    const hold = () => {}; // a listener is what keeps Node from ending this process on the signal
    const signals = ['SIGINT', 'SIGBREAK', 'SIGHUP'] as const;
    for (const s of signals) proc.on(s, hold);
    const finish = (code: number) => { for (const s of signals) proc.off(s, hold); done(code); };
    const child = spawn(process.execPath, [...process.execArgv, script, ...args], { stdio: 'inherit' });
    child.once('error', () => finish(1));
    child.once('close', (code) => finish(code ?? 1));
  });
}
