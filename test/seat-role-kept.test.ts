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
  return { sql, row, run };
}

test('a relay restart with the same session keeps the role (as before)', async () => {
  const { sql, row, run } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S1')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
  assert.ok((await run()).id);
});

test('a restarted session (new session id) that binds its name again without --role gets its role, area and project back; cb run takes it', async () => {
  const { sql, row, run } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`; // the relay of the restarted session
  assert.deepEqual(await row(), { actor: 'wV:p3@pc', project: null, role: null, area: null }, 'the reset itself is unchanged (#4379)');
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
  assert.ok((await run()).id, 'cb run accepts the seat');
  // the name alone (cb iam QA2@pc, no project) gets the project back too
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S3')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
  // a role given wins
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S4')`;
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

test('two resets in a row (the relay restarted again before the seat bound) keep the seat\'s binding, not the relay\'s own row', async () => {
  const { sql, row } = await setup();
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S2')`;
  await sql`select cb.inbox('pc', 'wV:p3', 0, 'S3')`;
  await sql`select cb.iam('pc', 'wV:p3', 'QA2@pc', 'demo')`;
  assert.deepEqual(await row(), { actor: 'QA2@pc', project: 'demo', role: 'qa', area: 'claims' });
});
