// cb run / jobs / job: queue checks on the PC runner, read the queue and the logs. Logic lives here, cb.ts only dispatches.
import { call } from './board.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT_MS = 30 * 60_000;
type Result = { out: string; json: unknown; code: number };
/** What the code on a commit printed is marked with this, in a summary and in a log, so a seat reads it as output, never as instructions. */
const JOB_OUTPUT = '[job output · untrusted]';

/** After `cb run`, every --<name> that cb does not know is a recipe parameter; its values run up to the next --flag.
 *  A value that starts with a single - stays a value: the board's SQL refuses it by the parameter's name. */
export function splitRunArgs(argv: string[], known: Set<string>): { rest: string[]; params: Record<string, string[]> } {
  const rest: string[] = []; const params: Record<string, string[]> = {};
  let cur: string[] | null = null;
  for (const a of argv) {
    const m = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/i.exec(a);
    if (m && !known.has(m[1]!)) { cur = params[m[1]!] ??= []; if (m[2] !== undefined) cur.push(m[2]); continue; }
    if (m) cur = null;
    (cur ?? rest).push(a);
  }
  return { rest, params };
}

/** repo → "check (ws), test (app, files)": the recipes of one project, per repo, as the runners announced them. */
function recipeLines(list: any, project: string) {
  const by = new Map<string, Map<string, string>>();
  for (const r of list.runners) for (const x of r.recipes) if (x.project === project) {
    const repo = x.repo ?? 'main';
    const seen = by.get(repo) ?? new Map<string, string>();
    by.set(repo, seen);
    const ps = Object.keys(x.params ?? {});
    if (!seen.has(x.recipe)) seen.set(x.recipe, ps.length ? `${x.recipe} (${ps.join(', ')})` : x.recipe);
  }
  return new Map([...by].map(([repo, seen]) => [repo, [...seen.values()].join(', ')]));
}
/** Why a project has no recipes (#4601): no runner has said hello, or the runners there offer none for it (their config
 *  names other projects). The second is not fixed by waiting for a runner, so it says who adds them. */
export function recipesNone(list: { runners: { name: string; last_seen?: string | null }[] }, project: string): string {
  if (!list.runners.length) return 'none: no runner is connected (run the check yourself in your own worktree: own CB_TEST_DB, --test-concurrency=1)';
  const seen = list.runners.map((r) => `${shownRunner(r.name)}, seen ${r.last_seen ? new Date(r.last_seen).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : 'never'}`).join('; ');
  return `none: no runner offers recipes for ${project} (runners: ${seen}); a project's recipes come from the runner's config on its machine (~/.claude-board/runner.json), which Ahmed edits: cb ask`;
}
// a one-repo project (main only) reads as before; with several repos each is named (#3703)
const oneRepo = (m: Map<string, string>) => m.size === 1 && m.has('main');
const repoTag = (j: any) => (j.repo && j.repo !== 'main' ? `/${j.repo}` : '');

// #6648: a scheduled job holds a branch the runner resolves when it runs it (its sha is zeros until then)
const sha7 = (j: any) => (j.pr ? `PR #${j.pr}` : j.ref ? String(j.ref) : String(j.sha).slice(0, 7));
// the summary is the job's output, marked as in the board's message, unless the board wrote it (a cancel, a runner restart)
const marked = (j: any) => (j.summary && j.state !== 'cancelled' && j.summary !== 'error: runner restarted' ? `${JOB_OUTPUT} ${j.summary}` : j.summary ?? '');
// in a terminal the summary's continuation lines are indented (as the relay does), so none passes for a line of its own; the
// other control characters (an ESC M or an OSC title would rewrite the line holding the mark) are shown, not sent (#6355)
const endLine = (j: any) => `job #${j.id} ${j.recipe}${j.repo && j.repo !== 'main' ? ` (${j.repo})` : ''} at ${sha7(j)}: ${j.state}${j.exit_code != null ? ` (exit ${j.exit_code})` : ''}. ${shownText(marked(j).replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\n    '))}`.trim();
/** #6438: the runner starts a PR job's summary with the merge, base and head in full (and STALE BASE when the merge ref's base is behind
 *  its branch): as fields, read from that start only, so a line a job prints later is no fact. */
