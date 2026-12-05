// #6701: seats of a role that run on one quota pool, with no fallback off it, stop together when that quota runs out
// (5 Dec: all 12 iHop reviewers on agy stopped at once). cb squad show, set and up print a warning with how many and a
// suggested mix; nothing refuses.
// Pure, so it is tested without a board.
import { seatSpec, wantList, type Squad } from './squad-up.ts';

type Pick = { agent: string; model: string; effort?: string };
const PROVIDER_AGENTS = new Set(['opencode', 'opencode2', 'pi']);
// reviewers first: a stopped review line holds every merge
const ORDER = ['reviewer', 'builder', 'qa', 'investigator', 'architect', 'owner', 'lead'];

/** The quota a seat spends: a subscription CLI's login (claude, codex, agy), or for an agent that takes provider/model
 *  (opencode, opencode2, pi) the provider's API key, shared whichever of them uses it. Machines are not pools: the same
 *  login usually signs in on each. */
export function quotaPool(p: Pick): string {
  const model = String(p.model ?? ''), slash = model.indexOf('/'); // a role with no model yet: its agent alone
  return PROVIDER_AGENTS.has(p.agent) && slash > 0 ? `provider ${model.slice(0, slash)}` : p.agent;
}
/** One line per pool and role where two or more of the role's seats spend that pool and none of them has a fallback off
 *  it, reviewer first, then the bigger group; [] when no two seats of a role would stop on one quota. */
export function mixWarnings(squad: Squad): string[] {
  let seats: { w: ReturnType<typeof wantList>[number]; spec: ReturnType<typeof seatSpec> }[];
  // a squad this cannot read (no machines, a role without its fields: never one cb.squad_set saved) gets no warning,
  // rather than failing the show, set or up it is printed by
  try { seats = wantList('p', squad).map((w) => ({ w, spec: seatSpec(squad, w) })); } catch { return []; }
  const out: string[] = [];
  for (const role of ORDER) {
    const mine = seats.filter((s) => s.w.role === role);
    // a seat with a fallback on another pool has a way out: the supervisor moves it there when the quota stops it (#4787,
    // PR 458). The others are stuck together, by pool: one seat's way out does not save the rest.
    const stuck = new Map<string, number>();
    for (const s of mine) {
      const pool = quotaPool(s.spec);
      if (!s.spec.fallback?.some((f) => quotaPool(f) !== pool)) stuck.set(pool, (stuck.get(pool) ?? 0) + 1);
    }
    const many = role === 'qa' ? 'QA seats' : `${role}s`;
    for (const [pool, n] of [...stuck.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]))
      out.push(`⚠ ${role}: ${n} of ${mine.length} seats run on ${pool} with no fallback off it, so one ${pool} quota stops ${n} ${many} at once. Mix: put about half of them on another agent or provider (a seat override: roles.${role}.seats.<seat> agent and model, or Project settings), and give the rest a fallback there, which the supervisor moves a quota-stopped seat to.`);
  }
  return out;
}
