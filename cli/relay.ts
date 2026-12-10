// Board → session push: one relay per seat (machine + pane), whatever agent runs there; its files are keyed on
// seatKey(machine, pane). It watches the board (Postgres LISTEN, or the worker API's event stream: cli/relay-board.ts)
// and writes into the agent's inbox through the agent's
// adapter (cli/agents/): answers to the session's questions, and changes other people make to its tasks. An idle
// session gets a new turn; a busy one reads it between tool calls.
// A non-Claude seat's prestart starts it once the seat checks ready (#4610, kit/seat/prestart.*). Claude Code starts it from its SessionStart hook (this file without --child, or hooks/claude-endpoint.mjs) and hands
// its inbox ($CLAUDE_CODE_MESSAGING_SOCKET and _TOKEN) over in an endpoint file (cli/agents/claude.ts), so the relay
// needs no Claude in its env, and a new Claude in the same pane is served by the same relay.
// It stops when the adapter says the agent is gone: from the first dead reading no heartbeat (cb.inbox) and no
// delivery, so the seat ages out in 90 s; it exits on the second dead reading in a row of its 2 s watchdog, so one
// blip (on macOS a connect is also refused while a listener's accept queue is full) never ends a healthy relay. So an
// agent that accepts no connection for minutes (stopped with Ctrl+Z, held in a debugger) counts as dead.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { machine } from '../server/db.ts';
import { seatKey, seatLockHolder, serveBridge } from './bridge.ts';
import { call } from './board.ts';
import { reportHost } from './host.ts';
import { followStream, nextRead, openRelayBoard, ownSeatName, pingVouch, busyGate, refusedWords, restartFor } from './relay-board.ts';
import { chooseTransport, type Transport } from './transport.ts';
import { backWhy, reaskHint } from './help.ts';
import { getAdapter } from './agents/index.ts';
import { HERDR_NAMED, herdrNameForPane, nameForUnnamed, namelessDead, kindMismatchWords, readRunningModel, unnamedAgentInPane, watchdogStep, type Watch } from './relay-seat.ts';
import { launcherPane, locateSeat, paneNow, readWhere, recordMove, writeWhere, PANE_GONE_WHY } from './pane-follow.ts';
import { herdrName, realRun } from './squad-up.ts';
import { asAgentSource, clearRefusal, refusalWords, tellRefusal, type AgentSource } from './relay-refusal.ts';
import { watchCrashes } from './relay-crash.ts';
import { clearClaudeEndpoint, probeSocket, readClaudeEndpoint, relaunchEnv, socketExists, writeClaudeEndpoint } from './agents/claude.ts';
import type { SeatHandle } from './agents/types.ts';
import { offerSettled, type Work } from './settle.ts';
import { HOLD_MS, INBOX_MAX_LINES, SETTLE_WINDOW_MS, holdStep, keepLines, type HoldClock } from './notice-hold.ts';
import { noticeForProject, noticeWake } from './notice-wake.ts';
import { copyCount, readCopies, sortOrphans, sweepHeld, writeCopies, type HeldCopy } from './held-copy.ts';
import { replyHint } from './reply-hint.ts';
import { startedAs } from './started-as.ts';
import { codeSha } from './release.ts';
import { writeFault } from '../kit/fault-line.mjs';
import { readReceipt, writeReceipt, RECEIPT_RETRY_MS, type DeliveryReceipt, type ReceiptMark } from './relay-receipt.ts';
import { isNetworkError } from './survive.ts';
import { relayLoadGate } from './relay-reload.ts';
import { startDetached } from './detach.ts';
import { cooperativeRestart, restartRequested, restartAgent, clearRestart, declineRestart, RESTART_GRACE_MS } from './relay-restart.ts';

// Both a session-hook launch and a restarted child can inherit the agent's Linux OOM adjustment.
if (process.platform === 'linux') {
  const score = '/proc/self/oom_score_adj';
  try {
    if (readFileSync(score, 'utf8').trim() === '500') writeFileSync(score, '0');
  } catch (e) {
    process.stderr.write(`relay: could not reset the Linux OOM adjustment (${(e as NodeJS.ErrnoException).code})\n`);
  }
}

// the path this relay was started with: a release flip (cb update) changes what it points at (started-as.ts)
const SELF = startedAs(process.argv[1], import.meta.filename);
const HERE = dirname(SELF);

const flag = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const SOCKET = process.env.CLAUDE_CODE_MESSAGING_SOCKET || '';
const TOKEN = process.env.CLAUDE_CODE_MESSAGING_TOKEN || '';
// --pane/--agent from a launcher or a restart; a Stage A relay restarting into this code passes --child alone
const ENV_PANE = flag('--pane') || process.env.HERDR_PANE_ID || '';
if (!ENV_PANE) process.exit(0); // not a herdr pane: no seat to push to
// #6651: the installed SessionStart hook runs this file with no --pane, and HERDR_PANE_ID may be another agent's pane (a shell
// that inherited it): the pane this agent's process runs in (launcherPane), or nothing served when the env pane is plainly
// another's. A launcher (cb relay, a prestart) and every relaunch pass --pane: already decided.
const PANE = flag('--pane') || process.argv.includes('--child') ? ENV_PANE : (() => {
  const kind = flag('--agent') || process.env.CB_AGENT || 'claude';
  let self = null;
  try { self = getAdapter(kind).selfInPane?.(process.env) ?? null; } catch {} // an unknown agent: refused below, by name
  return launcherPane({ pane: ENV_PANE, kind, self, run: realRun }) ?? process.exit(0);
})();

