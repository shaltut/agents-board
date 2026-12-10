// The Runners page (#4527): what /api/runners (cb.runner_queue) returns, and every word the page shows for it. Plain
// words only: no state names, reason keys, exit codes or lane numbers reach the reader. No React: test/runners-web.test.ts
// runs it in node.

export type JobState = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'cancelled'
export type Why =
  | { reason: 'next' } | { reason: 'no_runner' }
  | { reason: 'project'; state: 'disabled' | 'archived'; words: string } // the board's own sentence (cb._state_words)
  | { reason: 'slot' | 'lane'; busy: number; of: number }
  | { reason: 'held'; by: string; at: string }
  | { reason: 'paused' | 'draining'; runner: string; by: string | null; at: string | null }
  | { reason: 'down'; runner: string; since: string | null }
  | { reason: 'memory'; runner: string; free_mb: number; min_mb: number } // #6673: the runner starts no DB job under its minimum
  | { reason: 'docker'; runner: string; since: string | null } // #6745: the runner's Docker engine is not answering
export interface Job {
  id: number; project: string; repo: string; recipe: string; params: Record<string, string[]>; sha: string; requester: string
  task_id: number | null; state: JobState; summary: string | null; runner: string | null; retry_of: number | null
  pr?: number | null; ref?: string | null // a pull request job (cb run --pr); a branch job (a schedule, #6648)
  created_at: string; started_at: string | null; finished_at: string | null
  db?: boolean; place?: number; why?: Why; nothing_ran?: boolean
}
export interface Runner {
  name: string; last_seen: string | null; started_at: string | null; alive: boolean
  mode: 'on' | 'paused' | 'draining'; mode_by: string | null; mode_at: string | null
  local_draining?: boolean
  slots: number | null; db_lanes: number | null // reported by the runner at start; null = not reported yet
  slots_set: number | null; lanes_set: number | null; set_by: string | null; set_at: string | null // Ahmed's setting
  stack_gap_set?: number | null // #6881: Ahmed's seconds between two database stack starts; null = the runner's 30; read at its start
  setting_refused?: boolean // the runner could not use that setting at its last start and kept its own file's counts
  busy: number; busy_db: number; cap: number | null; lanes: number | null
  db_held_free_mb?: number | null; db_held_min_mb?: number | null // #6673: no DB job starts while free memory is under the minimum
  docker_down_at?: string | null // #6745: since when its Docker engine has not answered; it claims no database job meanwhile
}
export interface Queue {
  now: string; project: string | null; hours: number; supervisor: boolean
  runners: Runner[]; holds: { project: string; held_by: string; held_at: string }[]
  counts: { waiting: number; running: number; waiting_here: number; running_here: number; passed_hour: number; failed_hour: number }
  running: Job[]; waiting: Job[]; finished: Job[]
  schedules?: Schedule[] // #6676: a board from before schedules sends none
}
/** A schedule (#6648) as cb._schedule_json gives it: a recipe queued once a day on a branch. */
export interface Schedule {
  id: number; project: string; repo: string; recipe: string; params: Record<string, string[]>; ref: string
  at: string; tz: string; every: 'day'; created_by: string; created_at: string; bug_id: number | null; next_at: string | null
  last: { period: string; job_id: number | null; state: JobState | null; note: string | null } | null
}

const ZEROS = /^0+$/
/** What a job runs, on its row: a commit, a pull request, or a branch and (once the runner read it) the commit it ran (#6676). */
export function commitLabel(j: Pick<Job, 'sha'> & { pr?: number | null; ref?: string | null }): string {
  if (j.pr) return `PR #${j.pr}`
  if (j.ref) return ZEROS.test(j.sha) ? `${j.ref} (its commit is read when it starts)` : `${j.ref} at ${j.sha.slice(0, 12)}`
  return j.sha.slice(0, 7)
}

/** "Every day at 02:00 Asia/Riyadh, on main" */
export const scheduleWhen = (s: Pick<Schedule, 'at' | 'tz' | 'ref'>) => `Every day at ${s.at} ${s.tz}, on ${s.ref}`

