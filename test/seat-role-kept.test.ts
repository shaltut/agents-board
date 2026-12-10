// #6729: a seat's role survived no restart of its agent. The relay of a restarted session reports a new session id, cb.inbox
// starts the row again as the relay's own (#4379: name, project and role cleared), and the seat's cb iam <name> <project>
// (no --role: the words every resume and help text give) then bound a "new" name with no role, so cb run refused it as no squad
// seat. Now the row remembers the binding the reset cleared, and the same name binding back to that pane and project gets
// its role and area again. Another name, or another project, starts clean as before.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.ensure_project('other')`;
  await sql`update cb.projects set squad = '{"roles": {"qa": {}}}'::jsonb where slug = 'demo'`;
  const pc = conn('cb-runner/pc');
  await pc`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${pc.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${pc.json(['pr'] as any)})`;
  // QA2 bound with a role, its relay running with session S1
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo', 'qa', 'claims')`;
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S1')`;
  const row = () => sql`select actor, project, role, area from cb.sessions where machine = 'pc' and pane = 'wV:p3'`.then((r: any) => r[0]);
  const run = () => conn('claude-session')`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, 'QA2@pc') as r`.then((r: any) => r[0].r);
  // after a bind (cb.iam clears the session id) the seat's relay reads once with its session, then its agent restarts
  const restart = async (from: string, to: string) => { await sql`select cb.inbox('pc', 'wV:p3', 0, ${from})`; await sql`select cb.inbox('pc', 'wV:p3', 0, ${to})`; };
  return { sql, row, run, restart };
}

test('a relay restart with the same session keeps the role (as before)', async () => {
  const { sql, row, run } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S1')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
  assert.ok((await run()).id);
});

test('a restarted session (new session id) that binds its name again without --role gets its role, area and project back; cb run takes it', async () => {
  const { sql, row, run, restart } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`; // the relay of the restarted session
  assert.deepEqual(await row(), { actor: 'wV:p3@pc', project: null, role: null, area: null }, 'the reset itself is unchanged (#4379)');
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
  assert.ok((await run()).id, 'cb run accepts the seat');
  // the name alone (cb iam QA2@pc, no project) gets the project back too
  await restart('S2', 'S3');
  assert.equal((await row()).actor, 'wV:p3@pc', 'the row was reset');
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
  // a role given wins
  await restart('S3', 'S4');
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo', 'builder')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'builder', area: 'claims' });
});

test('after the reset, another name or another project starts clean; what was remembered is used once', async () => {
  const { sql, row } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA9@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA9@pc', project: 'demo', role: null, area: null }, 'another name is a new seat');
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: null, area: null }, 'the memory went with the first bind');
  // another project
  const s = await setup();
  await s.sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`;
  await s.sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'other')`;
  assert.deepEqual(await s.row(), { actor: 'QA2@pc', project: 'other', role: null, area: null });
});

test('a project merged away after the reset: the remembered project follows the merge; one that no longer exists is not restored', async () => {
  const { sql, row, restart } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`;
  await sql`select cb.project_alias('demo', 'other')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc')`;  // was raw 23503 sessions_project_fkey
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'other', role: 'qa', area: 'claims' });
  // a remembered project that is gone (no foreign key on it) never reaches the sessions foreign key
  await restart('S2', 'S3');
  await sql`update cb.sessions set prev_project = 'gone' where machine = 'pc' and pane = 'wV:p3'`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: null, role: null, area: null });
});

test('the remembered binding is kept 6 hours from the reset: past that the bind starts clean', async () => {
  const { sql, row, restart } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`;
  await sql`update cb.sessions set prev_at = now() - interval '5 hours 59 minutes' where machine = 'pc' and pane = 'wV:p3'`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' }, 'within 6 hours');
  await restart('S2', 'S3');
  await sql`update cb.sessions set prev_at = now() - interval '6 hours 1 minute' where machine = 'pc' and pane = 'wV:p3'`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: null, area: null }, 'past 6 hours: no role');
  // nor the project, named or not
  await restart('S3', 'S4');
  await sql`update cb.sessions set prev_at = now() - interval '7 hours' where machine = 'pc' and pane = 'wV:p3'`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: null, role: null, area: null });
});

test('two resets in a row (the relay restarted again before the seat bound) keep the seat\'s binding, not the relay\'s own row', async () => {
  const { sql, row } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`;
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S3')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
});

// #6762 (rv470): cb.iam reads the pane's row for the restore flag, then upserts it. A reset by another connection between
// the two (its transaction open while cb.iam starts) made the flag read the row before the reset and the upsert the row
// after it, so the remembered role was dropped. The first read now locks the row: cb.iam waits for the reset and reads it
test('#6762: a reset committed while cb.iam waits on the row is the row cb.iam restores from', async () => {
  const { sql, row } = await setup();
  const b = conn(`iam-b-${process.pid}`);
  let bound: Promise<unknown> | undefined;
  await sql.begin(async (tx: any) => {
    await tx`select cb.inbox('pc', 'wV:p3', 0, 'S2')`; // the reset, not yet committed
    bound = b`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`.execute(); // a query runs only when started
    // wait until cb.iam waits on the row this transaction holds
    for (let i = 0; i < 200; i++) {
      const [w] = await sql`select count(*)::int as n from pg_stat_activity where application_name = ${`iam-b-${process.pid}`} and wait_event_type = 'Lock'`;
      if (w.n) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('cb.iam never waited on the pane row');
  });
  await bound;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
});
