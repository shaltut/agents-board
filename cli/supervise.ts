// The supervisor (#3601): `node cli/supervise.ts`, started with `cb supervise start` in herdr tab `supervisor` on the PC.
// Every 60 s one tick: per supervised project it starts, restores and closes squad sessions through herdr as planTick
// says; for every project with a squad that gets work it tells the lead of a seat stopped by its model's quota, and where
// Ahmed turned automatic backup on it moves a seat still stopped at the next check to its squad's backup (#4787);
// then it restarts the PC runner if it stopped beating. One supervisor anywhere: a lease on the board (lease.ts).
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { machine } from '../server/db.ts';
import { call } from './board.ts';
import { chooseTransport, type Transport } from './transport.ts';
import { loadConfig } from './recipes.ts';
import { portHeld } from './runner-drain.ts';
import { RUNNER_BEAT_STALE_MS } from './runner-beat.ts';
import { classifyAgentGet, find, herdrJson, herdrName, launchFor, launchSpec, promptCommand, realRun, runsOn, seatSpec, startOne, wantList, START_MAX_MS, type Launch, type Runner } from './squad-up.ts';
import { emptyInputPrompt } from './agents/screen.ts';
import { MAC_CAP } from './squad-limits.ts';
import { RETRY_AFTER, herdrLabel, mayBeLeaving, nextBackup, onBackups, pastSeatNames, planTick, quotaChecks, quotaWatched, seatMachine, windDownQuiet, type Leaving, type Session, type State, type TickPlan } from './supervise-plan.ts';
import { getAdapter } from './agents/index.ts';
import { DeadlineError, withDeadline } from './deadline.ts';
import { fenced, keepAliveApart, stopOnSignals, supervisorBoard, supervisorLease } from './lease.ts';
import type { AgentAdapter, QuotaSignal, SeatHandle } from './agents/types.ts';
import { leads, setLibrary } from './roles.ts';

export const TICK_MS = 20 * 60_000;
// #4895: the lease is renewed only while the main thread speaks (each tick, each herdr call, so each step of a seat
// start). Silent longer than the longest start, it is hung: the renewal stops and another supervisor can take over
export const SILENT_MS = START_MAX_MS + 5 * 60_000;
const MAC = 'macbook', STARTS_PER_TICK = 3, RUNNER_STALE = RUNNER_BEAT_STALE_MS, RUNNER_RETRY = 10 * 60_000, HOUR = 3_600_000, CLOSE_WAIT = 60_000, POLL = 5_000,
  CLOSE_RETRY = 10 * 60_000;
const BOARD = join(import.meta.dirname, '..'); // the board checkout on this PC: the runner tab's folder

// launched: names this run started or restored that the board has not yet seen live (planTick counts them as started)
// closeSkipAt: names herdr lists but could not find for a close (an unnamed pane), skipped 10 minutes
// elsewhereToldAt: per project, when "its PC is another machine" was last said; runnerPane: the runner tab this run opened
// leavingTold (#3770): per leaving seat, the reason last said in the log: said again only when it changes
// capacityTold (#660): per project, the capacity line last printed while starts or restores remain deferred
// restartTried (#4332): per seat, the setting this run closed it to restart on, or refused: planTick's restartTried
// unreadTold (#4787, #7332): `seat <actor>`: a seat whose check failed on a machine that answered (said once until it works); `machine <label>`: machines whose seats could not be read for a quota stop (none of them), said once until a seat there reads;
// herdr <label> ones too (#6689)
// sighted (#4787): per seat, the pane where this check saw its CLI's limit message at the banner spot. Every tick starts
// it empty, so only the check just before counts: a seat working, unreadable, showing anything else or not checked at all
// (and a new supervisor) starts over. The board's quota note is said once and is no sighting
export type Memory = { failedAt: Map<string, number>; blockedTold: Set<string>; launched: Set<string>; runnerToldAt: number; runnerStartedAt: number;
  closeSkipAt: Map<string, number>; elsewhereToldAt: Map<string, number>; leavingTold: Map<string, string>; restartTried: Map<string, string>;
  unreadTold: Set<string>; sighted: Map<string, string>; capacityTold?: Map<string, string>; actsOnTold?: string; runnerPane?: { pane: string; terminal?: string };
  runnerFailure?: { code: string; count: number; attempt: number; told?: boolean; toldTo?: string[] };
  pausedTold?: Map<string, string>; // #6857: per paused project, the would-do lines last printed
  restored?: boolean }; // #6902: failedAt and restartTried were taken back from the board at the first tick
// #6902: what a restart must not forget, as each project's view carries it (the whole supervisor's: small, and a seat's
// project needs no lookup); a failure older than the retry wait no longer matters
const remembered = (m: Memory, now: number) => ({
  failedAt: Object.fromEntries([...m.failedAt].filter(([, at]) => now - at < RETRY_AFTER)),
  restartTried: Object.fromEntries(m.restartTried) });
export type Deps = {
  sql: any; run: Runner; dryRun: boolean; now: number; memory: Memory; runnerConfig: string | null;
  probe: (host: string, port: number) => Promise<boolean>; sleep?: (ms: number) => Promise<void>; clock?: () => number;
  // #4261: aborted when the loop gives up on this tick (its deadline): checked before every step that acts
  signal?: AbortSignal;
};
// #4559: a project winding down closes at most this many seats a tick: each close waits up to a minute for herdr, and
// the tick has a deadline
const WIND_DOWN_CLOSES = 2;
// #4787: at most this many seats move to a backup per project a tick; each also takes one of the tick's starts
const SWITCHES = 2;
// squad: the saved squad the switch was planned on; a squad saved since then stops it
type Switch = { n: number; from: string; launch: Launch; squad: State['squad']; lead?: string };
type SeatReturn = { launch: Launch; reset: string; pane: string; phase?: string };
const msg = (e: unknown) => ((e as Error)?.message ?? String(e)).trim();
const keyRefused = (e: unknown) => (e as any)?.code === 'CB_KEY_REFUSED';

/** One tick. Returns the lines to print. Dry run: herdr is only read (the agent list, and the screens a quota check
 *  reads), the board is never written. */