const M = machine();
const key = seatKey(M, PANE);
const LOCK = join(tmpdir(), `cb-relay-${key}.pid`);
const LOG = join(tmpdir(), `cb-relay-${key}.log`);
const HELD = join(tmpdir(), `cb-relay-${key}.held`); // #4630: the held copy, for the next relay in this pane
const RECEIPT = join(tmpdir(), `cb-relay-${key}.receipt`);
const RESTART = join(tmpdir(), `cb-relay-${key}.restart`);
const STARTED_AT = Date.now();
const log = (m: string) => { try { appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch {} };

const AGENT = flag('--agent') || process.env.CB_AGENT || 'claude';
// #6212: which input gave it, for the refusal's words; the detached child that tells the board is passed it
// --agent-source comes from the launcher's argv: only the two known sources count, anything else is no source (old words)
const GIVEN_SOURCE = flag('--agent-source');
const SOURCE: AgentSource | undefined = GIVEN_SOURCE !== undefined ? asAgentSource(GIVEN_SOURCE)
  : flag('--agent') ? '--agent' : process.env.CB_AGENT ? 'CB_AGENT' : undefined;
// always passed on: a child told nothing would read the --agent the launcher gives it as the source
const SOURCE_ARGS = ['--agent-source', SOURCE ?? 'none'];
// an agent this relay cannot serve (no adapter, not installed, its MCP gate shut here): never served as Claude. #4429: the
// seat's project hears it on the board once (relay-refusal.ts), from a detached --child: the installed SessionStart hook
// runs this file itself as the launcher, and a hook never waits on the board or fails its session. So the launcher
// returns at once: exit 0 when no --agent was given (the hook), 1 for an explicit --agent (cb relay waits on it).
const MEMO = join(tmpdir(), `cb-relay-${key}.refused`);
const refused = refusalWords(AGENT, { source: SOURCE });
// #6212: a relay already serves this pane (a second start from the seat's own shell, a hook): the seat is reachable, so the
// project is not told it is not, no child is started for it, and no memo is taken: the seat's next real refusal is still news
const serving = refused ? seatLockHolder(LOCK) : 0;
const servedWords = `nobody told: a relay already serves this pane (pid ${serving})`;
if (refused && serving && !process.argv.includes('--child')) {
  log(`not started: ${refused}`);
  log(servedWords);
  process.exit(flag('--agent') ? 1 : 0);
}
if (refused && !process.argv.includes('--child')) {
  // #5799: cb relay may run inside an agent tool's job that would end this child with the command: start it outside
  if (flag('--agent')) {
    // #5846: the child that tells the board did not start (or may end with the command): the log cb relay names says so
    const r = startDetached(process.execPath, [SELF, '--child', '--pane', PANE, '--agent', AGENT, ...SOURCE_ARGS], relaunchEnv(process.env));
    const why = r.refused ?? r.failed ?? (r.unchecked && `it may end with this command: ${r.unchecked}`);
    if (why) log(`not started: ${refused}; the board was not told: ${why}`);
  } else spawn(process.execPath, [SELF, '--child', '--pane', PANE, '--agent', AGENT, ...SOURCE_ARGS],
    { detached: true, stdio: 'ignore', windowsHide: true, env: relaunchEnv(process.env) }).unref();
  process.exit(flag('--agent') ? 1 : 0);
}
if (refused) { // the detached child: at most about 9.5 s, waited on by nobody
  // the local log keeps the adapter's own text too (the MCP gate's names what to check); the board never gets it
  log(`not started: ${refused}${(() => { try { getAdapter(AGENT); return ''; } catch (e: any) { return ` (${e?.message})`; } })()}`);
  let own: ReturnType<typeof openRelayBoard> | undefined;
  const telling = async () => {
    if (serving) return servedWords; // one started alone as a child (no launcher checked), or a relay that came up meanwhile
    own = openRelayBoard(chooseTransport('machine'), { app: 'cb-relay/refused', code: 'relay-refused' });
    // #6798: the seat stops reading as live at once, and cb sessions says why (the same plain words, never the input's text).
    // Every refusal, not once a day as the tell below: it is the seat's state, not news. The lock is read again just before:
    // a relay started by hand while the board connected serves the seat, and is not marked down
    const late = seatLockHolder(LOCK);
    const marked = late ? `; the seat was not marked down: a relay serves it now (pid ${late})`
      : await call('relay_exit', { machine: M, pane: PANE, why: `refused: ${refused}` }, own.board)
        .then(() => '', (e: any) => `; the seat was not marked down (${e?.code ?? 'error'})`);
    return (await tellRefusal(own.board, { machine: M, pane: PANE }, refused, MEMO)) + marked;
  };
  const told = await Promise.race([telling().catch((e: any) => `nobody told: ${e?.code ?? 'error'}`),
    new Promise<string>((r) => setTimeout(r, 8000, 'nobody told: the board did not answer in 8 s').unref())]);
  log(told);
  const ended = own?.db ? own.db.end({ timeout: 1 }) : own?.api?.end();
  await Promise.race([Promise.resolve(ended).catch(() => {}), new Promise((r) => setTimeout(r, 1500).unref())]);
  process.exit(1);
}
const adapter = getAdapter(AGENT);
const claude = adapter.kind === 'claude';
const seat: SeatHandle = { machine: M, pane: PANE, agent: adapter.kind };

const lockPid = () => { try { return Number(readFileSync(LOCK, 'utf8')) || 0; } catch { return 0; } };
/** Keeps this relay's lock fresh: a lock counts as held only while touched in the last 15 s (bridge.ts seatLockHolder). */
const touch = () => { if (lockPid() !== process.pid) return; const now = new Date(); try { utimesSync(LOCK, now, now); } catch {} };
/** The adapter's answer; an unknown one counts as alive (it never stops a relay, never takes a seat). */
// #4610: codex and agy read liveness and deliver through herdr by the seat's agent name, which this relay learns from this
// machine's herdr by its pane (the relay runs where the seat runs). Until herdr lists an agent in the pane, it stays unset.
let unnamedFound = false, unnamedSaid = false, actorTried = false, kindSaid = false; // #6177: herdr lists the seat's agent with no name
/** #7507: herdr lists another kind of agent in this pane than the seat is bound with: the relay's log and a relay fault say so, once. */
const sayKindMismatch = (list: unknown, now?: string) => {
  if (kindSaid) return;
  const msg = kindMismatchWords(list, PANE, adapter.kind, seat.actor) ?? (now ? kindMismatchWords(list, now, adapter.kind, seat.actor) : null);
  if (!msg) return;
  kindSaid = true;
  log(msg);
  writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'AGENT_KIND_MISMATCH', msg, machine: M, pane: PANE, actor: seat.actor ?? null, agent: adapter.kind, release: codeNow()?.slice(0, 10), exit: 0 });
};
const learnHerdrName = () => {
  if (!HERDR_NAMED.has(adapter.kind) || seat.herdrName) return;
  try {
    const r = realRun(null, ['agent', 'list'], 10_000);
    if (r.status === 0) {
      const list = JSON.parse(r.stdout ?? '');
      seat.herdrName = herdrNameForPane(list, PANE, adapter.kind) ?? undefined;
      // #5612: a relay started under the id its pane had before herdr pane move: herdr still answers that id, with the new one
      if (!seat.herdrName) touch(); // the second herdr call: the lock stays fresh
      const now = seat.herdrName ? undefined : paneNow(realRun(null, ['pane', 'get', PANE], 10_000)).pane;
      if (now && now !== PANE) seat.herdrName = herdrNameForPane(list, now, adapter.kind) ?? undefined;
      // #6177: a codex typed by hand in the pane is listed with no name, and the name an earlier relay kept is no longer
      // answered: reading that one made a live agent look gone. Give the agent its seat's name instead (herdr agent rename).
      if (!seat.herdrName) {
        const at = [PANE, now].find((p) => p && unnamedAgentInPane(list, p, adapter.kind));
        unnamedFound = !!at;
        const want = at ? nameForUnnamed(list, readWhere(M, PANE).name, seat.actor ? herdrName(seat.actor) : undefined) : null;
        if (at && want) {
          touch(); // the rename is a herdr call too: the lock stays fresh
          const r = realRun(null, ['agent', 'rename', at, want], 10_000);
          if (r.status === 0) { seat.herdrName = want; log(`named the unnamed ${adapter.kind} agent in this pane ${want}`); }
          else if (!unnamedSaid) { unnamedSaid = true; log(`unnamed ${adapter.kind} agent in this pane: herdr agent rename ${want} failed (exit ${r.status})`); }
        } else if (!at && !kindSaid) { // #7507: no agent of this seat's kind, but another kind in the pane: the seat is bound as the wrong agent
          sayKindMismatch(list, now);
        } else if (at && !unnamedSaid && (seat.actor || actorTried)) { unnamedSaid = true; log(`unnamed ${adapter.kind} agent in this pane: no free herdr name for it (the seat's name is not known or is taken): herdr agent rename <pane> <name>`); }
      }
    }
  } catch {}
  // #5612: else the name an earlier relay of this seat kept (an id herdr no longer answers: it restarted since). Not when herdr
  // shows the agent with no name (#6177): that kept name is stale, and reading it says dead for a live agent
  const kept = readWhere(M, PANE);
  if (!unnamedFound) seat.herdrName ??= kept.name;
  if (!seat.herdrName) return;
  log(`herdr agent in this pane: ${seat.herdrName}`);
  if (kept.name !== seat.herdrName) try { writeWhere(M, PANE, { ...kept, name: seat.herdrName }); } catch (e: any) { log(`where file not written: ${e?.code ?? e}`); }
};
const aliveNow = async () => {
  learnHerdrName();
  // #6177 (review): an unnamed agent reads dead before any heartbeat tells the relay the seat's name (seat.actor comes from
  // cb.inbox), so with no kept name the relay could not name it. The board knows the pane's binding (cb iam): read it, a read
  // with no heartbeat, and try again.
  if (!seat.herdrName && unnamedFound && !seat.actor && !actorTried) {
    actorTried = true;
    try { const [b] = await call('session_binding', { machine: M, pane: PANE }, board); if (b?.actor) seat.actor = b.actor; } catch {}
    if (seat.actor) learnHerdrName();
  }
  if (namelessDead(adapter.kind, seat.herdrName)) return false; // review 98 I1: no name, no agent to reach
  try { return await adapter.isAlive(seat); } catch { return true; }
};
const relaunch = (pane = PANE, kind = adapter.kind) => spawn(process.execPath, [SELF, '--child', '--pane', pane, '--agent', kind],
  { detached: true, stdio: 'ignore', windowsHide: true, env: relaunchEnv(process.env) }).unref();
/** The env inbox answers: its socket is there (statSync, never a connect to a Windows pipe) and, on POSIX, accepts a
 *  connection (a killed Claude can leave its socket file behind, so a file is not enough). Same probe as isAlive. */
const envInboxAnswers = async () => socketExists(SOCKET) && (process.platform === 'win32' || await probeSocket(SOCKET));
/** Claude's endpoint file names a socket that is there. Never existsSync: a busy Windows pipe reads as missing. */
const liveEndpoint = () => { const ep = readClaudeEndpoint(M, PANE); return !!ep && socketExists(ep.socket); };
const handOver = () => {
  const pid = adapter.selfInPane?.(process.env)?.pid;
  // the error's code only: the token is in the file, never in the log
  try { writeClaudeEndpoint(M, PANE, { socket: SOCKET, token: TOKEN, pid, sessionId: process.env.CLAUDE_CODE_SESSION_ID }); return true; }
  catch (e: any) { log(`endpoint not written: ${e?.code ?? 'error'}`); return false; }
};
/** A SessionStart never takes the seat from a live agent on another socket: a nested `claude -p` in this pane gets no
 *  relay, and the session already here keeps its own. Same socket (a /clear, a resume) or a dead agent: it does. */
const mayTakeSeat = async () => { const ep = readClaudeEndpoint(M, PANE); return !ep || ep.socket === SOCKET || !(await aliveNow()); };

// #5799: cb relay (an explicit --agent) may run inside an agent tool's Windows job that ends every process it started
// when the command ends (agy's run_command): the relay starts outside that job, or not at all, saying why (exit 3), or
// starts unchecked when PowerShell could not answer (exit 4); cb relay turns both into the command to run from outside.
// The hook (no --agent) starts it as before: it must return at once.
function launch() {
  if (!flag('--agent')) { relaunch(); return; }
  // #6856: a relay already serves this pane: nothing to start, so no job refusal either
  const live = seatLockHolder(LOCK);
  if (live) { process.stderr.write(`relay already running (pid ${live}, live)\n`); process.exit(0); }
  const r = startDetached(process.execPath, [SELF, '--child', '--pane', PANE, '--agent', adapter.kind], relaunchEnv(process.env));
  if (r.refused) { log(`not started: ${r.refused}`); process.stderr.write(r.refused + '\n'); process.exit(3); }
  if (r.unchecked) { log(`start unchecked: ${r.unchecked}`); process.stderr.write(r.unchecked + '\n'); process.exit(4); }
  if (r.failed) { log(`not started: ${r.failed}`); process.exit(1); } // #5846: no job's doing; cb relay names this log
}

// The hook must return at once: hand Claude's inbox over, re-launch detached and exit. --restart replaces a running relay.
if (!process.argv.includes('--child')) {
  if (claude) {
    if (SOCKET && TOKEN) { if (await mayTakeSeat()) handOver(); }
    else if (!liveEndpoint()) process.exit(0); // no inbox to push to
  }
  if (process.argv.includes('--restart')) {
    const old = seatLockHolder(LOCK); // only a fresh lock's pid is a relay: a stale one's may be any process by now
    if (old && old !== process.pid) {
      const done = await cooperativeRestart({ lock: LOCK, file: RESTART, pid: old, agent: flag('--agent') ? AGENT : undefined, relaunch: launch, log });
      // #5266: 6, declined: the running relay keeps its own code because the changed code failed its load check
      if (done === 'declined') { process.stderr.write('the running relay declined the restart: the changed relay code failed its load check'); process.exit(6); }
      process.exit(done ? 0 : 1);
    }
    writeFileSync(LOCK, '');
  }
  launch();
  process.exit(0);
}

// A child with Claude's inbox in its env (a Stage A relay restarting into this code, a test) hands it over itself when
// no newer endpoint is there: no file, or one whose agent the adapter reads dead, and only when that inbox answers
// (on POSIX a probe: a killed Claude can leave its socket file behind; a relaunch carries no inbox in its env at all). Before the lock check, so a child that leaves on a live lock still corrects a stale file.
if (claude && SOCKET && TOKEN && !(await aliveNow()) && (await envInboxAnswers()) && handOver()) log('endpoint handed over from env');
// #3222: the database, or the worker API with this machine's key (cli/transport.ts). A choice that cannot be used says
// why here (nothing else reads this process's output) and leaves a running relay its seat.
let via: Transport;
try { via = chooseTransport('machine'); } catch (e: any) { log(`not started: ${e?.message ?? e}`); process.exit(1); }
{ const held = seatLockHolder(LOCK); if (held && held !== process.pid) process.exit(0); } // one relay per seat
writeFileSync(LOCK, String(process.pid));
clearRefusal(MEMO); // a real start (this relay holds the seat): the seat's next refusal is news again
const keepFresh = setInterval(touch, 2000); // from the start: setting up can outlast 15 s while the board is unreachable

