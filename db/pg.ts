// Starts the private Postgres 16 cluster in .pgdata if it isn't running; creates it if missing. It takes a sign-in only
// with the password in .pgdata/cb-password (db/pg-auth.ts).
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { clusterPort, lockDown, newPassword, passwordFile, rememberCluster, requireOwn, savedPassword, savePassword, scramVerifier } from './pg-auth.ts';

const ROOT = join(import.meta.dirname, '..');
const PGDATA = join(ROOT, '.pgdata');
const BIN = process.env.CB_PG_BIN ?? 'C:/Program Files/PostgreSQL/16/bin';
export const pgCtl = join(BIN, 'pg_ctl.exe');

/** #4482: spawnSync with a deadline: a stalled child (initdb, pg_ctl, the port probe) throws in words instead of
 *  leaving a test run silent. A timed-out child throws, never returns: its null status read
 *  through `.status === 0` would be "not running" and start a second cluster. Windows ends only the direct child: a
 *  postmaster that pg_ctl started keeps running (node db/setup.ts --test --stop stops a worktree's). */
export function spawnWithin(cmd: string, args: string[], opts: SpawnSyncOptions, ms: number, what: string) {
  const r = spawnSync(cmd, args, { windowsHide: true, ...opts, timeout: ms }); // #4491: no console flash from a caller with none
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new Error(`${what} did not finish within ${ms / 1000} s`);
  return r;
}
// pg_ctl -w gives up by itself after 60 s (PGCTLTIMEOUT); initdb syncs every file it writes, slow on a busy disk
const QUICK = 30_000, START = 120_000, INITDB = 180_000;
const running = (dir: string) => spawnWithin(pgCtl, ['-D', dir, 'status'], { stdio: 'ignore' }, QUICK, `pg_ctl status in ${dir}`).status === 0;

/** The private cluster is this repo's Windows Postgres: a board on Linux (the VPS's container) or pointed at another
 *  machine's database (CB_DATABASE_URL) has nothing to start. */
export function ownsPg(url: string): boolean {
  const u = new URL(url);
  return process.platform === 'win32' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname) && (u.port || '5432') === '5434';
}

/** adopt: a server already answering on the port counts as ours (the main checkout's dev cluster). A worktree's test
 *  cluster passes false: it must be its own .pgdata, never whichever cluster happens to serve the port (#4413).
 *  #4946: a cluster in `dir` made before it asked for a password is given one here. Only ever the one in `dir`, and only
 *  once the live server has said that its data folder is `dir`. An adopted server of another checkout is never changed,
 *  and is refused while it takes sign-ins without a password. */
export function ensurePg(dir = PGDATA, port = 5434, adopt = true): void {
  if (adopt && answers(port)) {
    const mine = existsSync(join(dir, 'PG_VERSION')) && clusterPort(dir) === port ? askServer(dir, port) : undefined;
    if (!mine?.as) return refuseOpen(port);
    requirePassword(dir, port, mine.as);
    rememberCluster(port, dir); // other checkouts use the dev cluster too: where its password is
    return;
  }
  if (!existsSync(join(dir, 'PG_VERSION'))) create(dir);
  if (!running(dir)) {
    requireOwn(dir); // the server runs what this folder's settings say, as this user
    start(dir, port, adopt);
  }
  const at = clusterPort(dir) ?? port;
  if (!takesNoPassword(dir) && !savedPassword(dir)) return; // given a password some other way: nothing to do here
  // pg_ctl status only says that some process has postmaster.pid's number: after a crash it can be another cluster's
  const mine = askServer(dir, at);
  if (!mine.as) {
    throw new Error(`the server on 127.0.0.1:${at} is not the cluster in ${dir}, or refuses its password (it answered: ${mine.said}). Nothing was changed. `
      + `If no Postgres runs from that folder, its postmaster.pid is stale: delete ${join(dir, 'postmaster.pid')} and run this again.`);
  }
  requirePassword(dir, at, mine.as);
  rememberCluster(at, dir); // other checkouts may use it (5434, served by whichever started it): where its password is
}