export async function tick(d: Deps): Promise<string[]> {
  const { sql, run, dryRun, now, memory } = d;
  const out: string[] = [];
  const log = async (project: string | null, what: string, session: string, note?: string) => {
    try { await call('supervise_log', { project, what, session, note: note ?? null }, sql); } catch (e) { if (keyRefused(e)) throw e; out.push(`could not log ${what} ${session}: ${msg(e)}`); }
  };
  const states: State[] = [];
  const sightedBefore = memory.sighted;
  memory.sighted = new Map();
  for (const { slug } of await call('supervised_projects', {}, sql)) {
    try {
      const s = await call('supervise_state', { project: slug }, sql) as State;
      if (s.supervised_unstaged) s.supervised = true; // #4806
      setLibrary(s.library); // #6854: board-wide, the same in every project's state; an older board sends none
      // #4787: every project that gets work is checked for quota stops; only a supervised or winding-down one is acted on
      if (!s.supervised && !s.winding_down && !quotaWatched(s)) continue;
      // herdr null = the machine the supervisor runs on: a squad that puts it elsewhere is not this supervisor's
      const pc = Object.entries(s.squad.machines).find(([k, m]) => m.herdr === null && k.toLowerCase() !== machine())?.[0];
      if (pc === undefined) { states.push(s); continue; }
      if (now - (memory.elsewhereToldAt.get(slug) ?? -Infinity) >= HOUR) {
        memory.elsewhereToldAt.set(slug, now);
        out.push(`${slug}: skipped: its squad's own machine (herdr null) is ${pc}, this is ${machine()}`);
      }
    } catch (e) { if (keyRefused(e)) throw e; out.push(`${slug}: could not read its state: ${msg(e)}`); }
  }

  // herdr: one agent list per herdr label (null = this PC) used by any of those squads
  const keysOf = new Map<string | null, Set<string>>();
  const add = (label: string | null, k: string) => (keysOf.get(label) ?? keysOf.set(label, new Set()).get(label)!).add(k);
  for (const s of states) for (const [k, m] of Object.entries(s.squad.machines)) add(m.herdr, k);
  // #6689: and the herdr of each live seat a squad file does not place (started by hand on a machine it does not name),
  // only for the quota check. Such a herdr that does not answer is said once until it answers again
  const squadLabels = new Set(keysOf.keys());
  for (const s of states) if (quotaWatched(s)) for (const x of s.sessions) {
    if (!x.live || (x.bound && x.bound !== s.project) || Object.hasOwn(s.squad.machines, seatMachine(x))) continue;
    const label = herdrLabel(s, x, machine());
    if (label !== undefined) add(label, seatMachine(x));
  }
  const herdrLive = new Set<string>(), herdrDown = new Set<string>(), mac = new Set<string>(), herdrStatus: Record<string, string> = {};
  const herdrPane: Record<string, string> = {}, herdrAgents = new Map<string | null, any[]>();
  let macAgents = 0;
  for (const [label, keys] of keysOf) {
    let agents: any;
    try { agents = find(herdrJson(run, label, ['agent', 'list'], 30_000), 'agents'); } catch {}
    const once = squadLabels.has(label) ? null : `herdr ${label ?? 'on this PC'}`;
    if (!Array.isArray(agents)) {
      for (const k of keys) herdrDown.add(k);
      if (!once) out.push(`herdr ${label ?? 'on this PC'} did not answer: nothing starts there this tick`);
      else if (!memory.unreadTold.has(once)) { memory.unreadTold.add(once); out.push(`${once} did not answer: its seats cannot be checked for a quota stop`); }
      continue;
    }
    if (once) memory.unreadTold.delete(once);
    herdrAgents.set(label, agents);
    for (const a of agents) if (typeof a?.name === 'string') {
      herdrLive.add(a.name); herdrStatus[a.name] = String(a.agent_status);
      if (typeof a.pane_id === 'string') herdrPane[a.name] = a.pane_id;
      if (label === MAC) mac.add(a.name);
    }
    if (label === MAC) macAgents = agents.length;
  }
  // the Mac cap counts every live session there, any project (as cb squad up)
  const macKeys = new Set([MAC, ...(keysOf.get(MAC) ?? [])]);
  for (const l of await call('sessions_live', {}, sql)) {
    if (macKeys.has(l.machine) || macKeys.has(String(l.actor).split('@')[1])) mac.add(herdrName(l.actor));
  }
  let macLive = Math.max(mac.size, macAgents), startsLeft = STARTS_PER_TICK;
  // a launch stops counting as "started, not bound yet" once the board sees it live, or herdr no longer runs it; a
  // later block of the same name tells the lead again
  const liveOnBoard = new Set(states.flatMap((s) => s.sessions.filter((x) => x.live).map((x) => x.actor)));
  if (!dryRun) {
    for (const n of memory.launched) {
      if (liveOnBoard.has(n) || (!herdrLive.has(herdrName(n)) && !herdrDown.has(n.split('@')[1]!))) { memory.launched.delete(n); memory.blockedTold.delete(n); }
    }
  }

  // #6902: a supervisor that was restarted takes back the retry memory its last run left in the projects' views
  if (!memory.restored) {
    memory.restored = true;
    for (const s of states) {
      for (const [n, at] of Object.entries(s.memory?.failedAt ?? {})) if (!memory.failedAt.has(n)) memory.failedAt.set(n, Number(at));
      for (const [n, to] of Object.entries(s.memory?.restartTried ?? {})) if (!memory.restartTried.has(n)) memory.restartTried.set(n, String(to));
    }
  }

  const unreadTick: UnreadTick = new Map(); // #7332: what the quota checks of every project of this tick could not read, and what they could
  for (const state of states) {
    d.signal?.throwIfAborted();
    try {
      // before act: a start can take minutes. The switches it returns are carried out by act; tails carries the screens
      // read so safeToCloseOf passes them to adapter.readStatus (#5008: a refused seat is not safe to close)
      const tails = new Map<string, SeatScreen>();
      const switches = await quotaStops(d, state, { status: herdrStatus, pane: herdrPane, down: herdrDown, agents: herdrAgents }, sightedBefore, startsLeft, out, unreadTick, tails);
      if (!state.supervised && !state.winding_down) continue; // nothing below is for a squad the supervisor does not run
      const asRun = onBackups(state); // #4787: a seat on a backup is started, restored and restarted on it
      const safeToClose = await safeToCloseOf(state, herdrStatus, tails);
      const returns: SeatReturn[] = [];
      const moving = new Set(switches.map((x) => x.launch.name));
      for (const w of wantList(state.project, state.squad)) {
        const s = state.sessions.find((x) => x.actor === w.name), b = s?.backup;
        if (!s || !b?.due || !b.reset_at || !state.auto_backup || state.winding_down || moving.has(w.name)) continue;
        if (b.phase) moving.add(w.name); // recovery owns this seat even if the tick has no start slots
        if (returns.length + switches.length >= Math.min(SWITCHES, startsLeft) || herdrDown.has(seatMachine(s))) continue;
        const livePane = herdrPane[herdrName(w.name)], pane = b.return_pane ?? livePane;
        if (!pane || (!b.phase && (s.quota_told || s.refusal_menu_told || !safeToClose[w.name] || !tails.get(w.name)?.emptyPrompt))) continue;
        const launch = launchFor(state.project, state.squad, w, 'resume');
        if (startProblem(launch) || now - (memory.failedAt.get(w.name) ?? -Infinity) < RETRY_AFTER) continue;
        if (!livePane && (launch.herdr === MAC || launch.machine === MAC)) {
          if (macLive >= MAC_CAP) continue;
          if (!state.rules?.paused) macLive++;
        }
        returns.push({ launch, reset: b.reset_at, pane, phase: b.phase });
        moving.add(w.name);
      }
      // #3770: the names earlier saved versions of the squad generated (cb.squad_set's 'squad updated' events, the last
      // 20), read only when a live or holding session is one the squad does not want now (events has no project index)
      const pastSeats = mayBeLeaving(state, herdrLive)
        ? pastSeatNames(state.project, (await call('squad_history', { project: state.project }, sql)).map((r: any) => r.squad))
        : new Set<string>();
      startsLeft -= switches.length + returns.length;
      const plan = planTick({ state: asRun, herdrLive, herdrStatus, herdrDown, launched: memory.launched, macLive, startsLeft, failedAt: memory.failedAt, now, safeToClose, pastSeats,
        restartTried: memory.restartTried, startProblem });
      // a seat being switched is closed and started by the switch alone
      plan.close = plan.close.filter((n) => !moving.has(n));
      plan.restart = plan.restart.filter((x) => !moving.has(x.launch.name));
      plan.restore = plan.restore.filter((l) => !moving.has(l.name));
      plan.start = plan.start.filter((l) => !moving.has(l.name));
      // #6857: what this tick means to do, and what it holds back and why, on the board for the project's settings page
      const planned = [...plan.restore.map((l) => `restore ${l.name}`), ...plan.start.map((l) => `start ${l.name}`),
        ...plan.close.map((n) => `close ${n}`), ...plan.restart.map((x) => `restart ${x.launch.name} (${x.from} to ${x.to})`),
        ...switches.map((x) => `switch ${x.launch.name} to its backup ${x.n}`),
        ...returns.map((x) => `return ${x.launch.name} to its primary`)];
      const paused = state.rules?.paused === true;
      // written after acting, so it carries what this tick's starts and restarts left in memory (#6902)
      const writeView = async () => {
        if (dryRun) return;
        const view = { paused, planned, groups: plan.groups, why: plan.why, leaving: plan.leaving, capacity: plan.capacity ?? null, memory: remembered(memory, now) };
        try { await call('supervise_view_set', { project: state.project, view }, sql); }
        catch (e) { if (keyRefused(e)) throw e; out.push(`${state.project}: could not write its view: ${msg(e)}`); }
      };
      // #6857: paused: planned and shown, acted on not at all (a dry run of a rule change); the lines when they change
      if (paused) {
        const lines = planned.map((p) => `${state.project}: paused: would ${p}`), told = memory.pausedTold ??= new Map<string, string>();
        if (dryRun || told.get(state.project) !== lines.join('\n')) out.push(...lines);
        if (!dryRun) told.set(state.project, lines.join('\n'));
        startsLeft += switches.length + returns.length;
        await writeView();
        continue;
      }
      memory.pausedTold?.delete(state.project);
      const launches = [...plan.restore, ...plan.start];
      startsLeft -= launches.length + plan.restart.length; // a restart's close frees its own Mac slot: macLive stays
      macLive += launches.filter((l) => l.herdr === MAC || l.machine === MAC).length;
      try { await act(d, asRun, plan, switches, returns, out, log); } finally { await writeView(); }
    } catch (e) {
      if (keyRefused(e)) throw e;
      out.push(`${state.project}: tick failed: ${msg(e)}`);
    }
  }
  reportUnread(memory, unreadTick, out);
  // #4806: one supervisor serves every squad with supervise on: it names them at its first tick and when they change
  const names = states.filter((s) => s.supervised || s.winding_down).map((s) => s.winding_down ? `${s.project} (winding down)` : s.project);
  const actsOn = `acts on: ${names.join(', ') || 'no project (no squad has supervise on)'}`;
  if (memory.actsOnTold !== actsOn) { memory.actsOnTold = actsOn; out.push(actsOn); }
  const leads = [...new Set(states.filter((s) => s.supervised).map(leadOf).filter((x) => x !== undefined))]; // a project that gets no work is not told
  d.signal?.throwIfAborted();
  try { await runnerCheck(d, out, log, leads); } catch (e) { if (keyRefused(e)) throw e; out.push(`runner check failed: ${msg(e)}`); }
  return out;
}