/** The schedule's last day: the job it queued and where that stands, or why none was queued. */
export function scheduleLast(s: Pick<Schedule, 'last'>): string {
  const l = s.last
  if (!l) return 'Not run yet'
  if (l.job_id == null) return `Last run ${l.period}: no job${l.note ? ` (${l.note})` : ''}`
  return `Last run ${l.period}: job #${l.job_id}${l.state ? `, ${STATE_WORDS[l.state].toLowerCase()}` : ''}`
}

/** Recipe names are what sessions type (cb run <recipe>); the common ones get a plain label, any other shows as the
 *  command word itself. */
const RECIPES: Record<string, string> = {
  test: 'Tests', vitest: 'Tests', itest: 'Database tests', check: 'Type check', typecheck: 'Type check', tsc: 'Type check',
  lint: 'Lint', build: 'Build', e2e: 'Browser tests', format: 'Format check',
}
export const recipeLabel = (recipe: string): { text: string; command: boolean } =>
  RECIPES[recipe] ? { text: RECIPES[recipe]!, command: false } : { text: `cb run ${recipe}`, command: true }

export const STATE_WORDS: Record<JobState, string> = {
  queued: 'Waiting', running: 'Running', passed: 'Passed', failed: 'Failed', error: 'Could not run', cancelled: 'Stopped',
}

/** A person or session, as the page names them. */
export const who = (actor: string | null | undefined) =>
  !actor ? 'someone' : actor === 'ahmed' ? 'Ahmed' : actor === 'runner' ? 'the runner' : actor

