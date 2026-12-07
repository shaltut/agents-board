// #5612: `herdr pane move` gives a pane a new id, but every process in it keeps the HERDR_PANE_ID it started with. A seat
// whose agent herdr reaches by name (relay-seat.ts HERDR_NAMED: codex, agy, pi) is found again by that name, which its
// relay keeps in a small file per seat, or by its folder. Claude and OpenCode deliver through an inbox of their own, never
// the pane id, so their pane is left as the env says.
//
// The file, cb-relay-<seatKey>.where in the temp folder: { name: the herdr agent name, moved: the pane the seat went to,
// from: the panes it came from }. A relay that follows its seat writes moved on the old pane's file and from on the new
// one's; cb in a shell that still has the old id follows that only to a live relay that names the old pane in from, so a
// pane id herdr hands out again after a restart never inherits a dead seat.
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatKey, seatLockHolder } from './bridge.ts';
import { HERDR_NAMED } from './relay-seat.ts';
import { herdrKind } from './agents/herdr-kind.ts';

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
  const mine = agents.filter((a: any) => a && a.agent === herdrKind(s.kind) && typeof a.pane_id === 'string' && a.pane_id);
  if (s.name) return mine.find((a: any) => a.name === s.name)?.pane_id ?? null;
  if (!s.cwd) return null;
  const want = dirKey(s.cwd, s.platform ?? process.platform);
  const here = mine.filter((a: any) => typeof a.cwd === 'string' && dirKey(a.cwd, s.platform ?? process.platform) === want);
  return here.length === 1 ? here[0].pane_id : null;
}

/** What a relay that cannot find its pane leaves on the board (cb.relay_exit keeps 300 characters). */
export const PANE_GONE_WHY = (kind: string, pane: string) =>
  `herdr pane ${pane} is gone (moved?) and no ${kind} agent matches: HERDR_PANE_ID=<new pane>, cb relay --restart`;

/** #6651: who this process's agent is (AgentAdapter.selfInPane): its process id and its agent session id. */
export type Self = { pid?: number; session?: string };
/** The whole herdr check's time, well under a SessionStart hook's 10 s (process-info takes 0.2 s to seconds on Windows). */
const BUDGET_MS = 6000;

/** #6651: the pane this agent is in, checked against herdr: a shell may hold another pane's HERDR_PANE_ID (seats swapped on a
 *  machine inherited one), and herdr's own "current pane" is read from that same variable. Its Claude SessionStart hook also
 *  reports the session onto $HERDR_PANE_ID, so a swapped seat's session shows on the stale pane: the session is a hint, never
 *  proof. With the process id, pane process-info decides: the env pane when it runs this process or does not answer; else the
 *  pane that does (looked at in order: panes showing this session, panes of this kind, the rest; a pane showing another session
 *  is still looked at, as a swapped seat's own pane may show its previous occupant's); stale names the env pane. Refused, saying
 *  what to do, only when every pane answered and none runs it. With the session only: the one other pane showing it, else the
 *  env pane. herdr not answering, no identity, or the deadline: the env pane, as before (a hiccup never refuses a bind). #6777: an
 *  env pane herdr no longer lists is searched the same way (a Claude seat has no moved-pane rules to find it again), and is
 *  never refused: no pane found keeps it, for the moved-pane rules of agents herdr reaches by name. */