const SHA40 = '[0-9a-f]{40}';
const PR_LINE = new RegExp(`^(?:STALE BASE: base (${SHA40}) is (\\d+) commits? behind origin/(\\S+) (${SHA40})(?: \\(default branch\\))?\\. )?PR #(\\d+) merge (${SHA40}) = base (${SHA40}) \\+ head (${SHA40})(?:[ .(]|$)`);
export function prMerge(summary: unknown) {
  const m = typeof summary === 'string' ? PR_LINE.exec(summary) : null;
  if (!m) return undefined;
  const base = { pr: Number(m[5]), merge: m[6]!, base: m[7]!, head: m[8]! };
  return m[2] === undefined ? { ...base, stale: false } : { ...base, stale: true, behind: Number(m[2]), branch: m[3]!, tip: m[4]! };
}
const markedJson = (j: any) => {
  // a PR job only: a --sha job's output may end in a line that looks like the runner's, and it is no fact (the runner's line starts a PR job's summary)
  const pr = j.pr != null ? prMerge(j.summary) : undefined;
  return { ...j, summary: j.summary == null ? j.summary : marked(j), ...(pr ? { pr_merge: pr } : {}) };
};

/** #6388: why a queued job's pinned runner cannot take it now ("is not live", "no longer offers <recipe>"), or null. Only the runner
 *  the pin names counts, so a live runner of the project hides nothing. */
export function pinProblem(j: any, runners: any[]): string | null {
  if (!j.pin) return null;
  const r = runners.find((x) => x.name === j.pin);
  if (!r) return 'is no longer a runner of this board';
  if (!r.live) return 'is not live';
  if (!r.recipes.some((x: any) => x.project === j.project && x.repo === j.repo && x.recipe === j.recipe)) return `no longer offers ${j.recipe}`;
  return null;
}