type Log = (project: string | null, what: string, session: string, note?: string) => Promise<void>;

// The seat of a session, as its agent adapter reads it (#4002): the board's machine and pane, herdr's name and label
const seatOf = (state: State, actor: string, agent: AgentAdapter['kind'], pane: string | null, machine?: string | null): SeatHandle => ({
  machine: machine ?? actor.split('@')[1] ?? '', pane: pane ?? '', actor, agent, herdrName: herdrName(actor),
  herdr: state.squad.machines[actor.split('@')[1] ?? '']?.herdr ?? null });

// Whether each session may be closed now, by its own agent's adapter (#4002). An agent with no adapter yet: never.
async function safeToCloseOf(state: State, herdrStatus: Record<string, string>, tails?: Map<string, SeatScreen>): Promise<Record<string, boolean>> {
  const safe: Record<string, boolean> = {};
  for (const s of state.sessions) {
    if (s.refused_told) { safe[s.actor] = false; continue; } // #5008: standing refusal stays unsafe even when a pane read fails
    const hn = herdrName(s.actor);
    try {
      const a = getAdapter(s.agent ?? 'claude');
      safe[s.actor] = (await a.readStatus(seatOf(state, s.actor, a.kind, s.pane, s.machine), Object.hasOwn(herdrStatus, hn) ? { agent_status: herdrStatus[hn] } : null, tails?.get(s.actor)?.tail)).safeToClose;
    } catch { safe[s.actor] = false; }
  }
  return safe;
}
// #4787: how much of a seat's screen is read (soft wraps joined), and how many of its last non-empty lines are judged:
// a stopped CLI's message sits just above its input box and status lines; anything higher is the seat's own output
const READ_LINES = 40, TAIL_LINES = 15;
export const paneTail = (text: string) => text.split(/\r?\n/).filter((l) => l.trim()).slice(-TAIL_LINES).join('\n');

// #7332: a machine that cannot be reached fails every one of its seats at once, in every project that has seats there. The quota checks of all
// projects of a tick fill one map, machine -> the seats that failed (with their reasons) and whether any seat there was read. A machine where none
// was read and one failed is down: one line says it once, with the seats (named up to three, then counted), and replaces the seat lines. Any other
// failure keeps its own line for its seat, once while it lasts, with its reason (an error is never silent: a single unreadable seat, or a board write
// that fails after a good read). A machine with a seat read that is in the down set leaves it, said once. unreadTold holds `machine <label>` and `seat <actor>`
type UnreadTick = Map<string, { failed: { actor: string; why: string }[]; read: boolean }>;
const unreadAt = (q: UnreadTick, where: string) => q.get(where) ?? q.set(where, { failed: [], read: false }).get(where)!;
function reportUnread(memory: Memory, q: UnreadTick, out: string[]) {
  for (const [where, u] of q) {
    const key = `machine ${where}`;
    if (u.read) {
      if (memory.unreadTold.delete(key)) out.push(`${where}: seats checked for a quota stop again`);
      for (const f of u.failed) {
        if (memory.unreadTold.has(`seat ${f.actor}`)) continue;
        memory.unreadTold.add(`seat ${f.actor}`);
        out.push(`cannot check ${f.actor} for a quota stop: ${f.why}`);
      }
      continue;
    }
    if (!u.failed.length || memory.unreadTold.has(key)) continue;
    memory.unreadTold.add(key);
    const seats = u.failed.map((f) => f.actor);
    out.push(`${where}: ${seats.length <= 3 ? seats.join(', ') : `${seats.length} seats`} not checked for a quota stop (${u.failed[0]!.why}); trying again next tick`);
  }
}

type SeatScreen = { tail: string; emptyPrompt: boolean };
function readSeatTail(run: Runner, machine: string | null, pane: string, returning?: AgentAdapter): SeatScreen {
  const format = returning?.emptyStyledPrompt ? 'ansi' : 'text';
  const r = run(machine, ['pane', 'read', pane, '--source', 'recent-unwrapped', '--lines', String(READ_LINES), '--format', format], 15_000);
  if (r.status !== 0) throw new Error((r.error?.message || r.stderr || 'herdr failed').trim().slice(0, 200));
  const screen = r.stdout ?? '';
  const tail = paneTail(format === 'ansi' ? stripVTControlCharacters(screen) : screen);
  return { tail, emptyPrompt: returning?.emptyStyledPrompt?.(screen) ?? emptyInputPrompt(tail) };
}

/** #4787, #5008: reads the screen of each seat that is not working and asks its agent's adapter whether it is stuck on
 *  a provider refusal (readStatus -> 'refused') or stopped by its quota (detectQuotaStop -> 'quota'; a rate limit the
 *  CLI retries is no stop). Each stop is put on the board once, until the seat acts there again, binds anew or is
 *  switched, and the lead is told; the digest and cb sessions carry it too. A provider refusal is never resent,
 *  rephrased, switched or closed by the board: the lead moves any held card and restarts the seat fresh. Where
 *  automatic backup is on (a supervised squad, never the lead), two checks in a row that see the quota banner in the
 *  same pane, with the stop standing on the board (nothing done there in between), make a switch, at most SWITCHES and
 *  no more than the tick has starts for; with no backup left that is said once instead. No pane text reaches the board. */