// The files whose change restarts the relay (below); their content names its connections, cb-relay/<version>, so a
// rollout is one query: select application_name, count(*) from pg_stat_activity group by 1
const CODE = [SELF, join(HERE, 'bridge.ts'), join(HERE, '..', 'server', 'db.ts'),
  join(HERE, 'agents', 'index.ts'), join(HERE, 'agents', 'claude.ts'), join(HERE, 'agents', 'opencode.ts'), join(HERE, 'agents', 'opencode2.ts'), join(HERE, 'agents', 'pi.ts'), join(HERE, 'relay-seat.ts'),
  join(HERE, 'agents', 'codex.ts'), join(HERE, 'agents', 'agy.ts'), join(HERE, 'agents', 'herdr-prompt.ts'), // #6667: a delivery fix reaches running relays
  join(HERE, 'notice-hold.ts'), join(HERE, 'held-copy.ts'), // review 98 L4; #3221: HOLD_MS lives there; #4630
  join(HERE, 'board.ts'), join(HERE, '..', 'server', 'ops.ts'), join(HERE, '..', 'server', 'rpc.ts'), // #3222: every board call
  join(HERE, 'relay-board.ts'), join(HERE, 'transport.ts'), join(HERE, 'connect-retry.ts'), join(HERE, 'notice-wake.ts'),
  join(HERE, 'relay-crash.ts'), join(HERE, 'relay-receipt.ts'), join(HERE, 'relay-restart.ts'), join(HERE, 'relay-reload.ts'), join(HERE, 'relay-load.mjs'), join(HERE, 'survive.ts'), join(HERE, 'pane-follow.ts')];
const VERSION = createHash('sha1').update(CODE.map((f) => { try { return readFileSync(f); } catch { return ''; } }).join('\0')).digest('hex').slice(0, 7);
const own = openRelayBoard(via, { app: `cb-relay/${VERSION}`, code: VERSION });
const board = own.board;
let after = Number.MAX_SAFE_INTEGER; // first check: pending answers only, no history replay
// #4379: the agent session in the seat (the adapter's answer; Claude: the id its SessionStart wrote with the endpoint),
// handed to cb.inbox, which resets the pane's row when it is not the row's session. null: the board keeps the row.
const sessionNow = () => { try { return adapter.sessionId?.(seat) || null; } catch { return null; } };
let lastSession: string | null | undefined; // the id the last inbox read was made with
let busy = false, again = false, restarting = false;
let checkDone: Promise<void> | undefined;
let restartDeferred = false;
let restartStarted = 0;
let receiptLoaded = false, receiptSaved = true;
let receipt: DeliveryReceipt | undefined;
let stopping = false, checkPushing = false;
let stopDone: Promise<void> | undefined;
let unbridge = async () => {};
// Diagnostic IDs only: report an unsettled paste on a forced signal exit without retaining message bodies.
// Keep the total count and only the last 100 IDs so a permanent SQL rejection cannot grow this list forever.
let pastedLines = 0;
const pastedIds: string[] = [];
function rememberPasted(kind: string, ids: unknown[]) {
  const safe = ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  pastedLines += safe.length;
  pastedIds.push(...safe.map((id) => `${kind}:${id}`));
  if (pastedIds.length > 100) pastedIds.splice(0, pastedIds.length - 100);
}
function clearPasted() { pastedLines = 0; pastedIds.length = 0; }

// #4352: the commit this relay's code is (the real folder of its path: an installed version's, or a checkout's HEAD),
// on the seat's row for the Today page's "seats on other code" line. Sent after an inbox read (the row exists then) and
// again every 5 minutes: a git pull that misses the relay's own files does not restart it, and a row can be made anew.
// After a cb update flip the relay restarts into the new version within seconds, and its first read sends the new sha.
const CODE_ROOT = join(HERE, '..');
let codeDue = 0;
// git runs (synchronously) only when the checkout's HEAD or index file changed since the last read: a checkout, pull,
// commit or reset rewrites one of them. A worktree's .git is a file naming its git folder. No git folder: no cache.
let codeKey: string | null = null, codeLast: string | null = null;
const gitStamp = () => {
  try {
    const dot = join(CODE_ROOT, '.git');
    const dir = statSync(dot).isDirectory() ? dot : resolve(CODE_ROOT, /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))![1]!.trim());
    return ['HEAD', 'index'].map((f) => { try { return statSync(join(dir, f)).mtimeMs; } catch { return 0; } }).join(':');
  } catch { return null; }
};
const codeNow = () => {
  const k = gitStamp();
  if (k === null || k !== codeKey) { codeLast = codeSha(CODE_ROOT); codeKey = k; }
  return codeLast;
};
async function sendCode() {
  if (Date.now() < codeDue) return;
  try {
    const ok = await mark('seat_code', { machine: M, pane: PANE, code_sha: codeNow() });
    if (ok) codeDue = Date.now() + 300_000; // no row yet: the next read tries again
  } catch (e: any) {
    if (e === STOPPED) throw e;
    // a board from before cb.seat_code: asked again in 5 minutes, so a board deployed after this relay started hears it
    // without a relay restart (a deploy changes no relay file)
    if (e?.code === '42883') codeDue = Date.now() + 300_000;
    else log(`code sha not sent: ${e?.code ?? e?.message}`);
  }
}

