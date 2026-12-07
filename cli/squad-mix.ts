// #6701: seats of a role that run on one quota pool, with no fallback off it in use, stop together when that quota runs
// out (5 Dec: all 12 agy reviewers of one project stopped at once). cb squad show, set and up print a warning with how
// many and a suggested mix; nothing refuses.
// Pure, so it is tested without a board.
import { libraryRoles } from './roles.ts';
import { seatSpec, wantList, type Squad } from './squad-up.ts';

type Pick = { agent: string; model: string; effort?: string };
const PROVIDER_AGENTS = new Set(['opencode', 'opencode2', 'pi']);
// reviewers first: a stopped review line holds every merge; then the other built-ins, then the roles Ahmed added to the library (#6854)
const ORDER = ['reviewer', 'builder', 'qa', 'investigator', 'architect', 'owner', 'lead'];

/** The quota a seat spends: a subscription CLI's login (claude, codex, agy), or for an agent that takes provider/model
 *  (opencode, opencode2, pi) the provider's API key, shared whichever of them uses it. Machines are not pools: the same
 *  login usually signs in on each. */
export function quotaPool(p: Pick): string {
  const model = String(p.model ?? ''), slash = model.indexOf('/'); // a role with no model yet: its agent alone
  return PROVIDER_AGENTS.has(p.agent) && slash > 0 ? `provider ${model.slice(0, slash)}` : p.agent;
}

/** One line per pool and role where two or more of the role's seats spend that pool and none of them has a fallback off
 *  it in use, reviewer first, then the bigger group; [] when no two seats of a role would stop on one quota. backup: the
 *  project's automatic backup is on in a supervised squad (cb.squad_backup_on), the only time the supervisor moves a
 *  quota-stopped seat to its fallback (cli/supervise.ts); otherwise a fallback is no way out. */
export function mixWarnings(squad: Squad, backup = false): string[] {
  let seats: { w: ReturnType<typeof wantList>[number]; spec: ReturnType<typeof seatSpec> }[];
  // a squad this cannot read (no machines, a role without its fields: never one cb.squad_set saved) gets no warning,
  // rather than failing the show, set or up it is printed by
  try { seats = wantList('p', squad).map((w) => ({ w, spec: seatSpec(squad, w) })); } catch { return []; }
  const out: string[] = [];
  for (const role of [...ORDER, ...libraryRoles().map((r) => r.name).filter((n) => !ORDER.includes(n))]) {
    const mine = seats.filter((s) => s.w.role === role);
    // a seat with a fallback on another pool, with backup on, has a way out. The others are stuck together, by pool:
    // one seat's way out does not save the rest. unused: stuck seats whose fallback off the pool waits on backup
    const stuck = new Map<string, { n: number; unused: number }>();
    for (const s of mine) {
      const pool = quotaPool(s.spec), off = !!s.spec.fallback?.some((f) => quotaPool(f) !== pool);
      if (off && backup) continue;
      const g = stuck.get(pool) ?? { n: 0, unused: 0 };
      g.n++; if (off) g.unused++;
      stuck.set(pool, g);
    }
    const many = role === 'qa' ? 'QA seats' : ORDER.includes(role) ? `${role}s` : `${role} seats`;
    for (const [pool, g] of [...stuck.entries()].filter(([, g]) => g.n >= 2).sort((a, b) => b[1].n - a[1].n)) {
      const why = g.unused ? ' in use' : '', note = g.unused
        ? ' Their fallback is used only with automatic backup on in a supervised squad (Project settings), and it is off here.' : '';
      out.push(`⚠ ${role}: ${g.n} of ${mine.length} seats run on ${pool} with no fallback off it${why}, so one ${pool} quota stops ${g.n} ${many} at once.${note} Mix: put about half of them on another agent or provider (a seat override: roles.${role}.seats.<seat> agent and model, or Project settings), and give the rest a fallback there, which the supervisor moves a quota-stopped seat to.`);
    }
  }
  return out;
}

/** How squad show, set and up read cb.squad_backup_on: only a true counts; a board without the function yet, or any
 *  other answer, is off, so fallbacks are not counted (the warning shows more, never less). */
export const backupOn = (asked: Promise<unknown>): Promise<boolean> => asked.then((v) => v === true, () => false);