// Summaries the board and the runner write themselves (cli/runner-job.ts, cli/summary.ts, cli/recipes.ts, cb.job_cancel and
// friends), in the reader's words, each only on the state it is written with (#6730): a passed job's summary is its own output,
// whatever it says. Anything else is the job's own output, shown apart and never as the board's words. rest: the group, if any,
// that holds job output after the board's phrase (shown apart as output).
const KNOWN: [JobState, RegExp, (m: RegExpExecArray) => string, number?][] = [
  ['cancelled', /^cancelled by (.+)$/, (m) => `Stopped by ${who(m[1])}.`],
  ['cancelled', /^cancelled: the project was archived$/, () => 'Stopped because the project was archived.'],
  ['error', /^error: push it first$|^error: not on a branch of origin$/, () => 'The commit is not on GitHub yet. Push it, then run again.'],
  ['error', /^error: could not fetch from origin$/, () => 'Could not download the code.'],
  // #6697: cli/summary.ts nothingRan, its three phrases exactly; the counts or last lines after them are the job's output
  ['failed', /^nothing ran: (all \d+ skipped \(a test that needs a database or a setting skips without it: does this recipe provide it\?\)\.|no test file was found \(check the file names and the recipe's folder\)\.|no test ran\.)(?: (.*))?$/s,
    (m) => `Nothing ran: ${m[1]}`, 2],
  ['error', /^error: runner restarted$/, () => 'Stopped because the runner restarted. Run it again.'],
  ['error', /^error: timed out after (\d+) min$/, (m) => `Took longer than ${m[1]} minutes and was stopped.`],
  ['error', /^error: Docker is not running on the runner machine\./, () => 'Docker was not running on the runner machine. Start it there, then run the job again.'], // #6745
  ['error', /^error: Docker is not running$/, () => 'Docker was not running on the runner machine.'],
  ['error', /^error: not in the repo at \S+: (.+?)(?: \(paths are relative.*)?$/s, (m) => `A file it was asked to run is not in that commit: ${m[1]}`],
  ['error', /^error: bad parameter (\S+): /, (m) => `A value given for ${m[1]} is not allowed.`],
  ['error', /^error: could not start (\S+)$/, (m) => `Could not start ${m[1]} on the runner machine.`],
  ['error', /^error: the runner lost the board connection/, () => 'The runner lost its link to the board while starting it.'],
  ['error', /^error: a DB job got no DB lane$|^error: bad job row|^error: runner fault/, () => 'The runner could not start it. Its log on the PC says why.'],
  ['error', /^error: no branch (\S+) on origin$/, (m) => `The branch ${m[1]} is not on GitHub, so there was nothing to run.`], // #6676: a scheduled job's branch
]

// The two merge descriptions prepended by runJob and mergeOnMain.
const PR_NOTE = /^PR #\d+ merge [a-f0-9]{40} = base [a-f0-9]{40} \+ head [a-f0-9]{40} \(the head merged on origin\/(?:main|master) by the runner\)(?: \(the PR head moved since it was queued at [a-f0-9]{7,40}\))?\. /
const TRAIN_NOTE = /^train PR #\d+(?:, #\d+)+ on (?:main|master) [a-f0-9]{12}: merge [a-f0-9]{12} \(heads #\d+ [a-f0-9]{12}(?:, #\d+ [a-f0-9]{12})+\)\. /

/** One ended or running job's result: the board's own words (said), and the job's output to show apart (output). */
export function result(j: Pick<Job, 'state' | 'summary' | 'nothing_ran'>): { said: string; output: string | null } {
  const s = (j.summary ?? '').trim()
  const note = j.state === 'failed' && j.nothing_ran ? (PR_NOTE.exec(s) ?? TRAIN_NOTE.exec(s))?.[0] ?? '' : ''
  for (const [state, re, words, rest] of KNOWN) {
    if (state !== j.state || (state === 'failed' && !j.nothing_ran)) continue
    const m = re.exec(s.slice(note.length))
    if (m) return { said: note + words(m), output: (rest !== undefined && m[rest]?.trim()) || null }
  }
  const said = j.state === 'error' ? 'Could not run.' : STATE_WORDS[j.state] + '.'
  return { said, output: s && j.state !== 'cancelled' ? s : null }
}

/** Why a waiting job has not started, in words. */
export function waitWords(why: Why | undefined, at: (iso: string) => string = clockOf): string {
  if (!why) return 'Waiting'
  switch (why.reason) {
    case 'next': return 'Starts next'
    case 'project': return why.words || 'Waiting'
    case 'no_runner': return 'No runner offers this check now'
    case 'held': return `This project's jobs are held by ${who(why.by)}`
    case 'down': return 'The runner is not answering'
    case 'docker': return `Waiting for Docker on the runner machine${why.since ? ` (not answering since ${at(why.since)})` : ''}`
    case 'paused': return `The runner is paused${why.by ? ` by ${who(why.by)}` : ''}${why.at ? ` since ${at(why.at)}` : ''}`
    case 'draining': return 'The runner is finishing its jobs before a restart'
    case 'lane': return `Waiting for a database lane (${why.busy} of ${why.of} busy)`
    case 'slot': return `Starts when a slot frees (${why.busy} of ${why.of} busy)`
    case 'memory': return `Waiting for free memory on ${why.runner} (${gb(why.free_mb)} GB free; database jobs start there from ${gb(why.min_mb)} GB)`
    default: return 'Waiting'
  }
}

/** 16384 → "16", 9830 → "9.6" (as cli/free-memory.ts writes it) */
export const gb = (mb: number) => (mb / 1024).toFixed(1).replace(/\.0$/, '')

export const clockOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })

/** The runner card's first line. */
export function modeWords(r: Runner, at: (iso: string) => string = clockOf): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  if (!r.alive) return { text: r.last_seen ? `Not answering since ${at(r.last_seen)}` : 'Not answering', tone: 'bad' }
  if (r.mode === 'paused') return { text: `Paused${r.mode_by ? ` by ${who(r.mode_by)}` : ''}${r.mode_at ? ` at ${at(r.mode_at)}` : ''}: takes no new jobs`, tone: 'warn' }
  if (r.mode === 'draining') return r.busy
    ? { text: `Finishing ${r.busy} ${r.busy === 1 ? 'job' : 'jobs'} before a restart: takes no new jobs`, tone: 'warn' }
    : { text: 'Ready to restart: nothing is running', tone: 'ok' }
  return { text: 'Taking jobs', tone: 'ok' }
}

/** #6745: the card's line while the runner's Docker engine is not answering (null: it answers, or the runner itself is not answering). */
export function dockerWords(r: Runner, at: (iso: string) => string = clockOf): string | null {
  if (!r.alive || !r.docker_down_at) return null
  return `Database jobs paused: Docker is not answering on this machine since ${at(r.docker_down_at)}. Other jobs still run; database jobs start again when Docker answers`
}

/** "7 of 10 in use", and what Ahmed's setting changes: a lower one applies now, a higher one when the runner restarts.
 *  refused: the runner started after the setting and could not use it (its file cannot take it), so a restart will not
 *  help either: the page says so instead of promising one. */
