// #5190(e): explicit restarts request a graceful handoff, then retain a bounded, fresh-PID-only fallback.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { seatLockHolder } from './bridge.ts';

// One Pi wait (15 s), one bounded receipt flush (at most 40 s), plus watchdog/bridge slack. A hung relay still gives way.
export const RESTART_GRACE_MS = 60_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const request = (file: string): { pid: number; at: number; declined?: boolean; agent?: unknown } | undefined => {
  try { const x = JSON.parse(readFileSync(file, 'utf8')); return Number.isSafeInteger(x.pid) && Number.isFinite(x.at) ? x : undefined; }
  catch { return undefined; }
};
const pending = (r: ReturnType<typeof request>, pid: number, since = 0) =>
  r?.pid === pid && !r.declined && r.at >= since && Date.now() - r.at <= RESTART_GRACE_MS + 5000;
export function restartRequested(file: string, pid: number, since = 0) {
  return pending(request(file), pid, since);
}
/** #5266: the running relay declines a restart into changed code that failed its load check: the request stays, marked, so the
 *  command that asked hears it was declined (cooperativeRestart) instead of forcing that code in after its grace. */
export function declineRestart(file: string, pid: number) {
  const r = request(file);
  if (r?.pid !== pid || r.declined) return;
  // written aside and renamed over it: a reader sees the request or the decline, never a half-written file
  const tmp = `${file}.tmp.${process.pid}`;
  rmSync(tmp, { force: true }); // created anew (wx), as the request writer does: nothing already at that path is written through
  try { writeFileSync(tmp, JSON.stringify({ ...r, declined: true }), { mode: 0o600, flag: 'wx' }); renameSync(tmp, file); }
  finally { rmSync(tmp, { force: true }); }
}
export function clearRestart(file: string, pid: number) {
  if (request(file)?.pid === pid) rmSync(file, { force: true });
}

export async function cooperativeRestart(o: { lock: string; file: string; pid: number; agent?: string; relaunch: () => unknown; log: (m: string) => void }) {
  const tmp = `${o.file}.tmp.${process.pid}`;
  rmSync(tmp, { force: true });
  try { writeFileSync(tmp, JSON.stringify({ pid: o.pid, at: Date.now(), ...(o.agent ? { agent: o.agent } : {}) }), { mode: 0o600, flag: 'wx' }); renameSync(tmp, o.file); }
  finally { rmSync(tmp, { force: true }); }
  for (const end = Date.now() + RESTART_GRACE_MS; Date.now() < end; await wait(100)) {
    const held = seatLockHolder(o.lock);
    if (held && held !== o.pid) { clearRestart(o.file, o.pid); return true; }
    const r = request(o.file); // one reading a poll decides pending, declined or answered (a decline between two reads looked answered)
    // the decline stays for every command waiting on this relay (a new request replaces it; restartRequested ignores it)
    if (r?.pid === o.pid && r.declined) { o.log('relay restart declined by the running relay: the changed relay code failed its load check'); return 'declined' as const; }
    if (!pending(r, o.pid)) return true; // old relay acknowledged: its handoff launches the replacement
    if (!alive(o.pid)) break;
  }
  // Only a currently fresh holder is safe to signal; a stale lock may name a reused PID belonging to another program.
  if (seatLockHolder(o.lock) === o.pid) {
    o.log('relay restart grace expired; fallback stops the fresh lock holder');
    try { process.kill(o.pid, 'SIGKILL'); } catch {}
    await wait(250);
    if (seatLockHolder(o.lock) === o.pid) { o.log('relay restart fallback could not stop its fresh holder'); return false; }
  }
  const held = seatLockHolder(o.lock);
  clearRestart(o.file, o.pid);
  if (!held) o.relaunch();
  return true;
}

/** #7507: the agent kind a pending restart asked for (cb relay --agent <kind> --restart), else the relay's own: the running relay hands over as that
 *  kind. Read before the request is cleared. Only a kind's name counts (the launcher already refused any it cannot serve). */
export const restartAgent = (file: string, pid: number, own: string) => {
  const r = request(file);
  return r?.pid === pid && !r.declined && typeof r.agent === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(r.agent) ? r.agent : own;
};