async function quotaStops(d: Deps, state: State, herdr: { status: Record<string, string>; pane: Record<string, string>; down: Set<string>; agents?: Map<string | null, any[]> },
  sightedBefore: Memory['sighted'], room: number, out: string[], q: UnreadTick, tails?: Map<string, SeatScreen>) {
  const switches: Switch[] = [];
  const seen = seenIn(state, herdr);
  for (const s of quotaChecks(state, herdr.status, herdr.down, (x) => seen(x)?.status)) {
    d.signal?.throwIfAborted();
    const m = herdrLabel(state, s, machine()) ?? null, got = seen(s)!, hn = got.name, pane = got.pane;
    let failed = false;
    try {
      const a = getAdapter(s.agent ?? 'claude');
      if (!pane) throw new Error('herdr lists it with no pane');
      const screen = readSeatTail(d.run, m, pane, s.backup?.due ? a : undefined);
      tails?.set(s.actor, screen);
      const { tail } = screen;
      const seatHandle = { ...seatOf(state, s.actor, a.kind, pane, s.machine), herdr: m, herdrName: hn };
      const herdrAgent = { agent_status: got.status };
      const status = await a.readStatus(seatHandle, herdrAgent, tail);
      const stop: QuotaSignal | null = a.detectQuotaStop(seatHandle, herdrAgent, tail);
      unreadAt(q, m ?? 'this PC').read = true;
      const lead = leadOf(state), isLead = leads(s.role) || s.actor === lead, toTell = isLead ? undefined : lead;
      const refusalMenu = status.state === 'blocked' && status.detail === 'provider refusal menu';
      if (s.refusal_menu_told && tail && ((status.safeToClose && a.atInputPrompt?.(tail)) || status.state === 'working' || status.state === 'refused')) {
        if (!d.dryRun) await call('supervise_log', { project: state.project, what: 'menu_cleared', session: s.actor }, d.sql);
        if (status.state === 'working') continue;
      }
      if (status.state === 'refused' || refusalMenu) {
        if (refusalMenu ? s.refusal_menu_told : s.refused_told) continue;
        const reason = refusalMenu ? 'is blocked on a provider refusal menu' : 'is stuck on a provider refusal';
        if (d.dryRun) { out.push(`would say ${s.actor} ${reason}`); continue; }
        await call('supervise_log', { project: state.project, what: refusalMenu ? 'refusal_menu' : 'refused', session: s.actor, note: `herdr pane ${pane}` }, d.sql);
        const where = `herdr pane ${pane}${m ? ` on ${m}` : ''}`;
        out.push(`${s.actor} ${reason} (${where})${toTell ? '' : ': no other live lead to tell; it is on the board'}`);
        if (!toTell) continue;
        const cards = s.held_ids?.length
          ? `It holds ${s.held_ids.map((id) => `#${id}`).join(', ')}.`
          : s.holds ? `It holds ${s.holds} card(s).` : 'It holds no open cards.';
        const notice = refusalMenu
          ? `supervisor: ${s.actor} is blocked on a provider refusal menu in ${where}. ${cards} The menu is waiting for a selection.`
          : `supervisor: ${s.actor} is stuck on a provider refusal: ${where} shows that the provider refused a turn in this conversation (later turns are refused too). ${cards} Nothing was resent, rephrased, switched or closed: move any held card and restart the seat fresh.`;
        await tell(d, toTell, notice, out);
        continue;
      }
      if (stop?.kind !== 'quota') continue;
      const want = wantList(state.project, state.squad).find((w) => w.name === s.actor);
      // the seat that may be switched: the switch applies, and the words stand where the CLI prints its own limit message
      // (a seat whose own output quotes them is only told of)
      const applies = state.supervised && !!state.auto_backup && !isLead, banner = a.atQuotaBanner(tail);
      const seat = applies && banner ? want : undefined;
      if (banner) d.memory.sighted.set(s.actor, pane);
      const next = seat ? nextBackup(state.project, state.squad, seat, s, startProblem) : null;
      if (s.quota_told) {
        if (!seat || sightedBefore.get(s.actor) !== pane) continue;
        if (next) {
          if (s.backup?.due && s.backup.phase) continue;
          if (switches.length < Math.min(SWITCHES, room)) switches.push({ ...next, from: runsOn(s.backup ?? seatSpec(state.squad, seat)), lead: toTell, squad: state.squad });
          continue;
        }
        if (s.no_backup_told) continue;
      }
      const what = s.quota_told ? 'no_backup' : 'quota';
      const found = what === 'quota' ? 'looks stopped by its quota' : 'has no backup that can start';
      if (d.dryRun) { out.push(`would say ${s.actor} ${found}`); continue; }
      // on the board first: if that fails nothing is said, and the next tick tries again; if the tell fails, the board has it
      // #6689: the reset the CLI printed, as a number of seconds: the board keeps when that is (cb sessions shows it)
      const retry = what === 'quota' && stop.retryAfterSec && stop.retryAfterSec <= 7 * 86_400 ? { retry_s: Math.ceil(stop.retryAfterSec) } : {};
      await call('supervise_log', { project: state.project, what, session: s.actor, note: `herdr pane ${pane}`, ...retry }, d.sql);
      const where = `herdr pane ${pane}${m ? ` on ${m}` : ''}`;
      out.push(`${s.actor} ${found} (${where})${toTell ? '' : ': no other live lead to tell; it is on the board'}`);
      if (!toTell) continue;
      if (what === 'no_backup') {
        await tell(d, toTell, `supervisor: ${s.actor} is still stopped by its model's quota and has no backup that can start, so it is left as it is (${where}). It holds ${s.holds} card(s): restart it on another model or hand them over.`, out);
        continue;
      }
      const backups = (want ? seatSpec(state.squad, want).fallback : undefined)?.map(runsOn).join(', ');
      await tell(d, toTell, `supervisor: ${s.actor} looks stopped by its model's quota: ${where} shows the CLI's limit message. It holds ${s.holds} card(s).`
        + (stop.retryAfterSec ? ` The CLI says to retry in about ${Math.ceil(stop.retryAfterSec / 60)} min.` : '')
        + (backups ? ` Backups named for the seat: ${backups}.` : '')
        + (applies && !banner ? " Automatic backup will not switch it: the words are not where the CLI prints its own limit message." : '')
        + (next ? ` If the next check still sees it, with nothing done on the board in between, the supervisor switches it to ${runsOn(next.launch)}: it is closed and started there, and keeps its cards.`
          : ' Nothing was switched or closed: check the pane, then restart it on another model or hand its cards over.'), out);
    } catch (e) {
      if (keyRefused(e)) throw e;
      failed = true;
      unreadAt(q, m ?? 'this PC').failed.push({ actor: s.actor, why: msg(e) });
    } finally {
      if (!failed) d.memory.unreadTold.delete(`seat ${s.actor}`);
    }
  }
  return switches;
}
/** #6689: what herdr shows for each session, on its own machine's herdr: the agent of its generated name, else the agent of
 *  its kind in the pane the board has for it (a seat started by hand under a short name, as its relay finds it:
 *  relay-seat.ts herdrNameForPane), only while its relay is live there (the board's pane of a seat gone may run another
 *  agent now) and no other session of the project names that pane. Undefined: not seen. */