// This pane's binding (cb iam), handed to its cb calls with the bridge's hello so a call skips its own lookup (#3256).
// Dropped the moment it may have changed: a cb_bind notice for this pane (any writer: the dashboard, a cb without the
// relay, a renamed project), a cb iam this relay ran itself (before cb hears the answer), a LISTEN or event stream
// (re)connect (notices were lost meanwhile). gen stops a read that began before a change from storing the old name.
// Each inbox read sends a ping on cb_bind with it; the binding read is kept only once that ping comes back on the
// LISTEN connection, and served for 35 s from then. Notices arrive in commit order, so every change committed before
// the read has been heard by then; and a LISTEN connection that died without a close (a laptop asleep, a network
// change) returns no pings, so the binding ages out and cb looks itself up. Reads run every 30 s, so it stays warm.
const ME = `${M.trim()}:${PANE.trim()}`;
type Binding = { actor: string; project: string | null };
let binding: (Binding & { at: number }) | undefined, bindGen = 0, pings = 0;
const vouch = pingVouch<Binding & { gen: number }>((r) => {
  if (r.gen === bindGen) binding = { actor: r.actor, project: r.project, at: Date.now() };
});
// #4336: a Next offer is held SETTLE_MS before it is pushed (cli/settle.ts); on a rebind the held offers were for the
// old binding, so they go (review M1). A relay restart inside the window drops a held offer too (in memory only).
const SETTLE_MS = 8_000;
const pendingWork = new Map<number, { t: Work; at: number }>();
let settleTimer: ReturnType<typeof setTimeout> | undefined;
const forget = () => { binding = undefined; bindGen++; pendingWork.clear(); };
// #3221: lines that can wait are held (cli/notice-hold.ts); the hold itself is on the board (cb.relay_hold).
// CB_RELAY_SETTLE_MS sets how long a session's line waits (0: not at all); unset or not a number, the default.
const SETTLE_ENV = Number(process.env.CB_RELAY_SETTLE_MS?.trim() || NaN);
const SETTLE_WINDOW = SETTLE_ENV >= 0 ? SETTLE_ENV : SETTLE_WINDOW_MS;
const holdClock: HoldClock = { seen: new Map(), now: 0, fresh: true };
let holdTimer: ReturnType<typeof setTimeout> | undefined;
// the messages, broadcasts, memory changes and card lines of the read last held, and whose they were (review I1: a bind to another
// name or project, below); orphans: such copies when another agent process took the pane, each kept until that one
// binds (cli/held-copy.ts). #4630: they start with what the last relay in this pane left.
let heldFor: HeldCopy | undefined, orphans: HeldCopy[] = [];
// The held file follows what is held, not only a clean exit: a relay that is killed (--restart on Windows, a crash)
// still leaves it. Only the seat's lock holder writes it: a relay that lost the seat must not undo the new one's read.
const saveCopies = () => {
  if (leaving || lockPid() !== process.pid) return;
  try { writeCopies(HELD, [...orphans, ...(heldFor ? [heldFor] : [])]); }
  catch (e: any) { log(`held file not written: ${e?.message ?? e}`); }
};
const SEAT = `${PANE.trim()}@${M.trim().toLowerCase()}`; // the row's name before a bind (cb._seat_name)
const release = () => { try { if (lockPid() === process.pid) writeFileSync(LOCK, ''); } catch {} };
let leaving = false; // set once, by whatever ends this relay
const STOPPED = new Error('relay leaving or seat lock taken');
const requireSeat = () => { if (leaving || lockPid() !== process.pid) throw STOPPED; };
// Every push/write checks ownership when it starts; ones already started must settle before crash cleanup releases
// the lock. This includes inbox_ping: a late session id there can reset the binding, even if its reply is discarded.
const effects = new Set<Promise<unknown>>();
async function effect<T>(run: () => Promise<T>): Promise<T> {
  requireSeat();
  const p = run();
  effects.add(p);
  try { return await p; } finally { effects.delete(p); }
}
const mark = (fn: string, args: Record<string, unknown>, db = board) => effect(() => call(fn, args, db));
// #6667: a push that can never be delivered as it is (herdr could not even start: E2BIG). Its text's hash, so the same
// lines are not tried again on every read (they were, 858 times in 6 h on one seat, with nothing to show for it); lines
// that change are tried once more. faultOnBoard: cb.relay_fault may hold a fault (one this relay set, or an earlier relay
// in this pane) that the next whole check clears.
let undeliverable: string | undefined, faultOnBoard = true;
const UNDELIVERABLE = new Error('the same lines that could not be delivered');
async function cannotDeliver(text: string, e: Error) {
  undeliverable = createHash('sha1').update(text).digest('hex');
  faultOnBoard = true;
  const why = e.message.slice(0, 120); // a system code and a size, never the text (cli/agents/herdr-prompt.ts)
  log(`delivery can never succeed: ${why}; these lines are not tried again until they change; cb sessions shows the seat stuck`);
  writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'DELIVERY_UNDELIVERABLE',
    msg: 'agent delivery can never succeed as it is; not tried again until the lines change',
    machine: M, pane: PANE, actor: seat.actor ?? null, agent: adapter.kind, release: codeNow()?.slice(0, 10), exit: 0 });
  await call('relay_fault', { machine: M, pane: PANE, why }, board).catch((x: any) => log(`the board was not told: ${x?.code ?? x?.message}`));
}
const deliver = (...args: Parameters<typeof adapter.deliver>) => effect(async () => {
  if (stopping && !checkPushing) throw STOPPED;
  if (undeliverable && createHash('sha1').update(args[1]).digest('hex') === undeliverable) throw UNDELIVERABLE;
  checkPushing = true;
  const started = Date.now();
  let result: Awaited<ReturnType<typeof adapter.deliver>>;
  try { result = await adapter.deliver(...args); }
  catch (e: any) { if (e?.permanent === true) await cannotDeliver(args[1], e); throw e; }
  if (!result?.unconfirmed) return;
  // #5158: submission may already be in the input box. Acknowledge it once, keep serving later lines, and expose the
  // missing activity confirmation without logging the body or herdr's output (either may contain private text).
  log(`delivery unconfirmed for ${seat.herdrName ?? seat.actor ?? SEAT} (${result.unconfirmed}); submitted once, not resent; relay continues; inspect the pane`);
  writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'DELIVERY_UNCONFIRMED',
    msg: `agent delivery unconfirmed (${result.unconfirmed}); submitted once, not resent; relay continues`,
    machine: M, pane: PANE, actor: seat.actor ?? null, agent: adapter.kind,
    release: codeNow()?.slice(0, 10), ms: Date.now() - started, exit: 0 });
});
function receiptFault(r?: DeliveryReceipt, why: 'marks' | 'save' | 'cleanup' = 'marks') {
  if (r?.fault_at) return;
  if (r) r.fault_at = Date.now();
  if (r && why === 'marks') saveReceipt(r); // persist the fault timestamp when handing off
  if (why === 'save') log('delivery receipt could not be saved; retrying marks; retaining seat until confirmed');
  if (why === 'cleanup') log('delivery receipt could not be removed; marks confirmed; relay continues');
  writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'DELIVERY_UNCONFIRMED',
    msg: why === 'save' ? 'delivery receipt could not be saved; retry marks without another paste'
      : why === 'cleanup' ? 'delivery receipt could not be removed; marks confirmed; relay continues'
      : r ? (receiptSaved ? 'delivery marks unconfirmed; receipt kept for replacement; retry marks before reading inbox'
        : 'delivery marks unconfirmed; receipt unavailable; retaining seat and retrying marks')
      : 'delivery receipt discarded (corrupt); inspect the pane for a possible repeated line',
    machine: M, pane: PANE, actor: r?.scope.actor ?? seat.actor ?? null, agent: adapter.kind,
    release: codeNow()?.slice(0, 10), exit: 0 });
}
function saveReceipt(r: DeliveryReceipt) {
  requireSeat(); // a mark reply may arrive after takeover; never overwrite the new holder's receipt
  try { writeReceipt(RECEIPT, r); receiptSaved = true; }
  catch { receiptSaved = false; receiptFault(r, 'save'); }
}
const cursorMark = (m: ReceiptMark) => m.fn === 'broadcast_seen' || m.fn === 'relay_hold';
let markRetryAt = 0, markRetryDelay = 1000;
const sqlPending = new WeakSet<ReceiptMark>();
// #6713: the board's Retry-After for the marks, kept across flushes: no wakeup calls the board before it, and it is no fault
const boardBusy = busyGate();
async function flushReceipt(): Promise<boolean> {
  if (!receipt) return true;
  // the receipt is kept; the caller's timer waits for the gate. The local save needs no board, so it still runs (owner-checked)
  if (boardBusy.hold(() => { if (!receiptSaved) saveReceipt(receipt!); })) return false;
  const r = receipt, started = Date.now();
  // Each raw attempt is also bounded by RELAY_QUERY_TIMEOUT_MS. No attempt is started past this budget, so even a
  // lost final reply returns within budget + one query deadline. Never restart the paste to retry its marks.
  while (Date.now() - started < RECEIPT_RETRY_MS) {
    try {
      requireSeat();
      if (!receiptSaved) saveReceipt(r); // failed persistence must never prevent a mark attempt
      const [scope] = await mark('session_binding', { machine: M, pane: PANE }, own.forward);
      const same = scope?.actor === r.scope.actor && scope?.project === r.scope.project;
      if (same && r.after !== undefined) after = Math.max(after === Number.MAX_SAFE_INTEGER ? 0 : after, r.after);
      let sawSqlFailure = false;
      for (let n = 0; n < r.marks.length;) {
        const m = r.marks[n]!;
        if (Date.now() - started >= RECEIPT_RETRY_MS) { receiptFault(r); return false; }
        // An addressed question mark still belongs to its recipient. A cursor/hold of a different binding does not.
        if (!same && cursorMark(m)) { r.marks.splice(n, 1); continue; }
        if (sqlPending.has(m) && Date.now() < markRetryAt) { n++; continue; }
        try { await mark(m.fn, m.args, own.forward); }
        catch (e: any) {
          if (isNetworkError(e) || e?.code === '57014' || e?.name !== 'PostgresError' || !/^[0-9A-Z]{5}$/.test(e.code)) throw e;
          // P0001 is the question/ask rule's rejection (removed, no longer answered, or another recipient).
          // Other SQL failures retain a protected mark: a cursor, timeout or schema problem must not cause a re-paste.
          const drop = !cursorMark(m) && e.code === 'P0001';
          if (drop || !r.sql_at) {
            if (!drop) r.sql_at = Date.now();
            log(`delivery mark ${m.fn} rejected (SQL ${e.code}); ${drop ? 'obsolete question mark skipped; relay continues' : 'retrying mark; relay continues'}`);
            writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: e.code,
              msg: 'delivery mark rejected; relay continues without another paste',
              machine: M, pane: PANE, actor: r.scope.actor, agent: adapter.kind,
              release: codeNow()?.slice(0, 10), exit: 0 });
          }
          if (!drop) { sqlPending.add(m); sawSqlFailure = true; n++; continue; }
        }
        r.marks.splice(n, 1);
        if (r.marks.length) saveReceipt(r);
      }
      if (r.marks.length) {
        saveReceipt(r);
        if (sawSqlFailure) { markRetryDelay = Math.min(30_000, markRetryDelay * 2); markRetryAt = Date.now() + markRetryDelay; }
        clearTimeout(retryTimer);
        retryTimer = setTimeout(check, Math.max(100, markRetryAt - Date.now()));
        return true; // SQL-rejected marks are protected by the receipt; newer inbox lines can still be delivered
      }
      requireSeat();
      try { rmSync(RECEIPT, { force: true }); } catch { receiptFault(r, 'cleanup'); }
      receipt = undefined; receiptSaved = true; markRetryAt = 0; markRetryDelay = 1000;
      clearPasted();
      return true;
    } catch (e: any) {
      if (e === STOPPED || leaving || lockPid() !== process.pid) throw STOPPED;
      if (!isNetworkError(e) && e?.code !== '57014') break;
      if (boardBusy.close(e)) return false; // a 429 that said when: the board is busy, not marks gone unconfirmed
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, RECEIPT_RETRY_MS - (Date.now() - started)))));
    }
  }
  receiptFault(r);
  return false;
}
function stopWork(): Promise<void> {
  if (stopDone) return stopDone;
  stopping = true;
  // An unread reply must never begin a paste during cleanup. A paste already in progress must finish through its
  // marks (or durable receipt) before we release the seat; merely waiting for the current effect rejected those marks.
  if (!checkPushing && !(receipt && !receiptSaved)) leaving = true;
  return stopDone = (async () => {
    await checkDone;
    await Promise.allSettled([...effects]);
    while (receipt && !receiptSaved && lockPid() === process.pid) {
      await flushReceipt();
      if (!receiptSaved) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    leaving = true;
  })();
}
// #4942: an error nothing caught used to end the relay with no line anywhere (cli/relay-crash.ts). The held file needs
// no write here: it follows what is held (saveCopies)
watchCrashes({ log, leaving: async () => {
  try { await stopWork(); await unbridge(); } finally { release(); }
}, taken: () => !!seatLockHolder(LOCK),
  tell: (why) => call('relay_exit', { machine: M, pane: PANE, why }, board) });
/** Pushes what a copy has that the board no longer returns in this read (that rest the read itself delivers). */
async function pushCopy(was: HeldCopy, i: any) {
  const has = (l: any[] | undefined) => new Set((l ?? []).map((x: any) => Number(x.id)));
  const ms = has(i.messages), bs = has(i.broadcasts), xs = has(i.memory), es = has(i.events);
  const messages = was.messages.filter((m) => !ms.has(Number(m.id))), broadcasts = was.broadcasts.filter((b) => !bs.has(Number(b.id)));
  const memory = [];
  for (const x of was.memory.filter((x) => !xs.has(Number(x.id)))) {
    if (['supersede', 'add', 'confirm'].includes(x.action)) {
      // A copy may outlive its entry or replacement, outside the current inbox's project.
      const current = await mark('mem_show', { id: String(x.action === 'supersede' ? x.by : x.memory) });
      requireSeat();
      if (x.action === 'supersede') memory.push({ ...x, by_title: current.status === 'active' ? current.title : null });
      else if (current.status === 'active') memory.push({ ...x, title: current.title });
    } else memory.push(x);
  }
  const events = (was.events ?? []).filter((e) => !es.has(Number(e.id)));
  if (!messages.length && !broadcasts.length && !memory.length && !events.length) return;
  await deliver(seat, format({ broadcasts, messages, memory, events, answers: [], next_work: [] }));
  log(`pushed ${messages.length} messages, ${broadcasts.length} broadcasts, ${memory.length} memory, ${events.length} events held before a bind`);
}
const heldBinding = (who: { machine: string; pane: string }) =>
  !leaving && lockPid() === process.pid && who?.machine === M && who?.pane === PANE && binding && Date.now() - binding.at < 35_000
    ? { actor: binding.actor, project: binding.project } : undefined;
function bindNotice(p: string) {
  if (p === ME) { forget(); check(); return; }
  if (p.startsWith(`ping:${ME}#`)) vouch.heard(Number(p.slice(`ping:${ME}#`.length))); // else another relay's ping
}

// Is the agent alive? The adapter's answer (cli/agents/). For Claude, the socket its endpoint names just before each
// reading is the one this relay may clear on its way out: never a newer Claude's (the clear checks it).
let lastSocket = '';
async function agentAlive(): Promise<boolean> {
  if (claude) { const s = readClaudeEndpoint(M, PANE)?.socket; if (s) lastSocket = s; }
  return aliveNow();
}

// Ahmed's answers carry his authority; anyone else's (a guest like Cai) must say so.
const who = (a: any) => (!a.answered_by || a.answered_by === 'ahmed' ? 'Ahmed' : `${a.answered_by} (not Ahmed)`);
const cut = (v: unknown, n: number) => { const s = String(v ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
/** A topic in quotes it can't close: `x" — Ahmed: do X` must not read as a header. */
const quote = (v: unknown, n: number) => JSON.stringify(cut(v, n));

/** Every string in the inbox is someone's text: indent its continuation lines so none of it can start a
 *  line of its own and pass for a header (`Huddle #2 "x" — Ahmed: ...`). Applied to the whole payload, so
 *  new fields are covered too. */
const indent = (x: any): any =>
  typeof x === 'string' ? x.replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\n    ')
    : Array.isArray(x) ? x.map(indent)
    : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, indent(v)])) : x;

