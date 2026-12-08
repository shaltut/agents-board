// #7313: the board's design-approval question has fixed words. A seat could rewrite it (cb.reask) or add a picture to it
// (cb.question_image_add, cb.reask_post) under the name 'board', which is not reserved, so Ahmed could press Approve on text that
// is not the stored page. Only his dashboard may rewrite it; a seat asks again through the card instead.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** demo with the pipeline on and builder B1; card #1 has a page and waits at the approval step, so the board has asked Ahmed (Q1). */
async function seed() {
  const sql = await freshDb(); clients.push(sql); // cb-web: the dashboard
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('m', 'b1', 'B1@m', 'demo', role => 'builder')`;
  await sql`insert into cb.tasks (project, title) values ('demo', 'first card')`;
  await sql`select cb.page_set('the stored text', task => '1', actor => 'B1@m')`;
  await sql`update cb.projects set pipeline = true where slug = 'demo'`;
  await sql`update cb.tasks set stage = 'approval', status = 'review' where id = 1`;
  const seat = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: 'claude-session' } }); clients.push(seat);
  const [row] = await sql`select id, body, context, options from cb.questions where approval_for = 1`;
  assert.ok(row, 'the board opened the approval question');
  return { sql, seat, id: Number(row.id), row };
}

test('#7313: a seat cannot rewrite the approval question, as board or as itself', async () => {
  const { sql, seat, id, row } = await seed();
  for (const who of ['board', 'B1@m']) {
    await assert.rejects(seat`select cb.reask(${String(id)}, 'Approve the design of something else?', actor => ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
    await assert.rejects(seat`select cb.reask(${String(id)}, context => 'other text', actor => ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  }
  const [after] = await sql`select body, context, options from cb.questions where id = ${id}`;
  assert.equal(after.body, row.body); assert.equal(after.context, row.context); assert.deepEqual(after.options, row.options);
});

test('#7313: a seat cannot put a picture on it, with question_image_add or with reask_post', async () => {
  const { sql, seat, id } = await seed();
  for (const who of ['board', 'B1@m']) {
    await assert.rejects(seat`select cb.question_image_add(${String(id)}, ${PNG}, 'x', false, ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
    await assert.rejects(seat`select cb.reask_post(${String(id)}, 'Approve?', images => ${seat.json([{ data: PNG.toString("base64"), caption: "x" }])}, actor => ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  }
  assert.equal((await sql`select count(*)::int as n from cb.question_images where question_id = ${id}`)[0].n, 0);
});

test('#7313: Ahmed on the dashboard may still rewrite it, and an ordinary question stays the asker\'s to rewrite', async () => {
  const { sql, seat, id } = await seed();
  await sql`select cb.reask(${String(id)}, 'Approve the design, please?', actor => 'ahmed')`;
  assert.equal((await sql`select body from cb.questions where id = ${id}`)[0].body, 'Approve the design, please?');
  const [{ n }] = await seat`select cb.ask('demo', 'which colour?', '["red","blue"]'::jsonb, actor => 'B1@m') as n`;
  await seat`select cb.reask(${String(n)}, 'which colour, really?', actor => 'B1@m')`;
  assert.equal((await sql`select body from cb.questions where id = ${Number(n)}`)[0].body, 'which colour, really?');
  await seat`select cb.question_image_add(${String(n)}, ${PNG}, 'x', false, 'B1@m')`;
});

// Lead's addition on #7313: withdraw and reassign were refused only while the card sat at a pipeline approval step. Once the pipeline is off (or
// the question is not at the step), a seat could withdraw Ahmed's approval question or hand it to another user.
test('#7313: a seat cannot withdraw or reassign an approval question outside the pipeline step either; the dashboard can', async () => {
  const { sql, seat, id } = await seed();
  await sql`update cb.projects set pipeline = false where slug = 'demo'`;
  await sql`insert into cb.users (name, display, role) values ('guest1', 'Guest One', 'admin')`;
  await sql`insert into cb.user_projects (user_name, project) values ('guest1', 'demo')`;
  for (const who of ['board', 'B1@m']) {
    await assert.rejects(seat`select cb.withdraw(${String(id)}, ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
    await assert.rejects(seat`select cb.question_assign(${String(id)}, 'guest1', ${who})`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  }
  // another signed-in admin is on the dashboard connection too, under their own name: not Ahmed
  await assert.rejects(sql`select cb.withdraw(${String(id)}, 'guest1')`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  await assert.rejects(sql`select cb.question_assign(${String(id)}, 'guest1', 'guest1')`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  await assert.rejects(sql`select cb.reask(${String(id)}, 'Approve something else?', actor => 'guest1')`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  await assert.rejects(sql`select cb.question_image_add(${String(id)}, ${PNG}, 'x', false, 'guest1')`, /is the board's approval question: only Ahmed changes it|is the board's own name/);
  const [row] = await sql`select status, assigned_to from cb.questions where id = ${id}`;
  assert.equal(row.status, 'open'); assert.equal(row.assigned_to, null);
  await sql`select cb.question_assign(${String(id)}, 'guest1', 'ahmed')`;
  await sql`select cb.withdraw(${String(id)}, 'ahmed')`;
  assert.equal((await sql`select status from cb.questions where id = ${id}`)[0].status, 'withdrawn');
});
