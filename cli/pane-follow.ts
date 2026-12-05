// #5612: `herdr pane move` gives a pane a new id, but every process in it keeps the HERDR_PANE_ID it started with. A seat
// whose agent herdr reaches by name (relay-seat.ts HERDR_NAMED: codex, agy, pi) is found again by that name, which its
// relay keeps in a small file per seat, or by its folder. Claude and OpenCode deliver through an inbox of their own, never
// the pane id, so their pane is left as the env says.
//
// The file, cb-relay-<seatKey>.where in the temp folder: { name: the herdr agent name, moved: the pane the seat went to,
// from: the panes it came from }. A relay that follows its seat writes moved on the old pane's file and from on the new
// one's; cb in a shell that still has the old id follows that only to a live relay that names the old pane in from, so a
// pane id herdr hands out again after a restart never inherits a dead seat.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatKey, seatLockHolder } from './bridge.ts';
import { HERDR_NAMED } from './relay-seat.ts';

type Res = { status: number | null; stdout?: unknown; stderr?: unknown; error?: unknown };
type Run = (m: string | null, args: string[], timeout?: number) => Res;
/** stuck: a pane the seat was seen in that the board would not move it to (the relay says so once, not every 10 s). */
export type Where = { name?: string; moved?: string; from?: string[]; stuck?: string };

export const whereFile = (machine: string, pane: string) => join(tmpdir(), `cb-relay-${seatKey(machine, pane)}.where`);
const lockFile = (machine: string, pane: string) => join(tmpdir(), `cb-relay-${seatKey(machine, pane)}.pid`);

export function readWhere(machine: string, pane: string): Where {
  try {
    const w = JSON.parse(readFileSync(whereFile(machine, pane), 'utf8'));
    const out: Where = {};
    if (typeof w?.name === 'string' && w.name) out.name = w.name;
    if (typeof w?.moved === 'string' && w.moved) out.moved = w.moved;
    if (typeof w?.stuck === 'string' && w.stuck) out.stuck = w.stuck;
    if (Array.isArray(w?.from)) out.from = w.from.filter((p: unknown) => typeof p === 'string');
    return out;
  } catch { return {}; }
}
export const writeWhere = (machine: string, pane: string, w: Where) => writeFileSync(whereFile(machine, pane), JSON.stringify(w));

/** The seat in `from` is now in `to`: the old pane's file points on, the new one's names where it came from. */
export function recordMove(machine: string, from: string, to: string) {
  const old = readWhere(machine, from), now = readWhere(machine, to);
  const name = now.name ?? old.name;
  writeWhere(machine, to, { ...now, ...(name ? { name } : {}), from: [...new Set([...(now.from ?? []), ...(old.from ?? []), from])] });
  writeWhere(machine, from, { ...old, moved: to });
}

/** The pane this seat is in now, from files only (no herdr call, so every cb command can afford it): the env pane, or
 *  where its relay followed it, while that relay lives. */
export function seatPane(machine: string, pane: string): string {
  let at = pane;
  for (let hop = 0; at && hop < 8; hop++) {
    const to = readWhere(machine, at).moved;
    if (!to || !seatLockHolder(lockFile(machine, to)) || !readWhere(machine, to).from?.includes(at)) break;
    at = to;
  }
  return at;
}

/** `herdr pane get <pane>`: exit 0 is live, with the pane's id as it is now (herdr 0.9.5 still answers an id a pane
 *  moved away from, with its new id, until herdr restarts); pane_not_found is gone; anything else (herdr down, a timeout)
 *  unknown. */
export function paneNow(r: Res): { state: 'live' | 'gone' | 'unknown'; pane?: string } {
  if (r.error) return { state: 'unknown' };
  if (r.status === 0) {
    let id: unknown;
    try { id = JSON.parse(String(r.stdout ?? ''))?.result?.pane?.pane_id; } catch {}
    return typeof id === 'string' && id ? { state: 'live', pane: id } : { state: 'live' };
  }
  return { state: r.status === 1 && /pane_not_found/.test(`${r.stdout ?? ''}${r.stderr ?? ''}`) ? 'gone' : 'unknown' };
}