export function capacity(busy: number, reported: number | null, set: number | null, noun: 'slot' | 'lane', refused = false) {
  const of = reported == null ? set : set == null ? reported : Math.min(reported, set)
  const used = of == null ? `${busy} in use (the runner has not reported how many it has)` : `${busy} of ${of} in use`
  let plan: string | null = null
  if (refused && set != null && reported != null && set > reported) plan = `Set to ${set}, but the runner could not use this setting and kept ${reported} from its own file. Its log on the PC says why`
  else if (set != null && reported != null && set > reported) plan = `Set to ${set}: takes effect when the runner restarts`
  else if (set != null && reported != null && set < reported) plan = `Set to ${set} on the board (the runner has ${reported})`
  else if (set != null && reported == null) plan = `Set to ${set} on the board`
  if (of != null && busy > of) plan = `${plan ? plan + '. ' : ''}No new ${noun === 'slot' ? 'jobs start' : 'database jobs start'} until ${busy - of} ${busy - of === 1 ? 'finishes' : 'finish'}`
  return { used, of, plan }
}

/** 48 s · 4 min 12 s · 1 h 3 min */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`
  return `${Math.floor(s / 3600)} h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)} min` : ''}`
}

/** The log stays on the PC (Q2981): the page offers the command, only for a job that started (no log before). */
export const logCommand = (j: Pick<Job, 'id' | 'started_at'>) => j.started_at ? `cb job log ${j.id} --tail 80` : null

/** A recipe parameter's name in words (runner.json names them; files, ws and app are the usual ones). */
const PARAM_WORDS: Record<string, string> = {
  files: 'Files', file: 'File', ws: 'Workspaces', workspace: 'Workspace', workspaces: 'Workspaces', app: 'App', apps: 'Apps',
  pkg: 'Package', package: 'Package', dir: 'Folder', grep: 'Tests named', filter: 'Only', project: 'Project', args: 'Options',
}
export function paramWord(k: string): string {
  const known = PARAM_WORDS[k.toLowerCase()]
  if (known) return known
  const words = k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return words ? words[0]!.toUpperCase() + words.slice(1) : 'Other'
}

/** "Files: a.test.ts, b.test.ts" for a job's parameters; long lists cut. */
export function paramsLine(params: Record<string, string[]> | null | undefined, max = 3): string {
  return Object.entries(params ?? {}).filter(([, v]) => Array.isArray(v) && v.length)
    .map(([k, v]) => `${paramWord(k)}: ${v.slice(0, max).join(', ')}${v.length > max ? ` and ${v.length - max} more` : ''}`).join(' · ')
}

/** The finished list's filter. */
export type Finished = 'all' | 'failed' | 'error' | 'cancelled'
export const FINISHED_FILTERS: { key: Finished; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'failed', label: 'Failed' }, { key: 'error', label: 'Could not run' }, { key: 'cancelled', label: 'Stopped' },
]
export const finishedOf = (jobs: Job[], f: Finished) => f === 'all' ? jobs : jobs.filter((j) => j.state === f)

/** A refused action, in words for the page: the board's own sentence when it is one of the queue's refusals, never a
 *  raw database or network error. */
export function actionError(e: unknown): string {
  const m = e instanceof Error ? e.message : ''
  if (/^(only (Ahmed|the requester)|Only Ahmed)/.test(m)) return m.replace(/\s*\(.*$/, '')
  if (/already waiting or running as job #\d+$/.test(m)) return `The same check is already waiting or running (job #${/#(\d+)$/.exec(m)![1]}).`
  if (/not waiting any more|already ended|has not ended/.test(m)) return 'That job has moved on since the page loaded. The list is up to date now.'
  if (/^no schedule #\d+/.test(m)) return 'That schedule is already gone. The list is up to date now.'
  if (/^no recipe /.test(m)) return 'No runner offers that check any more, so it cannot run again.'
  if (/^no runner is live /.test(m)) return 'No runner can take this check right now, so it was not queued. Resume or start the runner first.'
  if (/^no live runner offers /.test(m)) return 'No live runner offers this check, so it was not queued. Resume or start the runner that offers it.'
  if (/must be 1 to (64|9)|cannot be more than slots/.test(m)) return m.charAt(0).toUpperCase() + m.slice(1) + '.'
  return 'That did not go through. Try again in a moment.'
}
