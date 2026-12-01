// Validate changed code without stopping delivery, and without restarting or reporting it on every watchdog tick.
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Cold startup on the loaded PC must remain bounded; the old relay continues serving throughout this wait.
export const RELAY_LOAD_TIMEOUT_MS = 15_000;
const PROBE = fileURLToPath(new URL('./relay-load.mjs', import.meta.url));

export function relayLoads(file: string): Promise<boolean> {
  const env: NodeJS.ProcessEnv = { CB_FAULTS_OFF: '1' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'LANG', 'LC_ALL'])
    if (process.env[key]) env[key] = process.env[key];
  return new Promise((resolve) => {
    try {
      execFile(process.execPath, ['--permission', '--allow-fs-read=*', PROBE, file],
        { env, windowsHide: true, timeout: RELAY_LOAD_TIMEOUT_MS, maxBuffer: 64 * 1024, encoding: 'utf8' },
        (error, stdout) => resolve(!error && stdout.trim() === 'cb-relay-load-ok'));
    } catch { resolve(false); }
  });
}

/** One attempt and rejection report per observed version. A newer version supersedes an unfinished check. */
export function relayLoadGate(file: string, o: { rejected: () => void; settled: () => void }) {
  let version: string | undefined, ready = false;
  return (next: string): boolean => {
    if (version !== next) {
      version = next; ready = false;
      void relayLoads(file).then((ok) => {
        if (version !== next) return;
        ready = ok;
        if (!ok) o.rejected();
        o.settled();
      });
    }
    return ready;
  };
}
