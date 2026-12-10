import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import pgClient from 'postgres';
import { testDbUrl, touchTestPg } from '../db/pg.ts';
import { localAuth } from '../db/pg-auth.ts';
import { loadRoleTexts } from '../db/roles.ts';

// CB_TEST_DB lets parallel worktrees test without wiping each other's data. On Windows a worktree also gets its own
// cluster and port (#4413: they shared 5434 and its 100 connections); the main checkout and other platforms use 5434.
export const TEST_URL = testDbUrl();
process.env.CB_TEST_PG_PORT = new URL(TEST_URL).port; // its db/setup.ts --test child must pick the same port
// freshDb truncates every table: never anything but a test database (a VPS agent's CB_TEST_DB=claude_board would wipe the board)
if (!/^claude_board_test\w*$/.test(process.env.CB_TEST_DB ?? 'claude_board_test')) throw new Error(`CB_TEST_DB must start with claude_board_test, not "${process.env.CB_TEST_DB}"`);
process.env.CB_DATABASE_URL = TEST_URL;
// #4400: the servers the tests start read who counts as this PC from the env on each request (server/main.ts
// trustLocal). The deploy image sets HOST=0.0.0.0 and CB_TRUST_LOCAL=0, so a run there (or in any shell with either set)
// made every local test request a stranger: about 50 tests failed with 401. Clear them: the servers' defaults are what
// the tests are written for (a test about these settings, auth.test.ts, sets and clears its own).
delete process.env.HOST;
delete process.env.CB_TRUST_LOCAL;
delete process.env.CB_BEHIND_CLOUDFLARE;
// #6777: the cb and relay children never take the Claude session that runs the suite for their own. With its process id, a
// test pane herdr does not list is searched for the pane that runs that process (pane-follow.ts ownPane): the tests bound the
// developer's real pane. A test about it gives its own (pane-own.test.ts).
delete process.env.CLAUDE_PID;
// #6817: nor the seat's guard role. cb iam refuses a --role other than CB_ROLE and binds CB_ROLE when none is given, so a test
// that spreads process.env into its cb or relay child would run it as the developer's seat (a builder's run bound reviewers as builder).
delete process.env.CB_ROLE;
delete process.env.CB_CAPS; // #6854: nor its capabilities, which cb verdict reads the same way
delete process.env.CLAUDE_CODE_SESSION_ID;

/** #4946: how every test builds its own database client. This checkout's test cluster takes a password: it is asked for
 *  as the client connects, and only the cluster itself gets it. It is never put in TEST_URL or in PGPASSWORD, where any
 *  client would send it to whatever took the port. The children the tests start find it as cb does (server/db.ts). */
export const postgres = (url: string, options: Record<string, any> = {}) => pgClient(url, { ...options, ...localAuth(url) });
let ready = false;
// #4482: setup (cluster start, database, schema) took ~40 s on a loaded PC; past this it fails, in words, with what to
// run, instead of leaving the run silent (db/pg.ts gives each step its own deadline).
const SETUP_MS = 300_000;

function setupTestDb() {
  try {
    const r = spawnSync('node', ['db/setup.ts', '--test'], { stdio: 'pipe', timeout: SETUP_MS });
    if (r.error || r.status !== 0) throw r.error ?? Object.assign(new Error(`node db/setup.ts --test failed:\n${r.stderr}`), { stderr: r.stderr });
    // #4946: a cluster converted by this run says so here too, where the person running the tests sees it
    for (const line of String(r.stderr).split(/\r?\n/)) if (/needs a password|without a password/.test(line)) console.error(line);
  } catch (e: any) {
    const stalled = e?.code === 'ETIMEDOUT' ? `node db/setup.ts --test did not finish within ${SETUP_MS / 1000} s`
      : /(?:^|\n)Error: ([^\n]* did not finish within [^\n]*)/.exec(String(e?.stderr ?? ''))?.[1];
    if (!stalled) throw e;
    throw new Error(`the test database is not ready: ${stalled}. Stop this checkout's test cluster with node db/setup.ts --test --stop `
      + `and run the tests again (on Windows the cluster's log is ${join(import.meta.dirname, '..', '.pgdata', 'server.log')})`);
  }
}

/** Applies setup to the test DB (once per process) and wipes all cb tables. */
/** #3772: a connection of another database on the same Postgres that carries one of our application names, as another
 *  test run's relay would. It runs nothing but "select": the maintenance database is only somewhere else to be. */
export async function stranger(name: string) {
  const url = new URL(TEST_URL);
  url.pathname = '/postgres';
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {}, connection: { application_name: name } });
  const [{ pid }] = await sql`select pg_backend_pid() as pid`;
  return { pid: pid as number, end: () => sql.end() };
}

/** #7277: why a test that needs the test database should skip here, or false. A runner recipe with no database (the Mac's guard sets) has no
 *  Postgres at the test port, and only Windows starts a cluster of its own (db/setup.ts --test), so freshDb() fails there with ECONNREFUSED
 *  where the test never meant to say anything about this machine. On Windows a refusal is a real failure, never a skip; CB_TEST_REQUIRE_DB=1
 *  makes a missing database a failure anywhere (a runner that must have one). A skipped row says so in the run's summary. */
export async function noTestDb(url: string = TEST_URL, platform: string = process.platform, env: Record<string, string | undefined> = process.env): Promise<string | false> {
  if (platform === 'win32' || env.CB_TEST_REQUIRE_DB) return false;
  const { hostname, port } = new URL(url);
  const up = await new Promise<boolean>((ok) => {
    const s = connect({ host: hostname, port: Number(port) || 5432 });
    const done = (v: boolean) => { s.destroy(); ok(v); };
    s.setTimeout(2000, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  return up ? false : `no test database answers at ${hostname}:${port} here (a runner recipe without one): this row runs where there is one`;
}

export async function freshDb(...seats: string[]) {
  if (!ready) {
    setupTestDb();
    ready = true;
  }
  touchTestPg(); // #6897: a cluster in use is not stopped as unused
  // tests seed as Ahmed too: they connect as his dashboard does (sessions can't act as ahmed)
  const sql = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'cb-web' } });
  const tables = await sql`select tablename from pg_tables where schemaname = 'cb'`;
  // #4482: a lock held by a connection left from an earlier test fails the wipe in a minute instead of waiting forever
  if (tables.length) await sql.begin(async (tx: any) => {
    await tx`set local lock_timeout = '60s'`;
    await tx.unsafe(`truncate ${tables.map((t) => 'cb.' + t.tablename).join(', ')} restart identity cascade`);
  });
  // role texts as the files say (#4332): setup only seeds a missing role, so a test database kept from an older checkout
  // would otherwise hold old texts forever, and a test that edits one would leak it into the next
  await loadRoleTexts(sql, join(import.meta.dirname, '..', 'prompts', 'roles'));
  // #6854: the role library's built-ins, which the wipe took with every other table
  await sql`select cb._seed_roles()`;
  if (seats.length) await sql`
    insert into cb.sessions (machine, pane, actor, last_seen)
    select coalesce(nullif(split_part(a, '@', 2), ''), 'test'), a, a, now() - interval '1 day'
    from unnest(${seats}::text[]) a`;
  return sql;
}

/** Puts a person on a project (creating it), as Ahmed does on People: work reaches people only on their projects. */
export async function onProject(sql: any, user: string, project: string) {
  await sql`select cb.ensure_project(${project}), cb.user_project_add(${user}, ${project}, 'ahmed')`;
}