export function ownPane(o: { pane: string; kind: string; self: Self | null; run: Run; budget?: number; clock?: () => number }): { pane: string; stale?: string } {
  const { pane, self } = o;
  if (!pane || !self || (!self.pid && !self.session)) return { pane };
  const clock = o.clock ?? Date.now, end = clock() + (o.budget ?? BUDGET_MS);
  const left = () => end - clock();
  let panes: any[];
  try {
    const r = o.run(null, ['pane', 'list'], Math.max(1, left()));
    if (r.error || r.status !== 0) return { pane };
    panes = JSON.parse(String(r.stdout ?? ''))?.result?.panes;
  } catch { return { pane }; }
  if (!Array.isArray(panes)) return { pane };
  const sess = (p: any): string | undefined => (typeof p?.agent_session?.value === 'string' && p.agent_session.value) || undefined;
  const listed = panes.some((p) => p?.pane_id === pane);
  const ids = (f: (p: any) => boolean) => panes.filter((p) => typeof p?.pane_id === 'string' && p.pane_id !== pane && f(p)).map((p) => p.pane_id as string);
  const showing = self.session ? ids((p) => sess(p) === self.session) : [];
  if (!self.pid) return showing.length === 1 ? { pane: showing[0], stale: pane } : { pane };
  // true runs this agent's process, false does not, null herdr did not say (or no time was left to ask)
  const holds = (id: string): boolean | null => {
    if (left() <= 0) return null;
    try {
      const r = o.run(null, ['pane', 'process-info', '--pane', id], Math.max(1, left()));
      if (r.error || r.status !== 0) return null;
      const info = JSON.parse(String(r.stdout ?? ''))?.result?.process_info;
      if (!info || !Array.isArray(info.foreground_processes)) return null;
      return info.shell_pid === self.pid || info.foreground_processes.some((x: any) => x?.pid === self.pid);
    } catch { return null; }
  };
  if (listed && holds(pane) !== false) return { pane };
  const order = [...new Set([...showing, ...ids((p) => p.agent === herdrKind(o.kind)), ...ids(() => true)])];
  let sure = true;
  for (const id of order) {
    const h = holds(id);
    if (h === true) return { pane: id, stale: pane };
    if (h === null) sure = false;
  }
  if (!sure || !listed) return { pane };
  throw new Error(`this shell's HERDR_PANE_ID ${pane} is another agent's pane (herdr shows other processes there), and no pane runs this agent's process. ` +
    `Find this session's pane in herdr pane list${self.session ? ` (its agent_session may be ${self.session.slice(0, 8)}...)` : ''}, then run this again as HERDR_PANE_ID=<pane> cb ...`);
}

/** #6651: the file that maps a stale env pane to the pane cb iam / cb relay found, for this agent process (by its pid). */
export const selfFile = (pid: number) => join(tmpdir(), `cb-pane-${pid}.json`);
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e: any) { return e?.code !== 'EPERM'; } };
/** Remembers that this agent process and session, whose env says `env`, is in `pane`; later cb commands read it with
 *  rememberedPane. Written whole (a new file, then renamed over), readable by this user only; files of gone processes are swept. */
export function rememberPane(self: Self | null, env: string, pane: string) {
  if (!self?.pid || !self.session) return;
  try {
    for (const f of readdirSync(tmpdir())) {
      const m = /^cb-pane-(\d{1,10})\.json$/.exec(f);
      if (m && Number(m[1]) !== self.pid && gone(Number(m[1]))) rmSync(join(tmpdir(), f), { force: true });
    }
  } catch {}
  const file = selfFile(self.pid), tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ env, pane, session: self.session }), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
}
/** The pane for this cb command: the one remembered for this agent process and session when its env still says the same stale
 *  pane, else the env pane. Files only (no herdr call), so every cb command can afford it. On POSIX a file another user owns is
 *  not read. */
export function rememberedPane(self: Self | null, env: string): string {
  if (!env || !self?.pid || !self.session) return env;
  try {
    const file = selfFile(self.pid);
    if (process.getuid && statSync(file).uid !== process.getuid()) return env;
    const m = JSON.parse(readFileSync(file, 'utf8'));
    return m?.env === env && m?.session === self.session && typeof m?.pane === 'string' && m.pane ? m.pane : env;
  } catch { return env; }
}
/** #6651: for a relay launcher a SessionStart hook runs (cli/relay.ts with no --pane, hooks/claude-endpoint.mjs): the pane to
 *  serve, or null when the env pane is plainly another agent's and this one's was not found (nothing is taken then; a hook
 *  never fails its session). A found pane is remembered for this agent's later cb commands. */
export function launcherPane(o: { pane: string; kind: string; self: Self | null; run: Run }): string | null {
  try {
    const own = ownPane(o);
    if (own.stale) try { rememberPane(o.self, o.pane, own.pane); } catch {}
    return own.pane;
  } catch { return null; }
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
