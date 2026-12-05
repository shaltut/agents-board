// #6701: a role whose every seat runs on one quota pool stops squad-wide when that quota runs out (5 Dec: all 12 iHop
// reviewers on agy stopped at once). cb squad show, set and up print a warning with a suggested mix; nothing refuses.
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
const named = (p: Pick) => (p.agent === 'claude' ? p.model : `${p.agent}/${p.model}`);

/** One line per role with two or more seats that all spend one quota pool, reviewer first; [] when every such role mixes. */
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
    // each seat's first fallback on another pool; the most common one is the suggestion
    const alt = mine.map((s) => ({ key: s.w.seatKey, pick: s.spec.fallback?.find((f) => quotaPool(f) !== pool) }));
    const tally = new Map<string, number>();
    for (const a of alt) if (a.pick) tally.set(named(a.pick), (tally.get(named(a.pick)) ?? 0) + 1);
    const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const head = `⚠ ${role}: all ${mine.length} seats run on ${pool}, so one ${pool} quota stops every ${role} at once.`;
    if (!best) {
      out.push(`${head} Mix: put about half of them on another agent or provider (a seat override: roles.${role}.seats.<seat> agent and model, or Project settings), and give the rest a fallback there, which the supervisor moves a quota-stopped seat to.`);
      continue;
    }
    const can = alt.filter((a) => a.pick && named(a.pick) === best).map((a) => a.key);
    const move = can.slice(-Math.max(1, Math.floor(mine.length / 2)));
    out.push(`${head} Mix: move ${move.length} of them (seat${move.length > 1 ? 's' : ''} ${move.join(', ')}) to ${best}, the first other-provider pick in their fallback (a seat override: roles.${role}.seats.<seat> agent and model, or Project settings).`);
  }
  return out;
}