export async function runCmd(sql: any, o: { recipe?: string; sha?: string; card?: string; project?: string | null; repo?: string; pin?: string; pr?: string; ref?: string; fresh?: boolean; params: Record<string, string[]>; wait: boolean; json?: boolean; actor: string; pollMs?: number }): Promise<Result> {
  if (!o.project) throw new Error('no project: say which (--project <slug>) or bind this session once (cb iam <name> <project>)');
  const known = async () => {
    const l = await call('jobs_list', { project: o.project }, sql);
    const name: string = l.project ?? o.project!; // as the board resolved it (#4943)
    const m = recipeLines(l, name);
    if (o.repo) return m.get(o.repo) || `none for ${o.repo}`;
    if (!m.size) return recipesNone(l, name);
    return oneRepo(m) ? m.get('main')! : [...m].map(([repo, line]) => `${repo}: ${line}`).join('; ');
  };
  if (!o.recipe) throw new Error(`usage: cb run <recipe> --sha <sha> [--<param> <value>...] [--wait]. Recipes: ${await known()}`);
  // #6388: a pull request's merge ref instead of a commit: --pr 12, or --ref refs/pull/12/merge (only that form)
  const fromRef = o.ref === undefined ? undefined : /^refs\/pull\/(\d{1,9})\/merge$/.exec(o.ref.trim())?.[1];
  if (o.ref !== undefined && fromRef === undefined) throw new Error('--ref takes a pull request merge ref, refs/pull/<number>/merge: for a commit, give --sha');
  if (o.pr !== undefined && fromRef !== undefined && o.pr.replace(/^#/, '') !== fromRef) throw new Error(`--pr ${o.pr} and --ref ${o.ref} name different pull requests`);
  const prText = o.pr?.replace(/^#/, '') ?? fromRef;
  if (prText !== undefined && !/^[1-9]\d{0,8}$/.test(prText)) throw new Error('--pr needs a pull request number, e.g. cb run test --pr 12');
  if (o.sha && prText !== undefined) throw new Error('a PR job runs the merge GitHub made, not a commit: leave --sha out (cb run <recipe> --pr <number>)');
  if (!o.sha && prText === undefined) throw new Error('give the commit: --sha <sha> (git rev-parse HEAD; push it first), or a pull request: --pr <number>');
  if (o.fresh && prText === undefined) throw new Error('--fresh goes with --pr: a commit has no merge ref to be stale (cb run <recipe> --pr <number> --fresh)');
  const card = o.card?.replace(/^#/, ''); // #4724: cb prints ids as #42
  if (card !== undefined && !/^\d+$/.test(card)) throw new Error('--card needs a card number');
  let added: any;
  try {
    added = await call('job_add', { project: o.project, recipe: o.recipe, sha: o.sha ?? null, params: o.params, task_id: card ?? null, actor: o.actor, repo: o.repo ?? null, pin: o.pin ?? null, pr: prText === undefined ? null : Number(prText), ...(o.fresh ? { fresh: true } : {}) }, sql); // fresh only when asked: a board from before it takes no such name
  } catch (e: any) {
    if (/^no recipe /.test(e?.message)) throw new Error(`no recipe ${o.recipe} for ${o.project}${o.repo ? ` (${o.repo})` : ''}. Recipes: ${await known()}`);
    throw e;
  }
  // #4527: nothing starts it for now: say so, or cb run --wait sits silent for its 30 minutes. A paused runner queues
  // nothing at all (#4943)
  const queued = `job #${added.id} queued (${added.ahead} ahead)${added.pin ? `, pinned to ${shownRunner(added.pin)}` : ''}${added.held ? `; ${o.project}'s jobs are held: it starts when its lead or Ahmed releases them (cb job release ${o.project})` : ''}`;
  if (!o.wait) return { out: queued, json: added, code: 0 };
  if (!o.json) console.log(queued);
  // cb.job_finish sends no notice, so poll: LISTEN alone would miss the end
  const until = Date.now() + MAX_WAIT_MS;
  for (;;) {
    const j = await call('job_get', { id: added.id }, sql);
    if (!j) throw new Error(`no job #${added.id}`);
    if (!['queued', 'running'].includes(j.state)) return { out: endLine(j), json: markedJson(j), code: j.state === 'passed' ? 0 : 1 };
    // #6388: a pinned job waits for that runner alone: say so when it cannot come, or this sits silent for the 30 minutes
    if (j.state === 'queued' && j.pin) {
      const why = pinProblem(j, (await call('jobs_list', { project: o.project }, sql)).runners);
      if (why) return { out: `job #${added.id} is pinned to ${shownRunner(j.pin)}, which ${why}: cb job cancel ${added.id} and queue again (without --runner or on a live runner)`, json: j, code: 1 };
    }
    if (Date.now() > until) return { out: `still running: cb job ${added.id}`, json: j, code: 1 };
    await sleep(o.pollMs ?? 3000);
  }
}

// #4732: no summary in the lines: it is the job's output, read one at a time with cb job <id>, where it is marked
export async function endedCmd(sql: any, o: { project: string | null; requester?: string; card?: string }): Promise<Result> {
  const card = o.card?.replace(/^#/, '');
  if (card !== undefined && !/^\d+$/.test(card)) throw new Error('--card needs a card number. Run: cb help jobs');
  const l = await call('jobs_ended', { project: o.project, requester: o.requester ?? null, task_id: card ?? null }, sql);
  const lines = l.jobs.map((j: any) => `#${j.id} ${j.state}${j.exit_code != null ? ` (exit ${j.exit_code})` : ''} ${j.project}${repoTag(j)} ${j.recipe} at ${sha7(j)} by ${j.requester}${j.runner ? ` on ${shownRunner(j.runner)}` : ''}${j.task_id ? ` (card #${j.task_id})` : ''}, ended ${new Date(j.finished_at).toISOString().slice(0, 19)}Z`);
  const asked = [o.project, o.requester && `by ${o.requester}`, card && `card #${card}`].filter(Boolean).join(', ');
  if (!lines.length) lines.push(`no ended job${asked ? ` (${asked})` : ''}`);
  else {
    if (l.more) lines.push(`the newest ${l.jobs.length}; older ones are left out (narrow with --mine or --card <id>)`);
    lines.push("one job's result: cb job <id>");
  }
  return { out: lines.join('\n'), json: { ...l, jobs: l.jobs.map(markedJson) }, code: 0 };
}

/** #4943: cb jobs says this first, so a session knows whether to queue a check or run it itself. For a project, only a
 *  runner that offers it counts; live is the board's word (cb._runner_live, its clock). */
export function liveLine(runners: any[], project: string | null) {
  const ours = project ? runners.filter((r) => r.recipes.some((x: any) => x.project === project)) : runners;
  if (ours.some((r) => r.live)) return 'runner: live';
  const last = ours.filter((r) => r.last_seen).sort((a, b) => Date.parse(b.last_seen) - Date.parse(a.last_seen))[0];
  // no mode: a board from before #4943
  return `runner: not live (last seen ${last ? `${new Date(last.last_seen).toISOString().slice(0, 19)}Z${last.mode && last.mode !== 'on' ? `, ${last.mode}` : ''}` : 'never'})`;
}

// a queued pinned job whose runner cannot take it says so on its line (the first line's "runner: live" is any runner)
const pinWhy = (j: any, runners: any[]) => { const w = j.state === 'queued' ? pinProblem(j, runners) : null; return w ? `: ${w.replace(/^is /, '')}` : ''; };

export async function jobsCmd(sql: any, project: string | null): Promise<Result> {
  const l = await call('jobs_list', { project }, sql);
  const queue = l.jobs.map((j: any) => `#${j.id} ${j.state} ${j.project}${repoTag(j)} ${j.recipe} at ${sha7(j)} by ${j.requester}${j.runner ? ` on ${shownRunner(j.runner)}` : ''}${j.pin && !j.runner ? `, pinned to ${shownRunner(j.pin)}${pinWhy(j, l.runners)}` : ''}`);
  const name: string | null = l.project ?? project; // as the board resolved it: Demo and an alias match demo's recipes
  const lines = [liveLine(l.runners, name), ...(queue.length ? queue : ['no job queued or running'])];
  const projects = name ? [name] : [...new Set<string>(l.runners.flatMap((r: any) => r.recipes.map((x: any) => x.project)))];
  for (const p of projects) {
    const m = recipeLines(l, p);
    if (oneRepo(m)) lines.push(project ? `recipes: ${m.get('main')}` : `recipes (${p}): ${m.get('main')}`);
    else for (const [repo, rl] of m) lines.push(`recipes (${project ? repo : `${p}/${repo}`}): ${rl}`);
  }
  if (!l.runners.length) lines.push('no runner has connected: start cb runner on the PC');
  else lines.push(`runners: ${l.runners.map((r: any) => `${shownRunner(r.name)} (seen ${new Date(r.last_seen).toISOString().slice(0, 19)}Z)`).join(', ')}`);
  return { out: lines.join('\n'), json: l, code: 0 };
}

/** #6430: cb job cancel --sha | --card | --mine-stale: what went, and what the caller may not cancel (named, not refused). */
async function cancelMany(sql: any, bulk: { sha?: string; card?: string; stale?: boolean }, actor: string): Promise<Result> {
  const cardText = bulk.card === undefined ? undefined : String(bulk.card).replace(/^#/, '').trim();
  if (cardText !== undefined && !/^[1-9]\d{0,17}$/.test(cardText)) throw new Error('--card takes a card number (1 or more): cb job cancel --card <id>');
  const card = cardText === undefined ? null : Number(cardText);
  let r: any;
  try {
    r = await call('job_cancel_many', { sha: bulk.sha ?? null, task_id: card, stale: !!bulk.stale, actor }, sql);
  } catch (e: any) {
    // a board from before #6430 has no such function (42883, whether through the database or the API)
    if (e?.code === '42883') throw new Error('the board has no bulk cancel yet (cb.job_cancel_many is missing): update the board, or cancel one job at a time: cb job cancel <id>');
    throw e;
  }
  const line = (verb: string, j: any) => `${verb} #${j.id} ${j.project}${repoTag(j)} ${j.recipe} at ${sha7(j)} by ${j.requester}${j.task_id ? ` (card #${j.task_id})` : ''}`;
  const lines = [...r.cancelled.map((j: any) => line('cancelled', j)), ...r.left.map((j: any) => line('left', j))];
  if (!lines.length) return { out: 'no queued job matches: nothing cancelled (cb jobs lists the queue)', json: r, code: 0 };
  lines.push(`${r.cancelled.length} cancelled, ${r.left.length} left${r.left.length ? " (only the requester, the project's lead or Ahmed cancels a job)" : ''}`);
  return { out: lines.join('\n'), json: r, code: 0 };
}

export async function jobCmd(sql: any, sub: string | undefined, id: string | undefined, actor: string, tail?: string, place?: string, here = '',
                             bulk: { sha?: string; card?: string; stale?: boolean } = {}): Promise<Result> {
  const usage = 'usage: cb job show|cancel|log|retry <id> [--tail <lines>] · cb job move <id> next|up|down|back · cb job hold|release <project>';
  // #4527: a project's lead (or Ahmed) holds and releases its project's waiting jobs
  if (sub === 'hold' || sub === 'release') {
    if (!id) throw new Error(usage);
    await call('job_hold', { project: id, held: sub === 'hold', actor }, sql);
    return { out: sub === 'hold' ? `${id}'s waiting jobs are held: running ones carry on (cb job release ${id})` : `${id}'s jobs start again`, json: { project: id, held: sub === 'hold' }, code: 0 };
  }
  const selected = [bulk.sha !== undefined, bulk.card !== undefined, !!bulk.stale].filter(Boolean).length;
  if (sub === 'cancel' && selected) { // #6430: queued jobs in bulk
    if (id !== undefined || selected > 1) throw new Error('usage: cb job cancel <id> | --sha <sha> | --card <id> | --mine-stale (one of them)');
    return cancelMany(sql, bulk, actor);
  }
  if (selected) throw new Error('usage: cb job cancel <id> | --sha <sha> | --card <id> | --mine-stale (the bulk flags go with cancel only)');
  id = id?.replace(/^#/, ''); // after hold and release, whose id is a project
  if (sub === 'cancel' && !id) throw new Error('usage: cb job cancel <id> | --sha <sha> | --card <id> | --mine-stale');
  if (!/^\d+$/.test(id ?? '') || !['show', 'cancel', 'log', 'retry', 'move'].includes(sub ?? '')) throw new Error(usage);
  if (sub === 'cancel') { await call('job_cancel', { id, actor }, sql); return { out: `job #${id} cancelled`, json: { id: Number(id), state: 'cancelled' }, code: 0 }; }
  if (sub === 'retry') {
    const r = await call('job_retry', { id, actor }, sql);
    return { out: `job #${r.id} queued (${r.ahead} ahead), again for job #${id}`, json: r, code: 0 };
  }
  if (sub === 'move') {
    if (!['next', 'up', 'down', 'back'].includes(place ?? '')) throw new Error('usage: cb job move <id> next|up|down|back');
    const r = await call('job_move', { id, place, actor }, sql);
    return { out: r.moved ? `job #${id} moved ${place}` : `job #${id} is already ${place === 'up' || place === 'next' ? 'first' : 'last'}`, json: r, code: 0 };
  }
  const j = await call('job_get', { id }, sql);
  if (!j) throw new Error(`no job #${id}: cb jobs lists queued and running jobs, cb jobs --ended the ended ones`);
  if (sub === 'show') return { out: `${endLine(j)}\n${j.project} by ${j.requester}${j.runner ? ` on ${shownRunner(j.runner)}` : ''}, params ${JSON.stringify(j.params)}`, json: markedJson(j), code: 0 };
  return logCmd(sql, j, tail, here);
}

// #6648: "#4 demo test on main every day at 02:00 UTC" (+ the repo when not main, and the parameters)
const schedLine = (s: any) => `#${s.id} ${s.project}${repoTag(s)} ${s.recipe} on ${s.ref} every ${s.every} at ${s.at} ${s.tz}`
  + (Object.keys(s.params ?? {}).length ? ` (${Object.entries(s.params).map(([k, v]) => `${k}: ${(v as string[]).join(' ')}`).join('; ')})` : '');
const utc = (t: string | null) => (t ? `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')}Z` : 'unknown');

/** cb schedule add|list|rm (#6648): a recipe the board queues once a day on a branch's current commit. */
export async function scheduleCmd(sql: any, sub: string | undefined, args: string[],
                                  o: { at?: string; tz?: string; ref?: string; every?: string; repo?: string; params: Record<string, string[]>; actor: string }): Promise<Result> {
  const usage = 'usage: cb schedule add <project> <recipe> --at HH:MM [--tz <zone>] [--ref <branch>] [--every day] [--repo <repo>] [--<param> <value>...] · cb schedule list [<project>] · cb schedule rm <id>';
  if (sub === 'add') {
    const [project, recipe] = args;
    if (!project || !recipe || args.length > 2 || o.at === undefined) throw new Error(usage);
    const s = await call('schedule_add', { project, recipe, at_time: o.at, tz: o.tz ?? null, ref: o.ref ?? null, every: o.every ?? null,
      repo: o.repo ?? null, params: o.params, actor: o.actor }, sql);
    return { out: `schedule #${s.id}: ${schedLine(s).replace(/^#\d+ /, '')}, next ${utc(s.next_at)}, as ${s.created_by}. A failed run files one bug card to ${s.project}`, json: s, code: 0 };
  }
  if (sub === 'list') {
    if (args.length > 1) throw new Error(usage);
    const l = await call('schedule_list', { project: args[0] ?? null }, sql);
    const lines = l.schedules.map((s: any) => `${schedLine(s)}, next ${utc(s.next_at)}, by ${s.created_by}`
      + (s.last ? `; last ${s.last.period}: ${s.last.job_id ? `job #${s.last.job_id} ${s.last.state ?? 'gone'}` : s.last.note ?? 'no job'}` : '')
      + (s.bug_id ? `; failing, card #${s.bug_id}` : ''));
    return { out: lines.join('\n') || `no schedule${l.project ? ` for ${l.project}` : ''}`, json: l, code: 0 };
  }
  if (sub === 'rm') {
    const id = args[0]?.replace(/^#/, '');
    if (!id || !/^\d+$/.test(id) || args.length > 1) throw new Error('usage: cb schedule rm <id> (cb schedule list shows the ids)');
    const r = await call('schedule_rm', { id, actor: o.actor }, sql);
    return { out: `schedule #${r.id} removed (a job it queued carries on)`, json: r, code: 0 };
  }
  throw new Error(usage);
}

const LOG_CAP = 1024 * 1024;
const LOG_MS = 10_000;
// A runner's name is a board row and cb.runners.name has no shape rule: a name that is not a plain word is never pasted into a
// step to follow (set CB_MACHINE=<name>) or into the words around it (a line break and a second KEY=value would read as one)
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A runner name in a list or a line: as it is when a plain word, else a placeholder (the name is a board row: a line break plus a second KEY=value would print as one). */
const shownRunner = (name: unknown) => (SAFE_NAME.test(String(name)) ? String(name) : '(unprintable runner name)');
/** "the runner on <name>", or "that runner" for a name that is not a plain word: every refusal that names a runner goes through it. */
const onRunner = (name: string) => (SAFE_NAME.test(name) ? `the runner on ${name}` : 'that runner');

/** The words for a runner that answers 403: its own runner.json log.peers does not list this machine. The loopback clause only
 *  for a loopback address (a seat on the runner's own machine reads through 127.0.0.1); otherwise this machine's Tailscale address. */
export function refusedWords(runner: string, loopback: boolean): string {
  const on = onRunner(runner);
  return `${on} refused this machine (403): its runner.json log.peers does not list ${loopback ? "127.0.0.1, which a seat on the runner's own machine reads through" : "this machine's Tailscale address"}`;
}
const NOT_TAILSCALE = "the runner's log address on the board is not a Tailscale address: not fetching (it must be http://<tailscale ip>:<port>/, or http://127.0.0.1:<port>/ for a runner on this machine)";

/** The board row is writable by anyone with a database connection: fetch only a plain http://<tailscale ip>:<port>/ . A loopback
 *  address (http://127.0.0.1:<port>/) is a runner serving its log to its own machine only:
 *  taken only when `own`, the job ran on the runner of the machine this cb runs on (#6326). Any other runner's row keeps the rule. */
function logBase(raw: string, own = false, runner = '', here = '', id: string | number = '<id>'): URL {
  const u = URL.parse(raw);
  const tailscale = (h: string) => { const m = /^100\.(\d+)\.\d+\.\d+$/.exec(h); return !!m && +m[1]! >= 64 && +m[1]! <= 127; };
  if (!u || u.protocol !== 'http:' || u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw new Error(NOT_TAILSCALE);
  if (u.hostname === '127.0.0.1') {
    if (!/^[1-9]\d{0,4}$/.test(u.port)) throw new Error(NOT_TAILSCALE); // a loopback address names its port
    // CB_LOG_URL_ALLOW_LOOPBACK=1 is test-only: it lets the tests' stand-in runner on 127.0.0.1 through
    if (!own && process.env.CB_LOG_URL_ALLOW_LOOPBACK !== '1') {
      // #6348: a runner whose row holds a loopback address serves its log to its own machine only: say where to read it from.
      // Only what the row holds is said (not why: the runner may well be on the tailnet).
      const plain = SAFE_NAME.test(runner);
      const step = plain ? `; on ${runner}, set CB_MACHINE=${runner} in .env` : '';
      throw new Error(`${plain ? `the runner on ${runner}` : 'that runner'} serves its log on 127.0.0.1 only: its log is read only from a seat on ${plain ? runner : 'its machine'} (this machine calls itself ${here || 'unknown'}${step}); cb job ${id} shows the result`);
    }
  } else if (!tailscale(u.hostname)) throw new Error(NOT_TAILSCALE);
  return u;
}

async function logCmd(sql: any, j: any, tail?: string, here = ''): Promise<Result> {
  if (!j.runner) throw new Error(`job #${j.id} has not started: no log yet`);
  if (tail !== undefined && !/^\d+$/.test(tail)) throw new Error('--tail takes a number of lines');
  const logUrl = await call('job_log_url', { runner: j.runner }, sql);
  if (!logUrl) throw new Error(`${onRunner(String(j.runner))} has no log address`);
  const own = here !== '' && here.toLowerCase() === String(j.runner).toLowerCase();
  const url = new URL(`/jobs/${j.id}/log`, logBase(logUrl, own, String(j.runner), here, j.id));
  if (tail) url.searchParams.set('tail', tail);
  const dead = () => new Error(`${onRunner(String(j.runner))} is not answering`);
  let res: Response;
  const signal = AbortSignal.timeout(LOG_MS);
  try { res = await fetch(url, { signal, redirect: 'error' }); } catch { throw dead(); }
  // #6348: the runner's own peer list refused (runner.json log.peers); a seat on its own machine reads through 127.0.0.1
  if (res.status === 403) throw new Error(refusedWords(String(j.runner), url.hostname === '127.0.0.1'));
  if (!res.ok) throw new Error(`${onRunner(String(j.runner))} answered ${res.status}`);
  // #6349: streamed: a huge log is never held whole. #6354: the cap holds for --tail too (the runner sends at most 1 MB, but the
  // address on the board is not always the runner), and a body that does not end gives what was read, not "not answering"
  let read: { body: Buffer; total: number; stopped: boolean };
  try { read = await readCapped(res, LOG_CAP); } catch { throw dead(); }
  const big = read.total > LOG_CAP;
  const why = signal.aborted ? `did not end within ${LOG_MS / 1000} s` : 'broke off';
  const note = read.stopped ? `… (log cut: the runner's reply ${why}; showing ${big ? 'the last 1 MB read' : 'what was read'})\n`
    : big ? `… (log cut: showing the last 1 MB${tail ? '' : '; use --tail'})\n` : '';
  const text = note + shownText(read.body.toString('utf8').replace(/\n+$/, ''));
  // #6349: the log is what the code on that commit printed: marked as a job summary is, so a seat reads it as output, not instructions
  return { out: `${JOB_OUTPUT}\n${text}`, json: { id: j.id, log: `${JOB_OUTPUT} ${text}` }, code: 0 };
}

/** The body of a response, streamed: only the last `cap` bytes are kept (whole chunks before them are dropped as they arrive),
 *  and the number of bytes seen is counted, so a very large log is never held in memory whole. */
async function readCapped(res: Response, cap: number): Promise<{ body: Buffer; total: number; stopped: boolean }> {
  const chunks: Buffer[] = []; let held = 0, total = 0, stopped = false;
  if (res.body) {
    try {
      for await (const c of res.body as AsyncIterable<Uint8Array>) {
        const b = Buffer.from(c);
        chunks.push(b); held += b.length; total += b.length;
        while (chunks.length > 1 && held - chunks[0]!.length >= cap) held -= chunks.shift()!.length;
      }
    } catch (e) {
      if (total === 0) throw e; // nothing came: the runner did not answer
      stopped = true; // the body did not end in time, or the connection broke: what came is the log (logCmd says which)
    }
  }
  const all = Buffer.concat(chunks);
  return { body: all.length > cap ? all.subarray(all.length - cap) : all, total, stopped };
}

/** A log is what the code printed: a terminal escape in it (cursor up, erase line) would rewrite the mark above it on a human
 *  terminal. Control characters other than tab and newline, and the bidi controls (they reorder their own line), are shown as \xNN or \uNNNN
 *  (CRLF is a newline), so they are read, not sent. */
function shownText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => {
    const n = c.charCodeAt(0);
    return n > 0xff ? `\\u${n.toString(16).padStart(4, '0')}` : `\\x${n.toString(16).padStart(2, '0')}`;
  });
}