const dirKey = (d: string, platform: string) => {
  const s = d.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? s.toLowerCase() : s;
};

/** The pane of this seat's agent in `herdr agent list` JSON: the agent of its name and kind; with no name known, the one
 *  agent of its kind whose folder is the seat's. A name herdr no longer lists is a gone agent, never guessed by folder. */
export function locateSeat(list: unknown, s: { kind: string; name?: string; cwd?: string; platform?: string }): string | null {
  const agents = (list as any)?.result?.agents ?? (list as any)?.agents;
  if (!Array.isArray(agents)) return null;
  const mine = agents.filter((a: any) => a && a.agent === s.kind && typeof a.pane_id === 'string' && a.pane_id);
  if (s.name) return mine.find((a: any) => a.name === s.name)?.pane_id ?? null;
  if (!s.cwd) return null;
  const want = dirKey(s.cwd, s.platform ?? process.platform);
  const here = mine.filter((a: any) => typeof a.cwd === 'string' && dirKey(a.cwd, s.platform ?? process.platform) === want);
  return here.length === 1 ? here[0].pane_id : null;
}

/** What a relay that cannot find its pane leaves on the board (cb.relay_exit keeps 120 characters). */
export const PANE_GONE_WHY = (kind: string, pane: string) =>
  `herdr pane ${pane} is gone (moved?) and no ${kind} agent matches: HERDR_PANE_ID=<new pane>, cb relay --restart`;

/** #6651: who this process's agent is (AgentAdapter.selfInPane): its process id and its agent session id. */
export type Self = { pid?: number; session?: string };
/** How many other panes' processes are looked into for this agent's process (process-info takes seconds on Windows). */
const PID_LOOKS = 6;

/** #6651: the pane this agent session is in, checked against herdr: a shell may hold another pane's HERDR_PANE_ID (seats swapped
 *  on a machine inherited one), and herdr's own "current pane" is read from that same variable. The env pane is kept when herdr
 *  shows this session there (pane list's agent_session) or this agent's process in it (pane process-info). Else the one pane
 *  that shows this session, else one of this kind whose processes hold this agent's, is this seat's (stale: the env pane). None
 *  found while the env pane is plainly another agent's: refused, saying what to do. herdr not answering, no identity, or an env
 *  pane herdr no longer lists: the env pane, as before (a hiccup never refuses a bind; a gone pane is the moved-pane rules'). */
export function ownPane(o: { pane: string; kind: string; self: Self | null; run: Run }): { pane: string; stale?: string } {
  const { pane, self } = o;
  if (!pane || !self || (!self.pid && !self.session)) return { pane };
  let panes: any[];
  try {
    const r = o.run(null, ['pane', 'list'], 10_000);
    if (r.error || r.status !== 0) return { pane };
    panes = JSON.parse(String(r.stdout ?? ''))?.result?.panes;
  } catch { return { pane }; }
  if (!Array.isArray(panes)) return { pane };
  const sess = (p: any): string | undefined => (typeof p?.agent_session?.value === 'string' && p.agent_session.value) || undefined;
  const env = panes.find((p) => p?.pane_id === pane);
  if (!env) return { pane };
  if (self.session && sess(env) === self.session) return { pane };
  const showing = self.session ? panes.filter((p) => typeof p?.pane_id === 'string' && sess(p) === self.session) : [];
  if (showing.length === 1) return { pane: showing[0].pane_id, stale: pane };
  // process ids: true holds this agent's process, false does not, null herdr did not say
  const holds = (id: string): boolean | null => {
    if (!self.pid) return null;
    try {
      const r = o.run(null, ['pane', 'process-info', '--pane', id], 10_000);
      if (r.error || r.status !== 0) return null;
      const info = JSON.parse(String(r.stdout ?? ''))?.result?.process_info;
      if (!info || !Array.isArray(info.foreground_processes)) return null;
      return info.shell_pid === self.pid || info.foreground_processes.some((x: any) => x?.pid === self.pid);
    } catch { return null; }
  };
  const here = holds(pane);
  if (here === true) return { pane };
  if (self.pid) {
    // two panes showing this session (one resumed twice): those first; then panes of this kind showing no other session
    const others = showing.length > 1 ? showing : panes.filter((p) => p?.pane_id !== pane && p?.agent === o.kind && !(self.session && sess(p) && sess(p) !== self.session));
    for (const p of others.slice(0, PID_LOOKS)) if (typeof p.pane_id === 'string' && holds(p.pane_id) === true) return { pane: p.pane_id, stale: pane };
  }
  const anothers = (self.session && sess(env) && sess(env) !== self.session) || here === false;
  if (!anothers) return { pane };
  throw new Error(`this shell's HERDR_PANE_ID ${pane} is another agent's pane (herdr shows ${here === false ? 'other processes' : 'another session'} there), and no pane of this session was found. ` +
    `Find this session's pane in herdr pane list (its agent_session${self.session ? ` is ${self.session.slice(0, 8)}...` : ''}), then run this again as HERDR_PANE_ID=<pane> cb ...`);
}