function seenIn(state: State, herdr: { status: Record<string, string>; pane: Record<string, string>; agents?: Map<string | null, any[]> }) {
  const here = machine(), at = (s: Session) => `${seatMachine(s)}\0${s.pane}`, panes = new Map<string, number>();
  for (const s of state.sessions) if (s.pane) panes.set(at(s), (panes.get(at(s)) ?? 0) + 1);
  return (s: Session): { name: string; pane?: string; status: string } | undefined => {
    const own = herdrName(s.actor), label = herdrLabel(state, s, here);
    if (label === undefined) return undefined;
    if (!herdr.agents) return Object.hasOwn(herdr.status, own) ? { name: own, pane: herdr.pane[own], status: herdr.status[own]! } : undefined;
    const list = herdr.agents.get(label) ?? [];
    const x = list.find((a) => a?.name === own)
      ?? (s.live && s.pane && panes.get(at(s)) === 1 ? list.find((a) => a?.pane_id === s.pane && a?.agent === (s.agent ?? 'claude') && typeof a?.name === 'string' && a.name) : undefined);
    return x ? { name: String(x.name), pane: typeof x.pane_id === 'string' ? x.pane_id : undefined, status: String(x.agent_status) } : undefined;
  };
}
// #4332: why this machine cannot start a launch, as startOne would refuse it before any pane; null when it can
const startProblem = (l: Launch) => { try { launchSpec(l); return null; } catch (e) { return msg(e); } };
// the board keeps a short reason: the adapter's first clause (agent "codex" is not installed yet); the rest goes to the PC log
const shortWhy = (why: string) => why.split(/[:(]/)[0]!.trim().slice(0, 100);
// the live session bound to the project in the lead role, whatever its name
const leadOf = (s: State) => s.sessions.find((x) => leads(x.role) && x.live)?.actor;

async function act(d: Deps, state: State, plan: TickPlan, switches: Switch[], returns: SeatReturn[], out: string[], log: Log) {
  const { run, dryRun, now, memory } = d, project = state.project;
  if (plan.capacity && (dryRun || memory.capacityTold?.get(project) !== plan.capacity)) out.push(plan.capacity);
  if (!dryRun) {
    const told = memory.capacityTold ??= new Map<string, string>();
    if (plan.capacity) told.set(project, plan.capacity); else told.delete(project);
  }
  // true: the agent started and has its first prompt
  const launch = async (what: 'restore' | 'start', l: Launch, returning?: SeatReturn) => {
    const seen = classifyAgentGet(run(l.herdr, ['agent', 'get', herdrName(l.name)], 30_000));
    if (seen !== 'absent') { out.push(`skip ${l.name}: ${seen === 'live' ? 'running in herdr' : `could not check herdr on ${l.machine}`}`); return false; }
    if (returning && !await returnStep(d, project, returning, 'start')) return false;
    d.signal?.throwIfAborted();
    const r = startOne(l, run);
    out.push(what === 'restore' ? r.line.replace(/^started /, 'restored ') : r.line);
    if (r.ok || r.pane) memory.launched.add(l.name); // the agent exists (up, on a dialog, or its prompt not sent)
    // a startup dialog, or an agent up whose first prompt was not sent: a person finishes it; the lead is told once per block.
    // Event notes carry this short kind only: herdr's own error text stays in the PC log (r.line)
    const kind = r.blocked ? 'startup dialog' : r.ok ? null : r.unconfirmed ? 'prompt not confirmed' : r.pane ? 'prompt not sent' : 'start failed';
    if (kind === 'start failed') {
      memory.failedAt.set(l.name, now);
      await log(project, 'failed', l.name, kind);
    } else if (kind) {
      await log(project, 'blocked', l.name, r.blocked ? r.pane : `${kind}, pane ${r.pane}`);
      if (!memory.blockedTold.has(l.name) && await tellLead(d, state, l, r.pane!, r.blocked ? 'dialog' : 'prompt', out)) memory.blockedTold.add(l.name);
    }
    // a restore is logged however it ended, so its 30-minute limit holds across failures and supervisor restarts
    if (!kind || what === 'restore') await log(project, what, l.name, kind ?? l.role);
    return r.ok;
  };
  // #4787 (Q3157): a seat still stopped by its quota moves to its backup: closed with its cards, which stay its own,
  // then started under its name on the backup
  for (const { n, from, launch: l, squad, lead } of switches) {
    d.signal?.throwIfAborted();
    const to = runsOn(l);
    if (dryRun) { out.push(`would switch ${l.name} (${from} to ${to})`); continue; }
    const c = await closeOne(d, state, l.name, log, squad);
    out.push(c.line);
    if (!c.gone) continue;
    // on the board before the start: from here on the seat runs its backup, and a start that fails is restored on it
    try { await call('seat_switch', { project, actor: l.name, n, planned: squad }, d.sql); }
    catch (e) { if (keyRefused(e)) throw e; out.push(`closed ${l.name} but could not record its backup, so it was not started on it: ${msg(e)}`); continue; }
    await log(project, 'switch', l.name, `${from} to ${to}`);
    d.signal?.throwIfAborted();
    const up = await launch('start', l);
    if (lead) await tell(d, lead, `supervisor: switched ${l.name} from ${from} to ${to} after its quota stop. ${up ? 'It was started there and keeps its cards.' : 'It was closed, and its start there did not finish: see the supervisor log.'} A recorded primary quota reset allows an idle return. To end the backup manually, run cb squad primary ${project} ${l.name}.`, out);
  }
  for (const r of returns) {
    const l = r.launch;
    d.signal?.throwIfAborted();
    if (dryRun) { out.push(`would return ${l.name} to its primary`); continue; }
    const current = run(l.herdr, ['agent', 'get', herdrName(l.name)], 30_000);
    const seen = classifyAgentGet(current);
    if (seen === 'unknown') continue;
    if (seen === 'live') {
      const pane = find(JSON.parse(current.stdout ?? '{}'), 'pane_id');
      if (pane !== r.pane) {
        const s = state.sessions.find((x) => x.actor === l.name);
        if (r.phase === 'starting' && pane && s?.pane === pane && s.agent === l.agent && s.model === l.model)
          await returnStep(d, project, r, 'finish');
        continue;
      }
      if (r.phase === 'starting') continue;
      if (!r.phase && !await returnStep(d, project, r, 'claim', true)) continue;
      const c = await closeOne(d, state, l.name, log, undefined, false, r);
      out.push(c.line);
      if (!c.gone) continue;
    } else if (!r.phase) continue;
    if (await launch('start', l, r) && await returnStep(d, project, r, 'finish'))
      out.push(`returned ${l.name} to its primary ${runsOn(l)}`);
  }
  for (const [what, list] of [['restore', plan.restore], ['start', plan.start]] as const) {
    for (const l of list) {
      d.signal?.throwIfAborted();
      if (dryRun) out.push(`would ${what} ${l.name} (${l.role}, ${runsOn(l)}) on ${l.machine}`);
      else await launch(what, l);
    }
  }
  let exits = 0;
  for (const name of plan.close) {
    d.signal?.throwIfAborted();
    if (state.winding_down && exits >= WIND_DOWN_CLOSES) break;
    if (now - (memory.closeSkipAt.get(name) ?? -Infinity) < CLOSE_RETRY) continue;
    if (dryRun) { out.push(`would close ${name}`); continue; }
    const c = await closeOne(d, state, name, log, undefined, true);
    out.push(c.line);
    if (c.sent) exits++;
  }
  // #4332 (Q2970): a seat seen on its seat's setting again is forgotten; one on an old agent or model whose new one this
  // machine cannot start is kept, said once (restartTried)
  if (!dryRun) for (const n of plan.settled) memory.restartTried.delete(n);
  for (const r of plan.refused) {
    if (dryRun) { out.push(`would not restart ${r.session} on ${r.to}: ${r.why}`); continue; }
    memory.restartTried.set(r.session, r.to);
    out.push(`${r.session} runs an older setting than its seat, but ${r.to} cannot start here, so it keeps running: ${r.why}`);
    await log(project, 'restart', r.session, `refused, ${r.to} cannot start: ${shortWhy(r.why)}`);
  }
  // an idle seat on an old setting: closed as an idle close is, then started under its name on the seat's setting. A close
  // that did not happen (it took work, herdr lost it) is tried on a later tick; once closed, never again for this setting
  for (const { launch: l, from, to } of plan.restart) {
    d.signal?.throwIfAborted();
    if (now - (memory.closeSkipAt.get(l.name) ?? -Infinity) < CLOSE_RETRY) continue;
    if (dryRun) { out.push(`would restart ${l.name} (${from} to ${to})`); continue; }
    const c = await closeOne(d, state, l.name, log);
    out.push(c.line);
    if (!c.gone) continue;
    memory.restartTried.set(l.name, to);
    await log(project, 'restart', l.name, `${from} to ${to}`);
    d.signal?.throwIfAborted();
    await launch('start', l);
  }
  // #3770: a seat the squad file no longer generates that stays open: said once per reason, never closed or freed here
  for (const l of plan.leaving) {
    if (dryRun) out.push(`would keep ${l.session} open (left the squad file): ${LEAVING[l.why]}`);
    else if (memory.leavingTold.get(l.session) !== l.why) { memory.leavingTold.set(l.session, l.why); out.push(`${l.session} left the squad file but stays open: ${LEAVING[l.why]}`); }
  }
  if (!dryRun) for (const s of state.sessions) if (!plan.leaving.some((l) => l.session === s.actor)) memory.leavingTold.delete(s.actor);
  for (const n of plan.notes) {
    if (dryRun) out.push(`would note ${n.session} down again`);
    else {
      out.push(`${n.session} is down again after a restore: restore it by hand`);
      await log(project, 'down_again', n.session, 'restore it by hand');
      // #4816: a pipeline lead reads it in cb.digest; with no pipeline there is none. The board event makes it once
      const lead = state.pipeline === false ? leadOf(state) : undefined;
      if (lead && lead !== n.session) {
        const message = `${n.session} is down again after a restore and holds work. The supervisor will not restore it again: restore it by hand, or hand its cards over.`;
        try { await call('tell', { to_actor: lead, message, actor: 'supervisor' }, d.sql); }
        catch (e) { if (keyRefused(e)) throw e; out.push(`could not tell ${lead}: ${msg(e)}`); }
      }
    }
  }
}

const LEAVING: Record<Leaving['why'], string> = {
  busy: 'it holds work or is mid-turn; closed once idle, or hand its work over',
  down: 'it is down and holds work; hand its cards over (cb edit <id> --assignee none) or restore it by hand',
  machine: "its machine is not one of the squad's machines (check the name's case); close it by hand",
  empty: 'the squad file names no seats besides the lead, so nothing is closed; fix the squad file, or close it by hand',
};

// A startup dialog (or a first prompt that was not sent) is a person's: the lead is told once per block (again only
// after that agent is gone and the name blocks anew), with the pane and the command to finish. False when no lead
// session is live or the tell failed: it is not retried (the name now runs in herdr, so it is not launched again);
// the digest's blocked line is the fallback.
async function tellLead(d: Deps, state: State, l: Launch, pane: string, why: 'dialog' | 'prompt', out: string[]) {
  const lead = leadOf(state);
  if (!lead) { out.push(`${state.project}: no live lead to tell about ${l.name}`); return false; }
  const where = `herdr pane ${pane}${l.herdr ? ` on ${l.herdr}` : ''}`;
  // a prompt that lists repo folders (architect, qa in a project of several repos) carries absolute paths, which board
  // text never does: the lead is pointed at the PC log, where startOne's line already printed the full command
  const local = l.prompt.includes('. Repos: ');
  const text = why === 'dialog'
    ? `supervisor: ${l.name} waits on a startup dialog in ${where}. Answer it there, then run${local ? ' the prompt command the supervisor printed in the PC log.' : `: ${promptCommand(l)}`}`
    // PR 117 S2: a prompt herdr refused and one that may have landed read the same: the lead looks before sending
    : `supervisor: ${l.name} started in ${where} but its first prompt may not have landed: check the pane, then send it if it is not there${local ? ' with the prompt command the supervisor printed in the PC log.' : `: ${promptCommand(l)}`}`;
  return tell(d, lead, text, out);
}

async function tell(d: Deps, to: string, text: string, out: string[]) {
  try { await call('tell', { to_actor: to, message: text, actor: 'supervisor' }, d.sql); return true; } catch (e) { if (keyRefused(e)) throw e; out.push(`could not tell ${to}: ${msg(e)}`); return false; }
}

// Mark closing, find its pane, re-check on a fresh statement, /exit (its agent adapter's close), wait for herdr to drop
// the agent, close its pane. gone: the agent left herdr (#4332: only then does a restart start it again)
function returnStep(d: Deps, project: string, r: SeatReturn, step: 'claim' | 'close' | 'start' | 'finish', idle = false) {
  return call('seat_return', { project, actor: r.launch.name, reset_at: r.reset, step, pane: r.pane, idle }, d.sql);
}
async function closeOne(d: Deps, state: State, name: string, log: Log, switching?: Switch['squad'], idle = false, returning?: SeatReturn): Promise<{ line: string; gone?: true; sent?: true }> {
  const { sql, run } = d, sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), clock = d.clock ?? Date.now;
  let marked = !returning;
  const unmark = () => marked && call('supervise_mark', { actor: name, closing: false }, sql).catch(() => {});
  const windDown = !!state.winding_down;
  if (!returning && !await call('supervise_mark', { actor: name, closing: true }, sql)) {
    if (windDown) d.memory.closeSkipAt.set(name, d.now); // it holds a live project's card: not asked again every tick
    return { line: `skip closing ${name}: it holds work or has no session` };
  }
  const m = state.squad.machines[name.split('@')[1]!]?.herdr ?? null, hn = herdrName(name);
  let pane: string | undefined, status: string | undefined, s: Session | undefined;
  try { // a throw before /exit is sent (the re-check, herdr) clears the mark too
    try { const got = herdrJson(run, m, ['agent', 'get', hn], 30_000); pane = find(got, 'pane_id'); status = find(got, 'agent_status'); } catch {}
    if (!pane) { await unmark(); d.memory.closeSkipAt.set(name, d.now); return { line: `could not close ${name}: herdr does not show it` }; }
    // the re-check sits right before /exit: the agent get above can take 30 s, long enough for a claim or an ask to land
    const fresh = await call('supervise_state', { project: state.project }, sql) as State;
    s = fresh.sessions.find((x) => x.actor === name);
    if (s?.refused_told) { await unmark(); return { line: `skip closing ${name}: it is stuck on a provider refusal` }; }
    if (s?.refusal_menu_told) { await unmark(); return { line: `skip closing ${name}: its provider refusal menu is open` }; }
    if (windDown) { // #4559: it may keep cards, but only while the project still gets no work and it is still quiet
      if (!fresh.winding_down) { await unmark(); return { line: `skip closing ${name}: ${state.project} is enabled again` }; }
      if (!s || s.jobs_running || (s.bound && s.bound !== fresh.project) || !windDownQuiet(s, fresh.state_at, d.now, fresh.rules)) { await unmark(); return { line: `skip closing ${name}: it is working again` }; }
    } else if (returning) {
      if (!s || s.pane !== pane || pane !== returning.pane || s.quota_told) return { line: `skip returning ${name}: its backup pane changed or stopped` };
    } else if (switching) { // #4787: it keeps its cards, but only while the switch is on and the same stop still stands
      // fresh is as the board sends it: a squad with no stages says so under its own key (#4806)
      if (!s || !(fresh.supervised || fresh.supervised_unstaged) || !fresh.auto_backup || !s.quota_told) { await unmark(); return { line: `skip closing ${name}: it acted since its quota stop, or automatic backup is off` }; }
      if (!isDeepStrictEqual(fresh.squad, switching)) { await unmark(); return { line: `skip closing ${name}: the squad was saved since the switch was planned` }; }
    } else if (!s || s.holds || s.questions || s.jobs || s.asks) { await unmark(); return { line: `skip closing ${name}: it took work` }; }
    else if (idle && fresh.rules?.close === false) { await unmark(); return { line: `skip closing ${name}: Ahmed turned closing off for ${state.project}` }; } // #6857: an idle close only; a restart closes through here too
    // the agent running there now judges and closes it (#4002); one with no adapter yet is never closed
    let adapter: AgentAdapter;
    try { adapter = getAdapter(s.agent ?? 'claude'); } catch (e) { await unmark(); return { line: `skip closing ${name}: ${msg(e)}` }; }
    const seat = seatOf(state, name, adapter.kind, pane, s.machine);
    if (returning) {
      const { tail, emptyPrompt } = readSeatTail(run, m, pane, adapter);
      const ready = !!status && emptyPrompt
        && (await adapter.readStatus(seat, { agent_status: status }, tail)).safeToClose && !adapter.detectQuotaStop(seat, { agent_status: status }, tail);
      if (!await returnStep(d, state.project, returning, 'close', ready)) return { line: `skip returning ${name}: the prompt or owner settings changed` };
      marked = true;
    }
    if (status !== undefined && !(await adapter.readStatus(seat, { agent_status: status })).safeToClose) { await unmark(); return { line: `skip closing ${name}: herdr shows it ${status}` }; }
    d.signal?.throwIfAborted(); // last moment before /exit: an abandoned tick sends none
    if (await adapter.close(seat, run) !== 'sent') { await unmark(); return { line: `could not close ${name}: /exit was not sent` }; }
  } catch (e) { await unmark(); throw e; }
  for (const until = clock() + CLOSE_WAIT; clock() < until;) { // wall time: one agent get can take 30 s
    await sleep(POLL);
    d.signal?.throwIfAborted();
    if (classifyAgentGet(run(m, ['agent', 'get', hn], 30_000)) !== 'absent') continue;
    const closed = run(m, ['pane', 'close', pane], 30_000).status === 0;
    await log(state.project, 'close', name, windDown ? 'project disabled' : returning ? 'quota return' : switching ? 'quota switch' : s!.role);
    return { line: closed ? `closed ${name}` : `closed ${name}; its pane ${pane} did not close`, gone: true, sent: true };
  }
  // /exit was sent and it may still be exiting: the mark stays and lapses in 5 minutes, so no card lands on it meanwhile
  return { line: `could not close ${name}`, sent: true };
}

