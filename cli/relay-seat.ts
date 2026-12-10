// #4610: the relay's seat helpers, kept pure for tests. A non-Claude seat's relay is started by its seat prestart, before
// herdr starts the agent there, so it must wait for the agent instead of leaving at once, and it learns the seat's herdr
// agent name (codex and agy read liveness and deliver through herdr by that name) from herdr itself, by the pane.

import { herdrKind } from './agents/herdr-kind.ts';

/** How long a relay waits for an agent it has never seen alive: herdr's agent start waits up to 120 s, and a startup
 *  dialog keeps the agent registered (alive) anyway. Past it, the relay leaves as for a dead agent. A test may shorten it
 *  (CB_RELAY_START_GRACE_MS); a value that is not a positive number keeps the default. */
export const START_GRACE_MS = Number(process.env.CB_RELAY_START_GRACE_MS) > 0 ? Number(process.env.CB_RELAY_START_GRACE_MS) : 180_000;

export type Watch = { dead: number; seenAlive: boolean; startedAt: number };
/** One 2 s watchdog reading. Once seen alive: leave on the second dead reading in a row (one blip never ends a relay).
 *  Never seen alive: dead readings count only after START_GRACE_MS. */
export function watchdogStep(s: Watch, alive: boolean, now: number): { state: Watch; leave: boolean } {
  if (alive) return { state: { ...s, dead: 0, seenAlive: true }, leave: false };
  if (!s.seenAlive && now - s.startedAt < START_GRACE_MS) return { state: s, leave: false };
  const dead = s.dead + 1;
  return { state: { ...s, dead }, leave: dead >= 2 };
}

/** The agents whose relay reads liveness and delivers through herdr by the seat's herdr name. OpenCode goes through its
 *  own endpoint file and Claude through its socket: neither needs the name. */
export const HERDR_NAMED: ReadonlySet<string> = new Set(['codex', 'agy', 'pi', 'cursor']);

/** Review 98 I1: a codex or agy relay with no herdr name yet has no agent it could reach, so it reads as not alive
 *  (no heartbeat, and the start grace ends it when the agent never comes up). agy's own isAlive says alive with no name. */
export const namelessDead = (agent: string, herdrName: string | undefined) => HERDR_NAMED.has(agent) && !herdrName;

/** #4786: reads the model the seat really runs off its visible screen and saves it, for an agent whose adapter can tell
 *  from the screen. Only the model id leaves this function: no screen text is stored or logged. A read that fails saves
 *  nothing (the board keeps the last reading). */
export async function readRunningModel(o: { adapter: { runningModel?(screen: string): string | null }; pane: string;
  read: (args: string[]) => { status: number | null; stdout?: unknown }; save: (model: string) => Promise<unknown> }): Promise<void> {
  if (!o.adapter.runningModel) return;
  let model: string | null = null;
  try {
    const r = o.read(['pane', 'read', o.pane, '--source', 'visible', '--format', 'text']);
    if (r.status === 0) model = o.adapter.runningModel(String(r.stdout ?? ''));
  } catch { return; }
  if (model) await o.save(model);
}

/** The herdr agent of this kind running in this pane, from `herdr agent list` JSON ({result: {agents: [{name, pane_id,
 *  agent}]}}). The kind must match (review 98 M1): a codex relay never takes a Claude agent's name and types into it. */
export function herdrNameForPane(list: unknown, pane: string, agent: string): string | null {
  const agents = (list as any)?.result?.agents ?? (list as any)?.agents;
  if (!Array.isArray(agents)) return null;
  const a = agents.find((x: any) => x && x.pane_id === pane && x.agent === herdrKind(agent) && typeof x.name === 'string' && x.name);
  return a ? a.name : null;
}

/** #6177: a codex typed by hand in the seat's pane is listed by herdr with no name (only `herdr agent start <name>` gives
 *  one). Is there an agent of this kind in this pane that has none? */
export function unnamedAgentInPane(list: unknown, pane: string, agent: string): boolean {
  const agents = (list as any)?.result?.agents ?? (list as any)?.agents;
  return Array.isArray(agents) && agents.some((x: any) => x && x.pane_id === pane && x.agent === herdrKind(agent) && !(typeof x.name === 'string' && x.name));
}

const HERDR_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** #6177: the name to give such an agent: the one this seat's earlier relay kept (what its pane was called, as W1, W2 and W4
 *  on some hosts still are), else derived (squad-up's herdrName of the seat's name, which the supervisor addresses it by; the
 *  caller passes it, so there is one rule). Null when neither is a valid herdr name or a live agent already holds it: the
 *  relay then cannot name the agent and says so. */
export function nameForUnnamed(list: unknown, kept: string | undefined, derived: string | undefined): string | null {
  const agents = (list as any)?.result?.agents ?? (list as any)?.agents;
  const held = new Set(Array.isArray(agents) ? agents.map((x: any) => x?.name).filter((n: unknown) => typeof n === 'string') : []);
  return [kept, derived].find((n) => n && HERDR_NAME.test(n) && !held.has(n)) ?? null;
}

/** #7507: the kind of an agent herdr lists in this pane when none of the seat's own kind is there (a seat moved from codex to agy in the same
 *  pane): the relay says so instead of reading "agent not alive". Null when its own kind is there, or the pane holds nothing. */
export function otherAgentInPane(list: unknown, pane: string, agent: string): string | null {
  const agents = (list as any)?.result?.agents ?? (list as any)?.agents;
  if (!Array.isArray(agents)) return null;
  const here = agents.filter((x: any) => x && x.pane_id === pane && typeof x.agent === 'string' && x.agent);
  return here.some((x: any) => x.agent === herdrKind(agent)) ? null : (here[0]?.agent ?? null);
}

/** #7507: the words for a seat bound as one agent whose pane runs another (cb relay refuses with them; the relay logs them): what is
 *  wrong and what to run. Null when the pane's agent is the bound kind, or herdr lists none there. */
export function kindMismatchWords(list: unknown, pane: string, bound: string, name: string | undefined): string | null {
  const other = otherAgentInPane(list, pane, bound);
  return other && `pane runs ${other}, seat bound as ${bound}: cb iam ${name ?? '<name>'} --agent ${other}, then cb relay --agent ${other} --restart`;
}