/** #6651: the file that maps a stale env pane to the pane cb iam / cb relay found, for this agent process (by its pid). */
export const selfFile = (pid: number) => join(tmpdir(), `cb-pane-${pid}.json`);
/** Remembers that this agent process, whose env says `env`, is in `pane`; later cb commands read it with rememberedPane. */
export function rememberPane(self: Self | null, env: string, pane: string) {
  if (self?.pid) writeFileSync(selfFile(self.pid), JSON.stringify({ env, pane }));
}
/** The pane for this cb command: the one remembered for this agent process when its env still says the same stale pane, else
 *  the env pane. Files only (no herdr call), so every cb command can afford it. */
export function rememberedPane(self: Self | null, env: string): string {
  if (!env || !self?.pid) return env;
  try {
    const m = JSON.parse(readFileSync(selfFile(self.pid), 'utf8'));
    return m?.env === env && typeof m?.pane === 'string' && m.pane ? m.pane : env;
  } catch { return env; }
}

/** For cb iam and cb relay: the pane to bind. A live env pane as it is; a gone one, the seat's agent found by its name or
 *  folder; none found, refused with what to do. With `self` (#6651) the env pane is first checked against herdr (ownPane):
 *  stale names a pane that was another agent's. Claude and OpenCode seats keep the env pane otherwise, and so does a herdr
 *  that cannot answer (a hiccup never refuses a bind). */
export function currentPane(o: { machine: string; pane: string; kind: string; cwd: string; run: Run; self?: Self | null }): { pane: string; moved?: string; stale?: string } {
  const own = ownPane({ pane: o.pane, kind: o.kind, self: o.self ?? null, run: o.run });
  if (own.stale) return own;
  if (!HERDR_NAMED.has(o.kind)) return { pane: o.pane };
  let at = seatPane(o.machine, o.pane);
  const now = paneNow(o.run(null, ['pane', 'get', at], 10_000));
  if (now.state === 'live' && now.pane) at = now.pane; // herdr names the pane a moved id is now
  if (now.state !== 'gone') return at === o.pane ? { pane: at } : { pane: at, moved: o.pane };
  let list: unknown = null;
  try { const r = o.run(null, ['agent', 'list'], 10_000); if (r.status === 0) list = JSON.parse(String(r.stdout ?? '')); } catch {}
  const to = locateSeat(list, { kind: o.kind, name: readWhere(o.machine, at).name, cwd: o.cwd });
  if (!to) throw new Error(`herdr pane ${at} (this shell's HERDR_PANE_ID) is gone: moved or closed, and no ${o.kind} agent here matches this seat. ` +
    `Find its pane in: herdr agent list. Then set HERDR_PANE_ID to it in this shell and run this again`);
  return { pane: to, moved: o.pane };
}