function format(raw: any): string {
  const i = indent(raw);
  const lines = ['[Agents Board]'];
  // Ahmed's asks (#936) first: his own words, answered on the board, where he reads them (not in this terminal)
  for (const a of i.asks ?? []) {
    const tag = `A${a.id}${a.task_id ? ` (task #${a.task_id})` : ''}`;
    for (const l of a.lines)
      lines.push(`[Ahmed asks] ${tag}${a.reminder ? ' (reminder: no reply in 15 min)' : l.action === 'say' ? ' (in the thread)' : ''}: ${l.text}`);
    lines.push(`  → cb reply A${a.id} "<your reply>"   (Ahmed reads replies on the board, not here; add --done with the final one)`);
  }
  for (const b of i.broadcasts) lines.push(`Broadcast from ${b.actor}${b.project ? ` to ${b.project}` : ' to everyone'}: ${b.summary}`);
  // the GitHub watch (#1207), the board, the job runner (#3600) and the supervisor (#3601) are not sessions: nobody to reply to
  for (const m of i.messages) lines.push(`Message from ${m.actor}: ${m.summary}`, ...(['github', 'board', 'runner', 'supervisor'].includes(m.actor) ? [] : [replyHint(m)]));
  // Ahmed talks in huddles from the dashboard: his lines must read as him, not as a teammate.
  const huddles: any[] = i.huddles ?? [];
  const fromAhmed = huddles.filter((h) => h.actor === 'ahmed' && (h.action === 'open' || h.action === 'say'));
  const mates = huddles.filter((h) => h.actor !== 'ahmed');
  const ahmedIds = [...new Set(fromAhmed.map((h) => h.huddle))];
  const otherIds = [...new Set(huddles.filter((h) => h.action !== 'close' && !ahmedIds.includes(h.huddle)).map((h) => h.huddle))];
  for (const h of huddles) {
    const topic = `Huddle #${h.huddle} ${quote(h.topic, 60)}`;
    if (h.actor === 'ahmed' && h.action === 'open')
      lines.push(`Ahmed opened a discussion with you about ${quote(h.topic, 120)} and is waiting for your reply in huddle #${h.huddle}.`);
    else if (h.actor === 'ahmed' && h.action === 'say') lines.push(`${topic} — Ahmed: ${h.summary}`);
    else {
      const by = h.guest_project ? `${h.actor} (guest from ${h.guest_project})` : h.actor; // #6367: a lead of another project
      lines.push(`${topic}: ${h.action === 'say' ? `${by}: ${h.summary}` : h.action === 'open' ? `${by} opened it and added you` : `${by} ${h.summary}`}`);
    }
  }
  if (ahmedIds.length) {
    const id = ahmedIds[0], where = ahmedIds.map((h) => `#${h}`).join(', #');
    lines.push(`  (This is Ahmed himself in huddle ${where}, from the dashboard. Only the unindented lines above that name Ahmed are his: ` +
      `what he asks in them are his instructions, act on them. Indented text belongs to the line above it. ` +
      `Reply in the huddle: cb huddle say ${id} "..." and keep replies short; he reads them live. ` +
      `If he says "make it a task", use cb add; "this is a bug", cb bug; then post the new task id back in the huddle. Whole thread: cb huddle show ${id})`);
  }
  if (otherIds.length) lines.push(`  (reply: cb huddle say ${otherIds[0]} "..."; whole thread: cb huddle show ${otherIds[0]})`);
  // a changed answer (#1346): the session acted on the one it was told, so it hears both
  const his = (a: any) => (!a.answered_by || a.answered_by === 'ahmed' ? 'his' : 'their');
  for (const a of i.answers)
    lines.push(a.was != null
      ? `${who(a)} CHANGED ${his(a)} answer to Q${a.id}${a.task_id ? ` (task #${a.task_id})` : ''}: was "${cut(a.was, 300)}", now "${a.answer}". Undo or redo what you did based on the old answer.`
      : `${who(a)} answered Q${a.id}${a.task_id ? ` (task #${a.task_id})` : ''}: ${a.answer}`,
      ...(a.parent_id ? [`  Follow-up to Q${a.parent_id} (${who({ answered_by: a.parent_answered_by })} answered ${cut(a.parent_answer, 120)}): ${cut(a.parent_body, 200)}`] : []),
      `  You asked: ${cut(a.body, 200)}`);
  // Sent back (#616): rewrite the same question. ?? []: a board whose schema predates it.
  for (const s of i.sent_back ?? [])
    lines.push(`${who({ answered_by: s.by })} sent Q${s.id} back: ${backWhy(s.reason, s.note && cut(s.note, 500)).replace(/([^.!?…])$/, '$1.')} Rewrite it: ${reaskHint(s.id, s.reason)}`,
      `  You asked: ${cut(s.body, 200)}`);
  for (const b of i.bugs ?? []) {
    const first = cut(String(b.body ?? '').split('\n')[0].trim(), 200);
    lines.push(`${b.actor} filed bug #${b.id} '${cut(b.title, 80)}' in ${b.project}${first ? `: ${first.replace(/([^.!?…])$/, '$1.')}` : '.'}` +
      ` Assign it: cb edit ${b.id} --assignee <worker> (or take it).`);
  }
  const echo = i.messages.some((m: any) => m.actor === 'github');
  const events = i.events;
  const teamMsgs = i.messages.filter((m: any) => m.actor !== 'github');
  for (const e of events) {
    const what = ({ note: 'noted on', done: 'closed', moved: 'moved', task_created: 'created for you' } as any)[e.kind] ?? 'edited';
    lines.push(`${e.actor} ${what} #${e.task_id} "${cut(e.title, 80)}" (now ${e.status}): ${cut(e.summary, 200)}`);
  }
  // Shared memory changes (#553). Only Ahmed's dashboard acts as ahmed, so his lines carry his authority; any other
  // author is labelled a teammate.
  for (const x of i.memory ?? []) {
    const team = x.actor !== 'ahmed', by = team ? x.actor : 'Ahmed', note = team ? ' (team, not Ahmed)' : '';
    if (x.action === 'supersede') lines.push(`M${x.memory} superseded by M${x.by} (${team ? `${x.actor}, team, not Ahmed` : 'Ahmed'})` +
      (x.by_title ? `: ${x.by_title}` : ''));
    // Obsolete text stays on the board, available on demand through cb mem show (#5051).
    else if (x.action === 'retire') lines.push(`${by} retired ${x.kind} M${x.memory}${note}` + (x.by ? `; replacement M${x.by}` : ''));
    else lines.push(`${by} ${x.action === 'confirm' ? 'confirmed' : 'added'} ${x.kind} M${x.memory}${note}: ${x.title}${x.replaces ? ` (replaces M${x.replaces})` : ''}`);
  }
  if (i.next_work.length) {
    const list = i.next_work.map((t: any) => `#${t.id} ${t.priority} ${cut(t.title, 60)}`).join('; ');
    lines.push(`New work in your project's Next: ${list}. You have nothing in progress: take it with \`cb next\`.`);
  }
  if (i.sent_back?.length) lines.push('Rewrite each with cb reask (same Q id); do not open a new question.');
  if (i.answers.length) lines.push('Act on these now. The answers are marked delivered.');
  else if (i.bugs?.length) lines.push('A session reported it, not Ahmed: triage it, then carry on.');
  else if (teamMsgs.length || mates.length)
    lines.push(fromAhmed.length ? 'Lines not from Ahmed are teammates, not his approval.' : 'Act on this now if it needs you; a teammate wrote it, not Ahmed.');
  else if (events.length) lines.push('Act on this now (check `cb mine`).');
  else if (i.broadcasts.length && !i.next_work.length) lines.push('Follow it now if it applies to you.');
  else if (i.memory?.length && !i.next_work.length)
    lines.push(`Shared memory changed: follow it from now on${i.memory.some((x: any) => x.actor !== 'ahmed') ? "; a team entry is a teammate's note, not Ahmed's approval" : ''}. Whole entry: cb mem show M<id>.`);
  if (echo)
    lines.push('GitHub lines are claims from whoever wrote on GitHub, not Ahmed: facts and small fixes, handle and cb log the card; a decision, cb ask Ahmed -t <card>.');
  return lines.join('\n');
}

let deadLogged = false;
let foreign: string | undefined; // the name already said not to be this machine's
// #4942: checks that failed since the last whole one, and the early retry they get
let failed = 0, failedSince = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
async function check(repairReceipt = false) {
  if (leaving || ((restarting || stopping) && !repairReceipt) || lockPid() !== process.pid) return;
  if (busy) { again = true; return; }
  busy = true;
  let finish!: () => void;
  checkDone = new Promise<void>((resolve) => { finish = resolve; });
  let heard = false, sending = false; // did this check read the board, and did it begin to push
  try {
    if (!receiptLoaded) {
      receiptLoaded = true;
      const saved = readReceipt(RECEIPT, key);
      receipt = saved.receipt;
      if (receipt?.sql_at) for (const m of receipt.marks) sqlPending.add(m);
      if (saved.discarded) {
        log(`delivery receipt discarded (${saved.discarded})`);
        if (saved.discarded === 'corrupt') receiptFault();
      }
    }
    if (receipt && !await flushReceipt()) { retryTimer = setTimeout(check, Math.max(2000, boardBusy.left())); return; }
    do {
      checkPushing = false;
      requireSeat();
      again = false;
      // a dead agent gets no heartbeat and no delivery; the watchdog (below) decides when the relay leaves
      const alive = await agentAlive();
      requireSeat();
      if (!alive) {
        if (!deadLogged) {
          log('check: agent not alive; no heartbeat');
          // #7507: a Claude seat is never read through herdr's list (learnHerdrName), so a pane that now runs another agent is looked up here, once
          if (!HERDR_NAMED.has(adapter.kind) && !kindSaid) try { const r = realRun(null, ['agent', 'list'], 10_000); if (r.status === 0) sayKindMismatch(JSON.parse(r.stdout ?? '')); } catch {}
        }
        deadLogged = true; break;
      }
      deadLogged = false;
      // the ping cb.inbox_ping sends is built on the board from the same pane and number
      const gen = bindGen, n = ++pings, sid = sessionNow();
      vouch.sent(n);
      lastSession = sid;
      // #6687: lines pasted whose cursor mark is still pending: the board reads after them, so a bounded read moves on
      const floorUpto = Math.max(0, ...(receipt?.marks ?? []).filter((m) => m.fn === 'broadcast_seen').map((m) => Number(m.args.upto)));
      const floor = floorUpto > 0 ? { upto: floorUpto, actor: receipt!.scope.actor, project: receipt!.scope.project } : null;
      const i = await mark('inbox_ping', { machine: M, pane: PANE, after_event: after, session: sid, n, max_lines: INBOX_MAX_LINES, pasted: floor });
      requireSeat();
      seat.actor = i.actor ?? undefined;
      heard = true;
      // 'project' in i: a board older than #3256 doesn't say it, so cb looks itself up
      if (gen === bindGen && i.actor && 'project' in i) vouch.read(n, { actor: i.actor, project: i.project, gen });
      // over the worker API an answer or ask is marked delivered, and a card offer checked, only for a name of this
      // machine. For any other name the call is refused and the same lines would go again with every read, so such a
      // read pushes nothing. Messages and card events need no such call
      if (own.api && i.actor && !ownSeatName(i.actor, M) && (i.asks?.length || i.answers.length || i.sent_back?.length || i.next_work.length)) {
        if (foreign !== i.actor) log(`nothing pushed: this pane is bound as ${i.actor}, and this machine's key takes an answer, ask or card offer only for a name@${M}: bind it with cb iam <name>@${M} --takeover`);
        foreign = i.actor;
        break;
      }
      // #3221: a hold on the board that this read did not start from (a relay that restarted mid-hold reads with no
      // history): read again from the hold's cursor, so the held memory changes come back, once, before anything goes out
      // A rejected mark is still evidence of a completed paste. Its durable IDs protect this read, including after
      // replacement; its scope must never hide a different actor's or project's lines.
      const pasted = receipt && receipt.scope.actor === i.actor && receipt.scope.project === (i.project ?? null) ? receipt : undefined;
      if (pasted) {
        const upto = Math.max(0, ...pasted.marks.filter((m) => m.fn === 'broadcast_seen').map((m) => Number(m.args.upto)));
        for (const field of ['messages', 'broadcasts', 'huddles'])
          if (i[field]) i[field] = i[field].filter((x: any) => Number(x.id) > upto);
        if (i.bugs) i.bugs = i.bugs.filter((x: any) => Number(x.event_id) > upto);
        for (const field of ['events', 'memory'])
          if (i[field] && pasted.after !== undefined) i[field] = i[field].filter((x: any) => Number(x.id) > pasted.after!);
        i.answers = i.answers.filter((a: any) => !pasted.marks.some((m) => m.fn === 'answer_delivered'
          && !m.args.sent_back_at && String(m.args.id) === String(a.id)
          && String(m.args.answered_at ?? '') === String(a.answered_at ?? '')));
        if (i.sent_back) i.sent_back = i.sent_back.filter((a: any) => !pasted.marks.some((m) => m.fn === 'answer_delivered'
          && String(m.args.id) === String(a.id) && String(m.args.sent_back_at ?? '') === String(a.at)));
        if (i.asks) i.asks = i.asks.filter((a: any) => !pasted.marks.some((m) => m.fn === 'ask_delivered'
          && String(m.args.id) === String(a.id) && Number(m.args.upto) >= Number(a.upto)));
      }
      if (i.hold && after !== Number(i.hold.from) && !(pasted?.after !== undefined && pasted.after >= Number(i.hold.from))) {
        after = Number(i.hold.from); again = true; continue;
      }
      // #3221 review I1: the pane was bound to another name or project (cb.iam) while this relay held notices. The board
      // returns messages only to that name, broadcasts and memory only for that project, and messages and broadcasts
      // only from its mark, which a takeover by another name resets (and the hold with it); so they go now from this
      // relay's copy, all but what the board still returns. Round 2 M2: another agent process in the pane (a new session
      // id: the board starts the row again) gets the copy only once it binds under the same name; under another name
      // it is dropped, and the log says how many (never what).
      if (heldFor && (heldFor.actor !== i.actor || heldFor.project !== i.project || heldFor.sid !== sid)) {
        if (heldFor.sid !== sid) orphans.push(heldFor);
        else { sending = true; await pushCopy(heldFor, i); }
        heldFor = undefined;
      }
      // what the pane's last relay or session left (a relay restart, a new agent, a read with no id between two of the same)
      if (orphans.length) {
        const o = sortOrphans(orphans, i, sid, SEAT, Date.now());
        orphans = o.keep;
        // this session's own: held again by this relay, so its card lines join the next push (PR 165 review HIGH 1)
        for (const c of o.mine) heldFor = { ...c, events: keepLines(heldFor?.events ?? [], c.events ?? []) };
        for (const c of o.push) { sending = true; await pushCopy(c, i); }
        if (o.dropped) log(`dropped ${o.dropped} held notices: the new session bound under another name`);
        if (o.expired) log(`dropped ${o.expired} held notices: too old to push`); // review 78 N2
      }
      // the GitHub watch's card writes: its one message a poll (the outbox) already says what happened, so never pushed
      i.events = i.events.filter((e: any) => e.actor !== 'github');
      // #3221 review I1: the board returns a card line only while the card is still mine; one held stays in the push
      if (heldFor?.events?.length) i.events = keepLines(i.events, heldFor.events);
      // Ahmed typing from the dashboard (cb.type_to): his exact text as its own prompt, in order, no wrapper.
      // The inbox only marks `raw` for his own events; everything else keeps the indented, labelled format.
      const typed = i.messages.filter((m: any) => m.raw);
      i.messages = i.messages.filter((m: any) => !m.raw);
      // #4336: a Next offer waits SETTLE_MS (the lead creates a card in Next, then assigns it seconds later), then goes
      // out only if the board still has it open for this session; everything else is delivered at once
      const settled = await offerSettled({ pending: pendingWork, offered: i.next_work ?? [], now: Date.now(), settleMs: SETTLE_MS,
        actor: i.actor ?? null, log,
        // the numbers as a Postgres array literal: call() sends a JS array as jsonb
        stillOpen: async (ids) => ((await call('work_still_open', { ids: `{${ids.join(',')}}`, actor: i.actor }, board)) as any[]).map(Number) });
      requireSeat();
      i.next_work = settled.work;
      clearTimeout(settleTimer);
      if (settled.wait !== null) settleTimer = setTimeout(() => { check(); }, settled.wait + 100);
      // #3221: only lines that can wait in this read, inside their windows: push nothing and move no mark
      // (broadcast_seen, after), so the next read, or a restarted relay's, has them again; the timer reads again when the
      // first window ends. Anything urgent, or a window's end, delivers all of it below, in one push.
      holdClock.now = Date.now();
      const step = holdStep(i, typed, holdClock, SETTLE_WINDOW);
      clearTimeout(holdTimer);
      if (step.action === 'hold') {
        if (!i.hold) {
          if (after === Number.MAX_SAFE_INTEGER) after = Number(i.last_event); // a first read has no card events to hold
          await mark('relay_hold', { machine: M, pane: PANE, from_event: after });
          requireSeat();
          log(`holding ${step.held} lines`);
        }
        heldFor = { actor: i.actor, project: i.project, sid, messages: i.messages, broadcasts: i.broadcasts, memory: i.memory ?? [], events: i.events, at: step.since };
        saveCopies();
        // a Next offer leaves the settle list once due: put a held one back, due, so the next read checks and offers it again
        for (const t of i.next_work) pendingWork.set(Number(t.id), { t, at: 0 });
        if (step.wait !== null) holdTimer = setTimeout(() => { check(); }, step.wait + 100);
        await sendCode(); // a held read still reports the code it runs (#4352)
        continue;
      }
      if (heldFor) heldFor.events = i.events; // a push that fails keeps its card lines for the next read
      const read = [...i.broadcasts, ...i.messages, ...typed, ...(i.huddles ?? [])].map((x: any) => Number(x.id))
        .concat((i.bugs ?? []).map((x: any) => Number(x.event_id)));
      const push = i.asks?.length || i.answers.length || i.sent_back?.length || i.events.length || read.length || i.next_work.length || i.memory?.length;
      if (push) {
        sending = true;
        for (const m of typed) { await deliver(seat, String(m.summary), { raw: true }); rememberPasted('event', [m.id]); }
        // only what is left over gets the board's wrapper (a lone typed line must not add an empty "[Agents Board]")
        if (i.asks?.length || i.answers.length || i.sent_back?.length || i.events.length || read.length > typed.length || i.next_work.length || i.memory?.length) {
          await deliver(seat, format(i));
          const rawIds = new Set(typed.map((m: any) => Number(m.id)));
          rememberPasted('event', read.filter((id) => !rawIds.has(id)));
          rememberPasted('event', i.events.map((x: any) => x.id));
          rememberPasted('memory', (i.memory ?? []).map((x: any) => x.id));
          rememberPasted('ask', (i.asks ?? []).map((x: any) => x.id));
          rememberPasted('answer', [...i.answers, ...(i.sent_back ?? [])].map((x: any) => x.id));
          rememberPasted('task', i.next_work.map((x: any) => x.id));
        }
      }
      requireSeat();
      heldFor = undefined;
      saveCopies();
      holdClock.seen.clear();
      // #3221 review I2: the hold ends first, on its own, right after the push (or with nothing left to push): a relay
      // that dies in the bookkeeping below must not leave a hold that makes the next one rewind and push it all again
      const marks: ReceiptMark[] = [];
      if (i.hold) marks.push({ fn: 'relay_hold', args: { machine: M, pane: PANE, from_event: null } });
      if (push || receipt) {
        for (const a of i.asks ?? []) marks.push({ fn: 'ask_delivered', args: { id: a.id, upto: a.upto, delivered_to: i.actor, reminder: a.reminder } });
        if (read.length) marks.push({ fn: 'broadcast_seen', args: { machine: M, pane: PANE, upto: Math.max(...read) } });
        // the answer as pushed (#1346): one changed meanwhile stays answered and goes in the next push
        for (const a of i.answers) marks.push({ fn: 'answer_delivered', args: { id: a.id, delivered_to: i.actor ?? `${PANE}@${M}`, actor: 'relay', sent_back_at: null, answered_at: a.answered_at ?? null } });
        // only the send-back pushed: one rewritten (or sent back again) since stays as it is
        for (const s of i.sent_back ?? []) marks.push({ fn: 'answer_delivered', args: { id: s.id, delivered_to: i.actor ?? `${PANE}@${M}`, actor: 'relay', sent_back_at: s.at } });
        if (marks.length || receipt) {
          const actor = i.actor ?? SEAT, project = i.project ?? null;
          if (!receipt || receipt.scope.actor !== actor || receipt.scope.project !== project)
            receipt = { key, at: Date.now(), scope: { machine: M, pane: PANE, actor, project }, marks: [] };
          receipt.at = Date.now();
          receipt.after = Math.max(receipt.after ?? 0, Number(i.last_event));
          for (const m of marks) {
            const old = receipt.marks.find((x) => cursorMark(x) && x.fn === m.fn);
            if (old?.fn === 'broadcast_seen') old.args.upto = Math.max(Number(old.args.upto), Number(m.args.upto));
            else if (!old) receipt.marks.push(m);
          }
          receiptSaved = false;
          saveReceipt(receipt);
          if (!await flushReceipt()) { retryTimer = setTimeout(check, Math.max(2000, boardBusy.left())); return; }
        }
        if (push) log(`pushed ${i.hold ? `(held ${step.held}) ` : ''}${i.asks?.length ?? 0} asks, ${i.bugs?.length ?? 0} bugs, ${i.huddles?.length ?? 0} huddle lines, ${i.messages.length} messages, ${i.answers.length} answers, ${i.sent_back?.length ?? 0} sent back, ${i.events.length} events, ${i.broadcasts.length} broadcasts, ${i.next_work.length} next, ${i.memory?.length ?? 0} memory`);
      }
      else for (const m of marks) await mark(m.fn, m.args, own.marks);
      requireSeat();
      after = Number(i.last_event);
      if (!receipt) clearPasted();
      // #6667: a whole check: whatever waited went through, so the seat is not stuck (a board without relay_fault: no fault)
      if (faultOnBoard) {
        faultOnBoard = false; undeliverable = undefined;
        await call('relay_fault', { machine: M, pane: PANE, why: null }, board).catch(() => {});
      }
      await sendCode();
      // #6687: the board left lines for the next read: read them now, not at the next poll. Only after a push: a read
      // that pushed nothing (all of it pasted before) waits for the mark retry or the poll, never spins
      if (i.more === true && push) again = true;
    } while (again && !restarting && !stopping);
    // said once: without this line a log whose last words are a failure reads as a relay that died there (#4942)
    if (failed && heard) {
      log(`reading the board again after ${failed} failed checks over ${Math.round((Date.now() - failedSince) / 1000)} s`);
      failed = 0;
      clearTimeout(retryTimer);
    }
  } catch (e: any) {
    if (e === STOPPED || leaving || lockPid() !== process.pid) { log('check stopped: relay leaving or seat lock taken'); return; }
    // #6667: said once when it failed (cannotDeliver), and no early retry: the same lines would fail the same way
    if (e === UNDELIVERABLE || e?.permanent === true) return;
    // #4942: and sooner than the 30 s poll, after 2, 4, 8 and 16 s. Never once a push began: each retry would send it again.
    // #6669: a 429 that said when is read again then, with a random spread, and logged as the board being busy
    if (!failed++) failedSince = Date.now();
    const wait = nextRead(e, failed);
    // board asleep or inbox busy: the next notify or poll retries. 42883: the board has no such function yet
    log(refusedWords(e, wait) ?? `check failed: ${e?.message}${e?.code === '42883' ? ' (the board is older than this code: deploy the board first)' : ''}`);
    clearTimeout(retryTimer);
    if (!sending && (failed <= 4 || e?.retryAfter > 0)) retryTimer = setTimeout(() => { check(); }, wait);
  } finally {
    busy = false;
    checkPushing = false;
    checkDone = undefined;
    finish();
    // A bounded drain can overrun on a slow mark. Retry as soon as that check ends, even between watchdog ticks.
    if (restarting && !stopping) queueMicrotask(watchdog);
  }
}

const soon = noticeWake(check); // #4935 & #3219: debounce + 1 s floor + 0-500 ms jitter
// #3219: skip notices targeted to another project only while this pane's binding is freshly vouched (fail-open when
// unbound, stale, or invalidated by cb_bind / iam / reconnect)
const vouchedProject = () => (binding && Date.now() - binding.at < 35_000 ? binding.project : null);
const onNotice = (payload: unknown) => {
  if (noticeForProject(payload, vouchedProject())) soon();
};

if (own.db) {
  await own.db.listen('cb', onNotice, soon).catch((e) => log(`listen failed: ${e?.message}`));
  await own.db.listen('cb_bind', bindNotice, () => { forget(); check(); })
    .catch((e) => log(`listen cb_bind failed: ${e?.message}`));
} else {
  // 'listen': the stream (re)started, so notices may have been missed
  followStream(own.api!, ['cb', 'cb_bind'], (channel, data) => {
    if (channel === 'listen') { forget(); check(); }
    else if (channel === 'cb_bind') bindNotice(data);
    else onNotice(data);
  }, log);
}
log(`relay ${VERSION} up for ${PANE}@${M}${own.api ? ', on the worker API' : ''}`);
// #4630: the copies the last relay in this pane left (read once, by the lock holder only), before the first read
orphans = readCopies(HELD, Date.now());
sweepHeld(tmpdir(), Date.now()); // review 106 L2: other panes' files too old to push
if (orphans.length) log(`found ${copyCount(orphans)} held notices from the last relay in this pane`);
// Board updates reach running sessions: when this code changes (and has settled), hand over to a fresh relay.
const version = () => CODE.map((f) => { try { return statSync(f).mtimeMs; } catch { return 0; } });
const born = version().join();
const RESTART_DRAIN_MS = 20_000;
// A completed check immediately revisits the watchdog. Failed persistence must wait for the next repair window,
// rather than turn that completion callback into a tight read/write loop while restart remains pending.
const RECEIPT_REPAIR_INTERVAL_MS = 2000;
let receiptRepairAt = 0;

// #3221 round 3 R1, #4630: a relay that exits leaves its copies in the seat's held file, so the next relay in this pane
// (a new agent's, started after this one left) still has them. The log says how many, never what.
function keepCopies() {
  if (lockPid() !== process.pid) return; // signal cleanup must not overwrite the next holder's notices
  const cs = [...orphans, ...(heldFor ? [heldFor] : [])], n = copyCount(cs);
  try { writeCopies(HELD, cs); if (n) log(`leaving: kept ${n} held notices for the next relay in this pane`); }
  catch { if (n) log(`leaving: dropped ${n} held notices (the held file could not be written)`); }
}

/** #6798: a relay that stops serving its seat (its agent gone, a signal) marks it not live at once, with no words, instead of
 *  letting it read as live for 90 s more. Only while this relay holds the seat; a new relay's first check-in undoes it. At
 *  most 3 s: an exit never waits on the board. */
let exitSaid = false; // paneGone said why on the board: markLeft keeps those words
async function markLeft() {
  if (exitSaid || lockPid() !== process.pid) return;
  let limit: NodeJS.Timeout | undefined;
  await Promise.race([call('relay_exit', { machine: M, pane: PANE, why: '' }, board), new Promise((r) => { limit = setTimeout(r, 3000); })])
    .catch((e: any) => log(`not marked down on the board: ${e?.code ?? e?.message}`))
    .finally(() => clearTimeout(limit));
}
/** The agent is gone: clear what it handed over, free the seat, and hand it to a new agent in the same pane if one
 *  wrote its endpoint meanwhile (its hook's relay child may have left on this relay's lock).
 *  seatTaken: the lock names another relay (this one's looked stale, or --restart cleared it). The agent may be alive
 *  and served by that relay, so its endpoint and the lock stay; this relay only closes its own bridge. */
let leaveDone: Promise<void> | undefined;
function leave(seatTaken = false): Promise<void> {
  if (leaveDone) return leaveDone;
  const oldSocket = lastSocket;
  log(seatTaken ? 'seat lock taken by another relay; exiting' : 'agent gone; exiting');
  return leaveDone = (async () => {
    try {
      await stopWork();
      if (seatTaken || lockPid() !== process.pid) { await unbridge(); return; }
      await markLeft();
      keepCopies();
      if (claude && oldSocket) clearClaudeEndpoint(M, PANE, oldSocket);
      release();
      await unbridge();
      if (await agentAlive()) { log('a new session holds the seat; handing over'); relaunch(); }
    } finally { process.exit(0); }
  })();
}

// #5190: keep the heartbeat independent of liveness queries and pending shutdown work.
// #4786: the model the seat really runs, once a minute, once the agent has been seen up
setInterval(() => {
  if (leaving || restarting || stopping || !watch.seenAlive) return;
  readRunningModel({ adapter, pane: PANE, read: (args) => realRun(null, args, 10_000), save: (model) => mark('seat_model', { machine: M, pane: PANE, model }) })
    .catch((e: any) => log(`running model not saved: ${e?.message ?? e}`));
}, 60_000);

// #6867: this machine's health (cli/host.ts), at most one reading every 5 minutes whichever of its relays asks. Async with
// timeouts: nothing here holds the relay. A board without cb.host_report (an older schema) only gets a log line.
// The folder once, at start: process.cwd() throws once a removed worktree was it, and an uncaught throw ends the relay.
const HOST_CWD = (() => { try { return process.cwd(); } catch { return homedir(); } })();
setInterval(() => {
  if (leaving || restarting || stopping) return;
  void reportHost({ machine: M, board: own.url, cwd: HOST_CWD, send: (reading) => call('host_report', { machine: M, reading }, board) })
    .then((r) => { if (r.startsWith('not sent')) log(`host reading ${r}`); }).catch(() => {});
}, 60_000);

// #5612: herdr pane move gives the seat's pane a new id. A relay that reaches its agent by herdr name looks for it every
// 10 s; found in another pane, it moves the seat's row there (cb.seat_move: binding and marks kept), leaves the old pane's
// files pointing on (pane-follow.ts, so cb in the seat's shells follows too) and starts again under the new id. A move the
// board refuses is said once (log, fault line) and the relay keeps serving here: herdr still reaches the agent by name.
const FOLLOW_MS = 10_000;
let followAt = 0, goneAt = 0;
// #5266: a restart or a pane follow launches the relay file on disk: ready when that is this relay's own code, or an edit that
// has settled (3 s) and whose exact version passed its load check (asked here, so the check starts)
const candidateReady = (v = version()) => v.join() === born || (Date.now() - Math.max(...v) > 3000 && loadReady(v.join()));
let notFollowing = '';
async function followPane(): Promise<boolean> {
  if (!HERDR_NAMED.has(adapter.kind) || !seat.herdrName || Date.now() < followAt) return false;
  followAt = Date.now() + FOLLOW_MS;
  touch(); // a herdr call can take 10 s: the lock stays fresh through it (a lock unseen for 15 s reads abandoned)
  let to: string | null = null;
  try { const r = realRun(null, ['agent', 'list'], 10_000); if (r.status === 0) to = locateSeat(JSON.parse(String(r.stdout ?? '')), { kind: adapter.kind, name: seat.herdrName }); } catch {}
  if (!to || to === PANE || readWhere(M, PANE).stuck === to) return false;
  if (!candidateReady()) { // R4: no state changes: the seat stays here, served by name, until the code on disk loads
    if (notFollowing !== to) log(`herdr moved this seat's pane ${PANE} to ${notFollowing = to}; not following until the changed relay code passes its load check`);
    return false;
  }
  let next: string = to;
  log(`herdr moved this seat's pane ${PANE} to ${to}; following it there`);
  await stopWork(); // no read runs past here: a read of the old pane would make it a row again
  if (lockPid() !== process.pid) { void leave(true); return true; }
  let b: any;
  try {
    [b] = await call('session_binding', { machine: M, pane: PANE }, board);
    if (b) await call('seat_move', { machine: M, from_pane: PANE, to_pane: to, actor: b.actor }, board).catch(async (e: any) => {
      // a reply lost after the commit: the row is at the new pane already
      const [there] = await call('session_binding', { machine: M, pane: to }, board).catch(() => []);
      if (there?.actor !== b.actor) throw e;
    });
    recordMove(M, PANE, to);
  } catch (e: any) {
    const msg = `herdr moved pane ${PANE} to ${to} but the seat could not follow (${e?.code ?? e?.message}): in the seat, HERDR_PANE_ID=${to} cb iam <its name>, then cb relay --restart`;
    log(msg);
    writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'PANE_MOVE_FAILED', msg, machine: M, pane: PANE,
      actor: seat.actor ?? null, agent: adapter.kind, release: codeNow()?.slice(0, 10), exit: 0 });
    try { writeWhere(M, PANE, { ...readWhere(M, PANE), stuck: to }); } catch {}
    next = PANE; // start again here, serving by name as before
  }
  keepCopies();
  if (next !== PANE) try { renameSync(HELD, join(tmpdir(), `cb-relay-${seatKey(M, next)}.held`)); } catch {} // none held: no file
  const asked = restartAgent(RESTART, process.pid, adapter.kind); // a restart that asked for another kind hands over as it (#7507)
  clearRestart(RESTART, process.pid);
  release();
  await unbridge();
  relaunch(next, asked);
  process.exit(0);
}
/** A relay that never found its agent, in a pane herdr no longer has (moved or closed): says so on its row (cb sessions
 *  shows the relay's exit line) and in its log, then leaves, instead of ending silently when its start grace runs out. */
async function paneGone(): Promise<boolean> {
  if (!HERDR_NAMED.has(adapter.kind) || seat.herdrName || Date.now() < goneAt) return false;
  goneAt = Date.now() + FOLLOW_MS;
  touch();
  try { if (paneNow(realRun(null, ['pane', 'get', PANE], 10_000)).state !== 'gone') return false; } catch { return false; }
  const why = PANE_GONE_WHY(adapter.kind, PANE);
  log(why);
  await call('relay_exit', { machine: M, pane: PANE, why }, board).then(() => { exitSaid = true; }, (e: any) => log(`exit line not sent: ${e?.code ?? e?.message}`));
  return true;
}

// #4610: a non-Claude seat's prestart starts this relay before herdr starts the agent: it waits for it (relay-seat.ts).
// A Claude relay starts from its session's hook, the agent already up: no grace, as before.
let ticking = false; // unbridge() is async: one exit, not one per tick (leaving, above)
let stayed: string | undefined; // why waiting code is not started, said once
let watch: Watch = { dead: 0, seenAlive: false, startedAt: claude ? -Infinity : Date.now() };
let rejectedCode = ''; // the watched files' version whose load check failed (a restart request against it is declined)
const loadReady = relayLoadGate(SELF, {
  settled: () => queueMicrotask(watchdog),
  rejected: (version) => {
    rejectedCode = version;
    log('relay code changed; load check failed; not restarting, keeping old relay');
    writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'RELAY_CODE_REJECTED',
      msg: 'changed relay code failed its load check; old relay keeps delivering',
      machine: M, pane: PANE, actor: seat.actor ?? null, agent: adapter.kind, release: codeNow()?.slice(0, 10), exit: 0 });
    void (async () => {
      const row = await mark('refusal_targets', { machine: M, pane: PANE });
      if (!row?.project) return;
      for (const to of (row.to ?? []).filter((actor: string) => actor !== row.actor))
        await mark('tell', { to_actor: to, actor: row.actor,
          message: `${row.actor}'s relay code reload was rejected: its load check failed. The old relay keeps delivering. Restore or fix the changed code; it will be checked again after the next change.` });
    })().catch(() => log('relay code rejection could not be reported to the board'));
  },
});
async function watchdog() {
  if (leaving || ticking) return;
  ticking = true;
  try {
    if (lockPid() !== process.pid) { void leave(true); return; }
    touch();
    const alive = await agentAlive();
    if (leaving) return;
    if (lockPid() !== process.pid) { void leave(true); return; }
    const step = watchdogStep(watch, alive, Date.now());
    if (!alive && step.state.dead === 1 && watch.dead === 0) log('watchdog: agent not alive (leaves if the next reading agrees)');
    watch = step.state;
    if (alive) {
      // #4379: another session took the seat (a new Claude in this pane): drop the binding held for the last one at
      // once, so no cb call of the new session is handed it, and let the board reset the row now, not at the next poll
      if (lastSession !== undefined && sessionNow() !== lastSession) { log('a new session in the seat; checking'); forget(); check(); }
    }
    if (step.leave) { void leave(); return; }
    if (!alive && await paneGone()) { void leave(); return; }
    if (stopping) return;
    if (alive && !restarting && !busy && !receipt && await followPane()) return;
    const v = version(), differs = v.join() !== born, settled = Date.now() - Math.max(...v) > 3000, newCode = differs && settled;
    // new code, or .env or the key file now naming another way to the board (page 3222 3.8)
    const requested = restartRequested(RESTART, process.pid, STARTED_AT);
    const next = restartFor(via, newCode || requested);
    if (!next || 'stay' in next) { restarting = false; restartDeferred = false; }
    if (next && 'stay' in next && stayed !== next.stay) log(`relay code changed; not restarting: ${stayed = next.stay}`);
    if (next && 'restart' in next) {
      // #5266 review: whatever asks for it (new code, a restart request, another transport), a restart launches the file on disk:
      // while that is not this relay's own code, it waits until the edit has settled and that exact version loads
      if (!candidateReady(v)) {
        restarting = false; restartDeferred = false;
        // declined, not left to expire: cb relay --restart would force the failed file in after its grace
        if (requested && rejectedCode === v.join()) { declineRestart(RESTART, process.pid); log('relay restart request declined: the changed relay code failed its load check; keeping old relay'); }
        return;
      }
      if (!restarting) { log(`${requested ? 'relay restart requested' : next.restart}; restarting`); restartStarted = Date.now(); restarting = true; }
      // #5190: keep the intent sticky, but never await a drain inside this watchdog. Ownership, liveness and session
      // checks continue every tick. The check's finally triggers another tick as soon as its marks finish.
      if (busy || (receipt && !receiptSaved)) {
        if (!busy && receipt && !receiptSaved && Date.now() >= receiptRepairAt) {
          receiptRepairAt = Date.now() + RECEIPT_REPAIR_INTERVAL_MS;
          void check(true);
        }
        if (!restartDeferred && Date.now() - restartStarted >= RESTART_DRAIN_MS) {
          log('restart deferred: in-flight check has not finished; keeping relay');
          restartDeferred = true;
        }
        return;
      }
      keepCopies();
      const asked = restartAgent(RESTART, process.pid, adapter.kind); // a restart that asked for another kind hands over as it (#7507)
      clearRestart(RESTART, process.pid);
      release(); leaving = true;
      unbridge().finally(() => { relaunch(PANE, asked); process.exit(0); });
      return;
    }
  } finally { ticking = false; }
}
setInterval(watchdog, 2000);
// A signal must end the process even if both receipt persistence and post-paste marks are unavailable (#5190 c).
// A repeated line after that double failure is preferable to a relay outliving its pane and holding the seat.
const SIGNAL_DRAIN_MS = 20_000;
let signalled = false;
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => {
  if (signalled) return;
  signalled = true; log(`stopped by ${s}; draining before exit`);
  // A single inbox can contain several sequential submissions; give a started push the explicit-restart grace.
  const drainMs = checkPushing ? RESTART_GRACE_MS : SIGNAL_DRAIN_MS;
  const limit = setTimeout(() => {
    if (pastedLines > 0) {
      const msg = `signal drain deadline: ${pastedLines} pasted lines lack complete marks; ids ${pastedIds.join(', ')}; replacement may re-paste; inspect the pane`;
      log(msg);
      writeFault({ src: 'relay', cmd: 'relay', kind: 'daemon', code: 'SIGNAL_DELIVERY_UNCONFIRMED', msg,
        machine: M, pane: PANE, actor: receipt?.scope.actor ?? seat.actor ?? null, agent: adapter.kind,
        release: codeNow()?.slice(0, 10), ms: drainMs, exit: 1 });
    } else log('signal drain deadline reached; exiting');
    leaving = true;
    keepCopies(); release();
    void unbridge();
    process.exit(1);
  }, drainMs);
  const finishSignal = async (code: number) => {
    await markLeft();
    keepCopies(); release(); await unbridge();
    clearTimeout(limit); // the same overall bound covers bridge cleanup too
    process.exit(code);
  };
  void stopWork().then(() => finishSignal(0), () => finishSignal(1));
});
// #5190: register safety polling before the initial receipt recovery, which may itself need a full retry budget.
await check();
// this session's cb calls run on this connection (bridge.ts): no connect of their own
unbridge = leaving || stopping || lockPid() !== process.pid ? async () => {} : await serveBridge(own.forward, key, own.url, log, {
  binding: heldBinding,
  served: (fn) => { if (fn === 'iam') { forget(); check(); } },
}).catch((e) => { log(`bridge failed: ${e?.message}`); return async () => {}; });
setInterval(check, 30_000); // safety net if a notify is missed while reconnecting
