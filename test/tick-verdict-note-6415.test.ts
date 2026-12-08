// #6415: cb tick's "in review, no reviewer task" (unreviewed) counts a card as covered when a reviewer seat has logged GO or
// NO-GO at a sha on it since it last moved into review. The ihop squad routes reviews by its review lead, so there is no
// reviewer task to find, and the suggested "add a review task" would let idle seats grab reviews.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }

const SHA = '9d5e790b0a1f2c3d4e5f60718293a4b5c6d7e8f9';
/** A project with a builder holding card 1 in review, a reviewer seat R1 and a second builder B2. */
async function board() {
  const sql = await db();
  await sql`select cb.ensure_project('p')`;
  await sql`select cb.iam('m', 'p1', 'B1@m', 'p', 'builder')`;
  await sql`select cb.iam('m', 'p2', 'R1@m', 'p', 'reviewer')`;
  await sql`select cb.iam('m', 'p3', 'B2@m', 'p', 'builder')`;
  await sql`select cb.task_add(project => 'p', title => 'a fix', status => 'in_progress', assignee => 'B1@m', actor => 'B1@m')`;
  await sql`select cb.task_move('1', 'review', 'PR up', 'B1@m')`;
  return sql;
}
const unreviewed = async (sql: any) => (await sql`select cb.tick('p') as t`)[0].t.unreviewed.map((x: any) => Number(x.id));

test('#6415: a card with no reviewer note is still unreviewed', async () => {
  const sql = await board();
  assert.deepEqual(await unreviewed(sql), [1]);
});

test('#6415: a reviewer seat\'s GO or NO-GO at a sha covers the card, in the spellings ihop reviewers write', async () => {
  for (const note of [`GO at ${SHA}`, `GO #1153 at ${SHA}`, `NO-GO #1153 at ${SHA.slice(0, 8)}`, `R1: GO 603 at ${SHA.slice(0, 7)} (verdict #1023)`,
    `668 NO-GO at ${SHA}: the worker route does not bind the actor`, `2800 GO #12 at ${SHA}`]) {
    const sql = await board();
    await sql`select cb.log('p', ${note}, '1', '{}', 'R1@m')`;
    assert.deepEqual(await unreviewed(sql), [], note);
  }
});

test('#6415: notes that are not a verdict at a sha, or not a reviewer seat\'s, do not cover it', async () => {
  for (const [note, who] of [
    [`GO at ${SHA}`, 'B2@m'], [`NO-GO at ${SHA}`, 'B1@m'], [`GO at ${SHA}`, 'nobody@m'], // not a reviewer seat
    ['GO soon', 'R1@m'], [`looked at ${SHA}`, 'R1@m'], [`go ahead at ${SHA}`, 'R1@m'], ['GO at the PR head', 'R1@m'], // no GO word or no sha
    [`GO at 12345`, 'R1@m'], [`GOOD at ${SHA}`, 'R1@m'], [`GO at ${SHA.slice(0, 6)}`, 'R1@m'], // too short, GOOD is no GO
    // R3 on PR 675: a note that only mentions a verdict is not one; the verdict opens the note
    [`Waiting for GO at deadbee; tests still running`, 'R1@m'], [`Waiting: GO at ${SHA}`, 'R1@m'], [`R1: waiting for GO at ${SHA}`, 'R1@m'],
    [`not GO at ${SHA}`, 'R1@m'], [`tests running\nGO at ${SHA}`, 'R1@m'], [`will NO-GO at ${SHA} unless fixed`, 'R1@m'],
    [`GO ${'x'.repeat(200)} at ${SHA}`, 'R1@m'],
  ] as const) {
    const sql = await board();
    await sql`select cb.log('p', ${note}, '1', '{}', ${who})`;
    assert.deepEqual(await unreviewed(sql), [1], `${who}: ${note}`);
  }
});

test('#6415: a verdict from an earlier round does not cover a card that moved into review again', async () => {
  const sql = await board();
  await sql`select cb.log('p', ${'NO-GO #1 at ' + SHA}, '1', '{}', 'R1@m')`;
  assert.deepEqual(await unreviewed(sql), []);
  await sql`select cb.task_move('1', 'in_progress', 'fixing', 'B1@m')`;
  await sql`select cb.task_move('1', 'review', 'new head', 'B1@m')`;
  assert.deepEqual(await unreviewed(sql), [1], 'the new round has no verdict yet');
  await sql`select cb.log('p', ${'GO #2 at ' + SHA}, '1', '{}', 'R1@m')`;
  assert.deepEqual(await unreviewed(sql), []);
});

test('#6415: the verdict covers its own card only', async () => {
  const sql = await board();
  await sql`select cb.task_add(project => 'p', title => 'another', status => 'in_progress', assignee => 'B2@m', actor => 'B2@m')`;
  await sql`select cb.task_move('2', 'review', 'PR up', 'B2@m')`;
  await sql`select cb.log('p', ${'GO #1 at ' + SHA}, '1', '{}', 'R1@m')`;
  assert.deepEqual(await unreviewed(sql), [2]);
});
