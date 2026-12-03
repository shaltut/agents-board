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

/** For cb iam and cb relay: the pane to bind. A live env pane as it is; a gone one, the seat's agent found by its name or
 *  folder; none found, refused with what to do. Claude and OpenCode seats keep the env pane, and so does a herdr that
 *  cannot answer (a hiccup never refuses a bind). */
export function currentPane(o: { machine: string; pane: string; kind: string; cwd: string; run: Run }): { pane: string; moved?: string } {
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