function create(dir: string): void {
  requireOwn(dir); // before it is made: whoever owns the folder it goes in could swap it
  mkdirSync(dir, { recursive: true });
  lockDown(dir);
  const password = newPassword();
  // initdb wants an empty folder, so it reads the password from a file elsewhere, closed to others like the cluster
  const stage = mkdtempSync(join(tmpdir(), 'cb-pgpw-'));
  try {
    lockDown(stage);
    writeFileSync(join(stage, 'password'), `${password}\n`);
    const i = spawnWithin(join(BIN, 'initdb.exe'), ['-D', dir, '-U', 'cb', '--auth=scram-sha-256', `--pwfile=${join(stage, 'password')}`, '-E', 'UTF8'],
      { stdio: 'pipe', encoding: 'utf8' }, INITDB, `initdb in ${dir} (delete that folder before the next try)`);
    // #4401: an initdb that never started has no output: say why, and where it was looked for
    if (i.status !== 0) {
      const hint = (i.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? ` (no initdb.exe in ${BIN}: set CB_PG_BIN to PostgreSQL's bin folder)` : '';
      const why = i.error ? `${i.error.message}${hint}` : (i.stderr || i.stdout);
      throw new Error(`could not create Postgres cluster in ${dir}: ${why}`);
    }
  } finally { rmSync(stage, { recursive: true, force: true }); }
  savePassword(dir, password);
}

/** How to sign in as cb: with no password, or with one by SCRAM and nothing else. */
type SignIn = { password: string; scram: boolean };
const NO_PASSWORD: SignIn = { password: '', scram: false };
const bySCRAM = (password: string): SignIn => ({ password, scram: true });

/** psql as cb, with exactly this password and never one from a password file or a prompt. With a password, PostgreSQL
 *  16's require_auth refuses every other kind of sign-in: whatever holds the port is never sent the password itself. */
function psql(port: number, statement: string, how: SignIn) {
  return spawnWithin(join(BIN, 'psql.exe'), ['-X', '-w', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', String(port), '-U', 'cb', '-d', 'postgres', '-Atq', '-f', '-'],
    { input: statement, encoding: 'utf8', env: { ...process.env, PGPASSWORD: how.password, PGPASSFILE: 'NUL', PGCONNECT_TIMEOUT: '10',
      PGSSLMODE: 'disable', PGREQUIREAUTH: how.scram ? 'scram-sha-256' : undefined } }, QUICK, `psql on port ${port}`);
}

export const samePath = (a: string, b: string) => {
  const real = (p: string) => { try { return realpathSync.native(p).toLowerCase(); } catch { return resolve(p).toLowerCase(); } };
  return real(a) === real(b);
};
const takesNoPassword = (dir: string) => readFileSync(join(dir, 'pg_hba.conf'), 'utf8').search(TRUST) >= 0;

/** Asks the live server on the port which data folder it serves. `as`: how it was reached, only when that is `dir`. */
function askServer(dir: string, port: number): { as?: SignIn; said: string } {
  const password = savedPassword(dir);
  // without a password first where the folder's rules allow it: that sends nothing secret
  const ways = [...(takesNoPassword(dir) ? [NO_PASSWORD] : []), ...(password ? [bySCRAM(password)] : [])];
  let said = 'nothing';
  for (const how of ways) {
    const r = psql(port, 'show data_directory', how);
    const folder = String(r.stdout ?? '').trim();
    if (r.status === 0 && samePath(folder, dir)) return { as: how, said: folder };
    said = r.status === 0 ? `its data folder is ${folder}` : String(r.stderr || r.error?.message).trim();
  }
  return { said };
}

// a pg_hba.conf line whose method is trust (initdb --auth=trust wrote one per kind of connection)
const TRUST = /^([ \t]*(?:local|host[a-z]*)[ \t][^#\r\n]*[ \t])trust(?=[ \t]*(?:#|\r?$))/gm;

/** Converts a cluster that takes sign-ins without a password: close its folder, set a password, then require it. Each
 *  step may be repeated: pg_hba.conf changes last, so a run cut short is finished by the next one. */
function requirePassword(dir: string, port: number, how: SignIn): void {
  if (!takesNoPassword(dir)) return;
  const hba = join(dir, 'pg_hba.conf');
  const rules = readFileSync(hba, 'utf8');
  lockDown(dir);
  const password = savePassword(dir);
  const set = psql(port, `alter role cb password '${scramVerifier(password)}';`, how);
  if (set.status !== 0) {
    throw new Error(`could not give the Postgres in ${dir} a password, so it still takes sign-ins without one: ${set.stderr || set.error?.message}`);
  }
  writeFileSync(hba, rules.replace(TRUST, '$1scram-sha-256'));
  spawnWithin(pgCtl, ['-D', dir, 'reload'], { stdio: 'ignore' }, QUICK, `pg_ctl reload in ${dir}`);
  if (psql(port, 'select 1', NO_PASSWORD).status === 0) throw new Error(`the Postgres in ${dir} still takes sign-ins without a password: look at ${hba}`);
  const signedIn = psql(port, 'select 1', bySCRAM(password));
  if (signedIn.status !== 0) throw new Error(`the Postgres in ${dir} now refuses its own password (${passwordFile(dir)}): ${signedIn.stderr}`);
  console.error(`the Postgres in ${dir} (port ${port}) now needs a password, kept in ${passwordFile(dir)}. This checkout's cb, server and tests read it by themselves. `
    + 'A checkout or release older than #4946 now fails there with "no password supplied": merge main into it, or until then set PGPASSWORD in its shell to the line in that file.');
}

/** The folders of this repository's worktrees, as git lists them (the main checkout too); none where there is no git. */
export function ownWorktrees(root: string): string[] {
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined };
  const r = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', env, windowsHide: true, timeout: QUICK });
  return r.status === 0 ? [...r.stdout.matchAll(/^worktree (.+?)\r?$/gm)].map((m) => resolve(m[1]!)) : [];
}

/** Why an open cluster is refused. `folder` is only what whatever answers on the port says, and anyone may answer there:
 *  it is never repeated and no command is built from it. A command is given only when it names a worktree git knows, and
 *  is then built from git's spelling of it. */
export function openRefusal(port: number, folder: string, trees: string[]): string {
  const refused = `the Postgres on 127.0.0.1:${port} takes sign-ins without a password, from any user of this PC, so it is not used. Its databases stay as they are.`;
  const tree = trees.find((t) => samePath(join(t, '.pgdata'), folder));
  if (!tree) {
    return `${refused} It is not a cluster of any worktree of this repository, so no command is given for it: stop that cluster from where it was started, `
      + `or have it ask for a password (netstat -ano shows which process listens on the port).`;
  }
  // a checkout with this code gives its own cluster a password and keeps it running; any other can only be stopped
  const fix = existsSync(join(tree, 'db', 'pg-auth.ts')) ? `node "${join(tree, 'db', 'setup.ts')}" --test` : `"${pgCtl}" -D "${join(tree, '.pgdata')}" stop`;
  return `${refused} It is the cluster of the checkout ${tree}. Run: ${fix}`;
}

/** #4946: another checkout's cluster that takes sign-ins without a password is not used: using it would keep the hole
 *  open. It is that checkout's to change. Only this repo's kind of cluster (.pgdata): one started by hand is its owner's. */
function refuseOpen(port: number): void {
  const r = psql(port, 'show data_directory', NO_PASSWORD);
  const folder = String(r.stdout ?? '').trim();
  if (r.status === 0 && basename(folder) === '.pgdata') throw new Error(openRefusal(port, folder, ownWorktrees(ROOT)));
}

function start(dir: string, port: number, adopt: boolean): void {
  // stdio 'ignore': the postmaster inherits pg_ctl's handles, so a pipe here never closes and spawnSync hangs.
  const log = join(dir, 'server.log');
  // A worktree's cluster listens on 127.0.0.1 only (the test URL's host): with the default 'localhost', a port another
  // program held on 127.0.0.1 still "started" on ::1, and the tests reached that program (#4413).
  const opts = adopt ? `-p ${port}` : `-p ${port} -c listen_addresses=127.0.0.1`;
  // #4491: the 5434 dev cluster too (setup, seed, the server, cb): a piped command that started it held its pipe
  const r = startInheritingNothing(['-D', dir, '-o', opts, '-l', log, '-w', 'start'], `pg_ctl start in ${dir} (its log: ${log})`);
  // #4491 M2: PowerShell that did not run is said as such, never as a Postgres failure with nothing in its log
  if (r.error) throw new Error(`could not start Postgres in ${dir}: ${POWERSHELL} did not run (${r.error.message})`);
  // judged by pg_ctl status: PowerShell's exit code for a quickly ended process can read 0
  if (r.status !== 0 || !running(dir)) throw new Error(`could not start Postgres in ${dir}; see ${log}`);
}

// #4491 M2: by full path, never from PATH (a stripped env has none): Windows PowerShell 5.1 is in every Windows 10/11
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** #4482: every process on the way to the postmaster (node, pg_ctl, cmd) is created with handle inheritance on, so the
 *  postmaster also holds every inheritable handle above it. Run from a Git Bash pipeline (`node --test ... | tail`) that
 *  includes the pipe the shell reads: the run that started a worktree's test cluster never returned, its tests long
 *  done, until the cluster stopped; a rerun (cluster already up) passed. Start-Process (ShellExecute) creates pg_ctl
 *  with no inherited handle. Every start goes this way (#4491): the worktree test clusters and the 5434 dev cluster. */
function startInheritingNothing(args: string[], what: string) {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const line = args.map((a) => `"${a}"`).join(' ');
  // $p.Handle: read before the exit, so ExitCode is kept; never -Wait, which waits for the postmaster too
  const ps = `$p = Start-Process -FilePath ${q(pgCtl)} -ArgumentList ${q(line)} -WindowStyle Hidden -PassThru; $null = $p.Handle; $p.WaitForExit(); exit $p.ExitCode`;
  return spawnWithin(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
    { stdio: 'ignore', env: { ...process.env, PGPASSWORD: undefined } }, START, what); // the server needs no client password
}

const answers = (port: number) =>
  spawnWithin(join(BIN, 'pg_isready.exe'), ['-h', '127.0.0.1', '-p', String(port)], { stdio: 'ignore' }, QUICK, `pg_isready on port ${port}`).status === 0;

/** #4413: a Windows worktree tests against its own cluster (its .pgdata, its own port). All worktrees used to share
 *  127.0.0.1:5434, served by whichever worktree's cluster started first: eight parallel runs ran out of its 100
 *  connections ("too many clients") and failed when that cluster was in crash recovery. The main checkout, and every
 *  other platform (Postgres started by hand), keep 5434.
 *  #4756: so does a PC runner job's checkout (CB_RUNNER_JOB=1, cli/recipes.ts jobEnv). A slot is a clone, not a
 *  worktree: on 5434 its --test started a cluster that --test --stop never stopped, and the next job's git clean failed
 *  on the open server.log; other slots, and the main checkout, shared that port. */
export function ownTestPg(root = ROOT, platform = process.platform, env = process.env): boolean {
  return platform === 'win32' && (env.CB_RUNNER_JOB === '1' || (statSync(join(root, '.git'), { throwIfNoEntry: false })?.isFile() ?? false));
}

/** Where a worktree's port search starts: FNV-1a of its path, so the same worktree gets the same port each run. */
export function testPortStart(root: string): number {
  let h = 2166136261;
  for (const c of root.toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return 15435 + (h % 1000);
}

// Any program that accepts a TCP connection on 127.0.0.1 holds the port (pg_isready reports "no response" for a
// non-Postgres listener exactly as for an empty port); only a refused connection is free. A refused port must also bind:
// one in a Windows excluded range refuses connections but cannot be listened on. One child checks the window.
const FIRST_FREE = `const net = require('node:net'); const [s, n] = process.argv.slice(1).map(Number);
const binds = (p) => new Promise((r) => { const v = net.createServer(); v.once('error', () => r(false)); v.listen(p, '127.0.0.1', () => v.close(() => r(true))); });
(async () => { for (let p = s; p < s + n; p++) {
  const taken = await new Promise((r) => { const c = net.connect({ host: '127.0.0.1', port: p }); c.setTimeout(3000);
    c.once('connect', () => { c.destroy(); r(true); }); c.once('timeout', () => { c.destroy(); r(true); });
    c.once('error', (e) => r(e.code !== 'ECONNREFUSED')); });
  if (!taken && await binds(p)) { console.log(p); return; } } })();`;

/** The port a test run on this checkout uses: 5434; for a worktree, the port its running cluster listens on, else
 *  CB_TEST_PG_PORT (test/helpers.ts sets it, so its db/setup.ts --test child picks the same port), else the first free
 *  one from testPortStart (15435-16453: below Windows' excluded dynamic ranges). */
export function testPgPort(root = ROOT, platform = process.platform, env = process.env): number {
  if (!ownTestPg(root, platform, env)) return 5434;
  const dir = join(root, '.pgdata');
  if (running(dir)) {
    const port = Number(readFileSync(join(dir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[3]);
    if (port > 0) return port;
  }
  if (root === ROOT && Number(process.env.CB_TEST_PG_PORT) > 0) return Number(process.env.CB_TEST_PG_PORT);
  const start = testPortStart(root);
  // 20 ports at up to 3 s each
  const port = Number(spawnWithin(process.execPath, ['-e', FIRST_FREE, String(start), '20'], { encoding: 'utf8' }, START, `the free-port search from ${start}`).stdout);
  if (port > 0) return port;
  throw new Error(`no free port for this worktree's test Postgres in ${start}-${start + 19}: other programs hold all of them`);
}

/** The test database's URL: CB_TEST_DB on this checkout's test cluster. */
export function testDbUrl(db = process.env.CB_TEST_DB ?? 'claude_board_test', root = ROOT): string {
  return `postgres://cb@127.0.0.1:${testPgPort(root)}/${db}`;
}

/** Starts the test cluster: a worktree's own (never another's), else the board's as before (ownsPg). */
export function ensureTestPg(url: string, root = ROOT): void {
  if (ownTestPg(root)) {
    ensurePg(join(root, '.pgdata'), Number(new URL(url).port), false);
    touchTestPg(root);
    reapEvery(root);
  } else if (ownsPg(url)) ensurePg();
}

/** #6897: every test run's setup stops the other worktrees' clusters that went unused, at most once in REAP_EVERY_MIN
 *  minutes on this PC (one stamp file, shared by all worktrees). Never fails the run it rides on. */
const REAP_EVERY_MIN = 10;
function reapEvery(root: string): void {
  try {
    const stamp = join(tmpdir(), 'cb-pg-reap-stamp');
    if (Date.now() - (statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0) < REAP_EVERY_MIN * 60_000) return;
    writeFileSync(stamp, String(Date.now()));
    const r = reapIdle(root, Number(process.env.CB_TEST_PG_IDLE_MIN) || IDLE_MIN);
    for (const t of r.stopped) console.error(`stopped the unused test Postgres of ${t} (restarts at its next test run)`);
  } catch (e: any) { console.error(`idle test clusters not checked: ${String(e?.message ?? e).slice(0, 200)}`); }
}

// #4922: when a server process dies, the postmaster logs this, ends every connection and recovers; whatever runs
// meanwhile fails with "the database system is in recovery mode". Only the server's own LOG line counts.
const CRASHED = /\] LOG:\s+terminating any other active server processes\s*$/;
const WENT = /\] LOG:\s+.*\(PID (\d+)\) (?:exited with exit code|was terminated)/;
const OWN_ERROR = /\] (?:PANIC|FATAL):/;

/** One line per crash in a cluster's log (the first three): the process that went and its own last PANIC or FATAL. */
export function databaseLost(log: string): string[] {
  const lines = log.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length && out.length < 3; i++) {
    if (!CRASHED.test(lines[i]!)) continue;
    // the line naming the process is just above, at most a DETAIL line between them
    let j = i - 1;
    while (j > i - 3 && j >= 0 && !WENT.test(lines[j]!)) j--;
    const pid = WENT.exec(lines[j] ?? '')?.[1];
    const own = pid && lines.slice(Math.max(0, j - 200), j).findLast((l) => l.includes(`[${pid}] `) && OWN_ERROR.test(l));
    const cause = pid ? `${lines[j]!.slice(0, 300)}; ${own ? `its own last error: ${own.slice(0, 300)}` : 'it logged no error of its own'}`
      : (lines[i - 1] ?? '').slice(0, 300);
    out.push(`database lost: the test Postgres crashed and restarted during this run, so failures from then on may not be real. ${cause}`);
  }
  return out;
}

/** Stops a worktree's test cluster: run it before removing the worktree (a running Postgres holds the folder). The
 *  message starts with what the cluster's log says was lost, read before the stop (which can fail after a crash) and
 *  before the runner's next job deletes .pgdata. */
export function stopTestPg(root = ROOT): { ok: boolean; message: string } {
  if (!ownTestPg(root)) return { ok: true, message: 'no test cluster of its own here (not a Windows worktree or runner job)' };
  const dir = join(root, '.pgdata');
  const log = join(dir, 'server.log');
  const lost = existsSync(log) ? databaseLost(readFileSync(log, 'utf8')) : [];
  const say = (m: string) => [...lost, m].join('\n');
  if (!running(dir)) return { ok: true, message: say(`no test cluster running in ${dir}`) };
  const r = spawnWithin(pgCtl, ['-D', dir, 'stop', '-w'], { encoding: 'utf8' }, START, `pg_ctl stop in ${dir}`);
  return { ok: r.status === 0, message: say((r.stdout || r.stderr || r.error?.message || '').trim()) };
}

// #6897: a worktree's test cluster runs until someone stops it; 36 of them (216 processes) ran at once on one night. Each
// probe is a parameter so the rule is tested without a Postgres.
export const IDLE_MIN = 30;
export type ClusterProbe = {
  worktrees: () => string[];
  isMain: (tree: string) => boolean;
  running: (tree: string) => boolean;
  port: (tree: string) => number;
  /** client connections now, or null when they cannot be counted */
  clients: (tree: string, port: number) => number | null;
  /** when the cluster was last started or used by a test run, ms */
  lastUsed: (tree: string) => number;
  stop: (tree: string) => boolean;
};
export type ClusterRow = { tree: string; port: number; clients: number | null; idleMin: number };

const usedFile = (tree: string) => join(tree, '.pgdata', 'cb-last-used');
/** Marks a test run on this checkout's cluster (test/helpers.ts, at every freshDb). */
export function touchTestPg(root = ROOT): void {
  if (ownTestPg(root)) try { writeFileSync(usedFile(root), String(Date.now())); } catch { /* a read-only folder: the start time still counts */ }
}

const real: ClusterProbe = {
  worktrees: () => ownWorktrees(ROOT),
  // the main checkout's .git is a folder: its 5434 cluster is the board's dev one, never ours to stop
  isMain: (t) => !(statSync(join(t, '.git'), { throwIfNoEntry: false })?.isFile() ?? false),
  running: (t) => existsSync(join(t, '.pgdata', 'postmaster.pid')) && running(join(t, '.pgdata')),
  port: (t) => Number(readFileSync(join(t, '.pgdata', 'postmaster.pid'), 'utf8').split(/\r?\n/)[3]),
  clients: (t, port) => {
    const dir = join(t, '.pgdata');
    const as = askServer(dir, port).as;
    if (!as) return null;
    const r = psql(port, "select count(*) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()", as);
    const n = Number(String(r.stdout ?? '').trim());
    return r.status === 0 && Number.isInteger(n) ? n : null;
  },
  lastUsed: (t) => Math.max(...['cb-last-used', 'postmaster.pid'].map((f) => statSync(join(t, '.pgdata', f), { throwIfNoEntry: false })?.mtimeMs ?? 0)),
  stop: (t) => spawnWithin(pgCtl, ['-D', join(t, '.pgdata'), 'stop', '-w'], { stdio: 'ignore' }, START, `pg_ctl stop in ${t}`).status === 0,
};

/** The running test clusters of this repository's worktrees other than `root` and the main checkout. idleMin is 0 while a
 *  client is connected or the clients cannot be counted: a cluster is never judged idle on a guess. */
export function clusterReport(root: string, p: ClusterProbe = real, now = Date.now()): ClusterRow[] {
  const rows: ClusterRow[] = [];
  for (const tree of p.worktrees()) {
    if (p.isMain(tree) || samePath(tree, root) || !p.running(tree)) continue;
    const port = p.port(tree), clients = p.clients(tree, port);
    rows.push({ tree, port, clients, idleMin: clients === 0 ? Math.max(0, Math.floor((now - p.lastUsed(tree)) / 60_000)) : 0 });
  }
  return rows;
}

/** Stops every cluster of clusterReport that has had no client and no test run for `limitMin` minutes. dryRun: only says
 *  which. A stopped cluster restarts by itself at the next test run there (about 5-40 s). */
export function reapIdle(root: string, limitMin = IDLE_MIN, p: ClusterProbe = real, now = Date.now(), dryRun = false) {
  if (!(limitMin >= 1)) throw new Error('the idle limit is at least 1 minute: a shorter one would stop a cluster a test run is about to use');
  const out = { stopped: [] as string[], failed: [] as string[], kept: [] as ClusterRow[] };
  for (const row of clusterReport(root, p, now)) {
    if (row.idleMin < limitMin) out.kept.push(row);
    else if (dryRun || p.stop(row.tree)) out.stopped.push(row.tree);
    else out.failed.push(row.tree);
  }
  return out;
}
