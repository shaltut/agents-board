// cb squad show's text: one line per role, then the repos (home first) and the areas. Pure, so it is tested without a
// board. #4002: a Claude role prints exactly as before; another agent shows in brackets after its model, and a fallback
// and the seat overrides only when the squad has them (one indented line per seat).
import { mixWarnings } from './squad-mix.ts';

type Pick = { agent?: string; model: string; effort?: string };
type Spec = { agent?: string; model?: string; effort?: string; fallback?: Pick[] };
const ROLES = ['lead', 'architect', 'owner', 'builder', 'reviewer', 'qa', 'investigator'];

const runs = (p: Pick, shown: boolean) => `${p.model}${p.effort ? ` effort ${p.effort}` : ''}${shown ? ` (${p.agent ?? 'claude'})` : ''}`;
// a fallback is a switch to another agent or model: each one names its agent
const fallback = (f?: Pick[]) => (f?.length ? `; fallback ${f.map((x) => runs(x, true)).join(', ')}` : '');

/** #4786: cb sessions' extra line for a seat that really runs another model than it was started with, else null. */
export function modelDrift(r: { model?: string | null; running_model?: string | null; model_differs?: boolean }): string | null {
  return r.model_differs ? `  ⚠ model: started on ${r.model}, now runs ${r.running_model}` : null;
}

/** #6689: cb sessions' words for a standing quota stop: when it resets (UTC, from the board's parsed time; the date too
 *  when not today), or a plain stop when no reset was read. */
export function quotaWords(until: string | null | undefined, now = Date.now()): string {
  const t = until ? Date.parse(until) : NaN;
  if (!Number.isFinite(t)) return 'quota stop';
  const iso = new Date(t).toISOString(), day = iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? '' : `${iso.slice(5, 10)} `;
  return t > now ? `quota until ~${day}${iso.slice(11, 16)}Z` : `quota stop, its reset was due ~${day}${iso.slice(11, 16)}Z`;
}

// backup: cb.squad_backup_on, so a fallback counts as a way out in the warning (cli/squad-mix.ts)
export function squadShow(sq: any, backup = false): string {
  // with repos, builder and reviewer counts are per repo ({"api": 2}) and areas are {name, repo}
  const count = (c: any) => (typeof c === 'object' ? Object.entries(c).map(([k, n]) => `${k} ${n}`).join(', ') : c);
  // #6854: the built-ins in their order, then the library roles the squad picks, by name
  const order = [...ROLES, ...Object.keys(sq.roles).filter((r) => !ROLES.includes(r)).sort()];
  const lines = order.filter((r) => sq.roles[r]).flatMap((r) => {
    const role = sq.roles[r], agent: string = role.agent ?? 'claude';
    const seats = Object.entries((role.seats ?? {}) as Record<string, Spec>).map(([k, s]) => {
      const a = s.agent ?? agent; // a seat names its agent when it is not claude or not its role's
      const effort = s.effort ?? (a === agent ? role.effort : undefined); // as seatSpec (cli/squad-up.ts)
      return `  seat ${k}: ${runs({ agent: a, model: s.model ?? role.model, effort }, a !== 'claude' || a !== agent)}${fallback(s.fallback)}`;
    });
    return [`${r}  ${role.count === undefined ? sq.areas.length : count(role.count)} × ${runs({ agent, model: role.model, effort: role.effort }, agent !== 'claude')} on ${role.machine}${fallback(role.fallback)}`, ...seats];
  });
  const repos = sq.repos ? [`repos: ${Object.entries(sq.repos).sort(([a, x]: any, [b, y]: any) => (y.home - x.home) || a.localeCompare(b))
    .map(([k, v]: any) => v.home ? `${k} (home)` : k).join(', ')}`] : [];
  const prot = sq.protected?.length ? [`protected: ${sq.protected.join(', ')}`] : []; // #3779: not only with --json
  // #6701: a role whose seats all spend one quota pool, with a suggested mix
  if (sq.workspace_prefix) lines.push(`workspace prefix: ${sq.workspace_prefix}`);
  return [...lines, ...repos, `areas: ${sq.areas.length ? sq.areas.map((a: any) => a.name ?? a).join(', ') : 'none'}`, ...prot, ...mixWarnings(sq, backup)].join('\n');
}