// The PC runner: no beat for 3 minutes → start it in a herdr tab, at most once per 10 minutes, unless its log port is
// still held. A start that does not beat, or a held port, is told to every supervised project's lead, hourly.
async function runnerCheck(d: Deps, out: string[], log: Log, leads: string[]) {
  if (!d.runnerConfig) return;
  // #3902: validated with the recipes.ts this supervisor started with. A newer runner.json it refuses (a raised cap, a
  // new key) must not stop it restarting a dead runner: the name and log port are enough here, and the runner, started
  // fresh, checks the whole file with current code. Only a file with no usable name/port stops it.
  let cfg: { name?: string; log: { host: string; port: number } };
  try { cfg = loadConfig(readFileSync(d.runnerConfig, 'utf8')); } catch (e) {
    let raw: any;
    try { raw = JSON.parse(readFileSync(d.runnerConfig, 'utf8')); } catch {}
    if (!raw || typeof raw?.log?.host !== 'string' || !Number.isInteger(raw?.log?.port)) { out.push(`runner config: ${msg(e)}`); return; }
    out.push(`runner config: ${msg(e)} (by this supervisor's code; the runner checks it again with current code)`);
    cfg = { name: typeof raw.name === 'string' ? raw.name : undefined, log: { host: raw.log.host, port: raw.log.port } };
  }
  const name = cfg.name ?? machine();
  const { runners } = await call('jobs_list', { project: null }, d.sql);
  const runner = runners.find((r: any) => r.name === name);
  if (runner && (runner.mode !== 'on' || runner.local_stopped)) return;
  const beat = runner?.last_seen;
  if (beat && d.now - Date.parse(beat) < RUNNER_STALE) { d.memory.runnerFailure = undefined; return; }
  const tellLeads = async (text: string) => {
    if (d.dryRun || d.now - d.memory.runnerToldAt < HOUR) return false;
    d.memory.runnerToldAt = d.now;
    for (const to of leads) await tell(d, to, `supervisor: ${text}`, out);
    return true;
  };
  const since = d.now - d.memory.runnerStartedAt;
  if (d.memory.runnerFailure?.count && d.memory.runnerFailure.count >= 2) {
    const failure = d.memory.runnerFailure, text = `runner start failed twice with ${failure.code}; leaving it stopped`;
    if (failure.told) return;
    out.push(text);
    for (const to of leads) {
      if (failure.toldTo?.includes(to)) continue;
      if (await tell(d, to, `supervisor: ${text}`, out)) failure.toldTo = [...(failure.toldTo ?? []), to];
      else return;
    }
    await log(null, 'runner', name, `stopped retrying after ${failure.code}`);
    failure.told = true;
    return;
  }
  let screen = '';
  if (d.memory.runnerPane) try {
    const r = d.run(null, ['pane', 'read', d.memory.runnerPane.pane, '--source', 'recent', '--lines', '40', '--format', 'text'], 10_000);
    if (r.status === 0) screen = r.stdout;
  } catch {} // pane may have exited or disappeared before its output can be read
  let code: string | undefined;
  for (const line of screen.split(/\r?\n/).reverse()) {
    if (!/\b(?:listen|error|failed)\b/i.test(line)) continue;
    code = line.match(/\bE[A-Z][A-Z0-9_]+\b/)?.[0];
    if (code) break;
  }
  if (d.memory.runnerFailure && d.memory.runnerFailure.attempt !== d.memory.runnerStartedAt && !code) d.memory.runnerFailure = undefined;
  if (code && d.memory.runnerFailure?.attempt !== d.memory.runnerStartedAt) {
    const count = d.memory.runnerFailure?.code === code ? d.memory.runnerFailure.count + 1 : 1;
    d.memory.runnerFailure = { code, count, attempt: d.memory.runnerStartedAt };
  }
  if (since < RUNNER_RETRY) {
    const text = `runner started ${Math.round(since / 60_000)} min ago and still not beating`;
    out.push(text);
    await tellLeads(`${text}: see the herdr tab runner on the PC`);
    return;
  }
  if (await d.probe(cfg.log.host, cfg.log.port)) {
    const text = `runner ${name} is not beating but its port is held`;
    if (d.dryRun) { out.push(text); return; }
    if (await tellLeads(`${text}: an old runner may be stuck; restart it by hand`)) { out.push(text); await log(null, 'runner', name, 'not beating but its port is held'); }
    return;
  }
  if (d.dryRun) { out.push('would start the runner'); return; }
  d.memory.runnerStartedAt = d.now;
  // the runner tab this run opened before is dead (no beat, port free): close that pane only, if it still exists.
  // herdr never reuses a closed pane id; the terminal id also guards against a herdr restart
  const old = d.memory.runnerPane;
  d.memory.runnerPane = undefined;
  if (old) try {
    const t = find(herdrJson(d.run, null, ['pane', 'get', old.pane], 30_000), 'terminal_id');
    if (!old.terminal || t === old.terminal) herdrJson(d.run, null, ['pane', 'close', old.pane], 30_000);
  } catch {} // gone already
  try {
    const created = herdrJson(d.run, null, ['tab', 'create', '--cwd', BOARD, '--label', 'runner', '--no-focus']);
    const pane = find(created, 'pane_id');
    if (!pane) throw new Error('herdr returned no pane id');
    d.memory.runnerPane = { pane, terminal: find(created, 'terminal_id') };
    herdrJson(d.run, null, ['pane', 'run', pane, 'cb runner']);
    out.push(`started the runner in herdr pane ${pane}`);
    await log(null, 'runner', name, 'started');
  } catch (e) { out.push(`could not start the runner: ${msg(e)}`); }
}

