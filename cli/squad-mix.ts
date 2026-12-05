// #6701: a role whose every seat runs on one quota pool, with no fallback on another, stops squad-wide when that quota
// runs out (5 Dec: all 12 iHop reviewers on agy stopped at once). cb squad show, set and up print a warning with a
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
/** One line per role with two or more seats that all spend one quota pool and none of which has a fallback on another
 *  pool, reviewer first; [] when every such role mixes or has a way out. */
export function mixWarnings(squad: Squad): string[] {
  let seats: { w: ReturnType<typeof wantList>[number]; spec: ReturnType<typeof seatSpec> }[];
  // a squad this cannot read (no machines, a role without its fields: never one cb.squad_set saved) gets no warning,
  // rather than failing the show, set or up it is printed by
  try { seats = wantList('p', squad).map((w) => ({ w, spec: seatSpec(squad, w) })); } catch { return []; }
  const out: string[] = [];
  for (const role of ORDER) {
    const mine = seats.filter((s) => s.w.role === role);
    if (mine.length < 2) continue;
    const pools = new Set(mine.map((s) => quotaPool(s.spec)));
    if (pools.size > 1) continue;
    const pool = [...pools][0]!;
    // a seat with a fallback on another pool is a way out: the supervisor moves it there when the quota stops it (#4787,
    // PR 458), so the role is not stopped squad-wide. Only a role with no way out at all is warned about.
    if (mine.some((s) => s.spec.fallback?.some((f) => quotaPool(f) !== pool))) continue;
    out.push(`⚠ ${role}: all ${mine.length} seats run on ${pool}, so one ${pool} quota stops every ${role} at once. Mix: put about half of them on another agent or provider (a seat override: roles.${role}.seats.<seat> agent and model, or Project settings), and give the rest a fallback there, which the supervisor moves a quota-stopped seat to.`);
  }
  return out;
}