const probe = portHeld;

if (import.meta.main) {
  const dryRun = process.argv.includes('--dry-run'), once = process.argv.includes('--once');
  const version = createHash('sha256').update(['supervise.ts', 'supervise-plan.ts', 'lease.ts', 'lease-worker.ts', 'board.ts', 'transport.ts', 'runner-beat.ts', 'squad-up.ts', 'agents/index.ts', 'agents/screen.ts', 'agents/claude.ts', 'agents/codex.ts', 'agents/agy.ts', 'agents/opencode.ts', 'agents/opencode2.ts', 'agents/opencode2-launch.ts', 'agents/pi.ts', 'agents/cursor.ts']
    .map((f) => readFileSync(join(import.meta.dirname, f), 'utf8')).join('\0')).digest('hex').slice(0, 7);
  const app = `cb-supervisor/${version}`;
  // #4958: to the board as every worker goes (transport.ts): the worker API with this machine's supervisor key
  let via: Transport;
  try { via = chooseTransport('supervisor'); } catch (e) { console.error(msg(e)); process.exit(1); }
  const board = supervisorBoard(via, app);
  let sql = board();
  // a key of another kind in the supervisor's place, or one the board refuses (revoked, #4969), would fail every call:
  // said once, by name, and exit. A board that does not answer is left to the ticks
  let who: any = null;
  if (via.mode === 'api') {
    try { who = await sql.hello(); } catch (e) {
      if (keyRefused(e)) { console.error(msg(e)); process.exit(1); }
    }
  }
  if (who && who.kind !== 'supervisor') {
    console.error(`the supervisor key file holds a ${who.kind} key: pipe the supervisor key the owner issued into cb key install supervisor`);
    process.exit(1);
  }
  // A dry run writes nothing, so it takes no lease (it may preview while a supervisor runs). Taken at start, then renewed
  // before every tick and every 30 s on a thread of its own; board unreachable: the tick fails and the next one tries again
  const lease = dryRun ? null : supervisorLease({ connect: board, holder: `${machine()} pid ${process.pid}`,
    tookOver: (from) => console.log(`${new Date().toISOString()} took over the lease of ${from}: that process is no longer running on this machine`) });
  const takeOrExit = async (tell: (line: string) => void) => {
    const why = await lease?.keep();
    if (why) { tell(why); process.exit(1); }
  };
  // review I3: a board down at start is a failed first tick (retried every 60 s), not a crash with a stack trace
  try { await takeOrExit(console.log); }
  catch (e) { console.log(`${new Date().toISOString()} board unreachable at start (${msg(e)}): trying again every 60 s`); }
  const home = process.env.CB_SUPERVISOR_HOME || join(homedir(), '.claude-board', 'supervisor');
  const say = (line: string) => {
    const at = new Date().toISOString();
    console.log(`${at} ${line}`);
    if (!dryRun) try { appendFileSync(join(home, `${at.slice(0, 10)}.log`), `${at} ${line}\n`); } catch {}
  };
  if (!dryRun) {
    mkdirSync(home, { recursive: true });
    for (const f of readdirSync(home)) try { if (statSync(join(home, f)).mtimeMs < Date.now() - 7 * 86_400_000) rmSync(join(home, f)); } catch {}
    say(`supervisor up (cb-supervisor/${version})`);
  }
  const configPath = process.env.CB_RUNNER_CONFIG || join(homedir(), '.claude-board', 'runner.json');
  const memory: Memory = { failedAt: new Map(), blockedTold: new Set(), launched: new Set(), runnerToldAt: 0, runnerStartedAt: 0,
    closeSkipAt: new Map(), elsewhereToldAt: new Map(), leavingTold: new Map(), restartTried: new Map(), unreadTold: new Set(), sighted: new Map() };
  // stopped by hand (Ctrl-C, its pane closed): the lease is given back, so the next start need not wait it out
  let current: AbortController | undefined; // the running tick's
  let renewal: ReturnType<typeof keepAliveApart> | undefined;
  const giveBack = async () => { await renewal?.stop(); return (await lease?.release()) ?? null; }; // the thread first: it must not renew a lease being deleted
  if (lease) stopOnSignals({ proc: process, giveBack, abort: () => current?.abort(new Error('the supervisor is stopping')), say: (l) => console.log(`${new Date().toISOString()} ${l}`), exit: (n) => process.exit(n) });
  let code = 0;
  for (;;) {
    try {
      renewal?.beat();
      await takeOrExit(say);
      if (lease) renewal ??= keepAliveApart(lease.token()!, { app, via, silentMs: SILENT_MS, say, lost: (why) => { say(why); process.exit(1); },
        abort: () => current?.abort(new Error('the supervisor lease cannot be counted on: the tick stops here')) });
      const now = (await withDeadline(call('board_now', {}, sql), 30_000, 'the board clock') as Date).getTime(); // the board's clock: planTick compares DB times
      const runnerConfig = existsSync(configPath) ? configPath : null;
      // the whole tick's cap is far above its worst case (3 starts at up to 180 s of herdr each, closes at 60 s each):
      // it catches a hang, not a slow tick; the DB waits above have their own 30 s. A tick given up on is aborted, so
      // it stops at its next step instead of acting on with its log writes failing (review I1, I2)
      const stop = current = new AbortController();
      const run = fenced(realRun, () => renewal); // this tick's herdr calls: a word to the renewal thread, refused once the lease is not sure
      try {
        for (const line of await withDeadline(tick({ sql, run, dryRun, now, memory, runnerConfig, probe, signal: stop.signal }), TICK_MS, 'the tick')) say(line);
      } finally { stop.abort(); }
      code = 0;
    } catch (e) {
      if (keyRefused(e)) { say(msg(e)); process.exit(1); }
      say(`tick failed: ${msg(e)}`); code = 1;
      // #4261: a hung query means a dead connection that may never error: drop the client and start fresh (the lease is
      // a row, not the connection's, and its own client does the same)
      if (e instanceof DeadlineError) {
        say('reconnecting to the board: fresh client');
        const old = sql;
        sql = board();
        old.end({ timeout: 0 }).catch(() => {});
      }
    }
    if (dryRun || once) break;
    await new Promise((r) => setTimeout(r, 60_000));
  }
  await giveBack();
  process.exit(code);
}
