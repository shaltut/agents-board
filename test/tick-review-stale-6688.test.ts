// #6688: cb tick's review_stale: a reviewer seat (reviewer, qa, investigator) that holds a review card in progress or in review and has
// posted nothing on it (a log, a note, a move, a verdict row of its PR) for 45 minutes. ihop-squad, 5 Dec: four reviewers sat 1 to 22 h on
// delivered PRs while the review queue was the bottleneck. silent covers a seat that wrote nothing anywhere; this one is per card.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }

const SHA = '9d5e790b0a1f2c3d4e5f60718293a4b5c6d7e8f9';
const PR = 'https://github.com/acme/app/pull/7';
/** A project with a reviewer R1, a builder B1, a qa seat Q1 and the lead; card 1 is B1's build card in review. */
async function board() {
  const sql = await db();
  await sql`select cb.ensure_project('p')`;
  await sql`select cb.iam('m', 'p1', 'B1@m', 'p', 'builder')`;
  await sql`select cb.iam('m', 'p2', 'R1@m', 'p', 'reviewer')`;
  await sql`select cb.iam('m', 'p3', 'Q1@m', 'p', 'qa')`;
  await sql`select cb.iam('m', 'p4', 'orch@m', 'p', 'lead')`;
  await sql`select cb.task_add(project => 'p', title => 'a fix', status => 'in_progress', assignee => 'B1@m', links => ${sql.json({ pr: PR })}, actor => 'B1@m')`;
  await sql`select cb.task_move('1', 'review', 'PR up', 'B1@m')`;
  return sql;
}
/** A review card for card 1's PR held by `who`, its events moved back `age` minutes. */
async function reviewCard(sql: any, who: string, age: number, status = 'in_progress', title = 'Review #7 (a fix)') {
  const id = Number((await sql`select cb.task_add(project => 'p', title => ${title}, status => ${status}, assignee => ${who}, labels => '["review"]',
    links => ${sql.json({ pr: PR })}, actor => 'orch@m') as id`)[0].id);
  await sql`update cb.events set at = at - make_interval(mins => ${age}) where task_id = ${id}`;
  return id;
}
const stale = async (sql: any) => (await sql`select cb.tick('p') as t`)[0].t.review_stale as any[];
const ids = (rows: any[]) => rows.map((x) => Number(x.id));

test('#6688: a reviewer holding a review card with nothing posted on it for 45 minutes is review-stale', async () => {
  const sql = await board();
  const id = await reviewCard(sql, 'R1@m', 60);
  const [row] = await stale(sql);
  assert.equal(Number(row.id), id);
  assert.equal(row.assignee, 'R1@m');
  assert.ok(row.last_at, 'since when');
  // qa and investigator seats hold review work too, and a card in review status held by a reviewer counts
  const q = await reviewCard(sql, 'Q1@m', 90, 'review', 'Cross-review #7');
  assert.deepEqual(ids(await stale(sql)).sort(), [id, q].sort());
});

test('#6688: a log, a note or a verdict row of its PR by the holder within 45 minutes ends it, and one older than that does not', async () => {
  const sql = await board();
  const id = await reviewCard(sql, 'R1@m', 120);
  assert.deepEqual(ids(await stale(sql)), [id]);
  await sql`select cb.log('p', 'reading the diff', ${String(id)}, '{}', 'R1@m')`;
  assert.deepEqual(ids(await stale(sql)), [], 'a log just now');
  await sql`update cb.events set at = now() - interval '50 minutes' where task_id = ${id} and actor = 'R1@m'`;
  const [row] = await stale(sql);
  assert.equal(Number(row.id), id, 'the log is 50 minutes old');
  // the verdict row is the other thing a reviewer leaves (cb verdict), tied to the card by its PR
  await sql`select cb.verdict_add('NO-GO', 'acme/app', 7, ${SHA}, null, 'R1@m')`;
  assert.deepEqual(ids(await stale(sql)), [], 'a verdict of its PR just now');
});

test('#6688: what is not a reviewer holding a review card is left out', async () => {
  const sql = await board();
  // a young card; the holder is a builder or the lead; a done card; a card that is no review card; an unassigned one
  await reviewCard(sql, 'R1@m', 10);
  await reviewCard(sql, 'B1@m', 120);
  await reviewCard(sql, 'orch@m', 120);
  await reviewCard(sql, 'R1@m', 120, 'done');
  await reviewCard(sql, 'R1@m', 120, 'blocked');
  const plain = Number((await sql`select cb.task_add(project => 'p', title => 'a fix', status => 'in_progress', assignee => 'R1@m', actor => 'orch@m') as id`)[0].id);
  await sql`update cb.events set at = at - interval '2 hours' where task_id = ${plain}`;
  assert.deepEqual(await stale(sql), []);
});

test('#6688: a PR mirror card ("GitHub PR #n", opened by the poller in review) held by a reviewer counts; a GitHub comment on it does not end it', async () => {
  const sql = await board();
  const id = await reviewCard(sql, 'R1@m', 90, 'review', 'GitHub PR #7: a fix');
  assert.deepEqual(ids(await stale(sql)), [id]);
  // the poller writes under its own actor, shared by every GitHub login: no reviewer's word
  await sql`select cb.log('p', '[GitHub] octo PR #7 review comment: looks off', ${String(id)}, '{}', 'github')`;
  assert.deepEqual(ids(await stale(sql)), [id]);
  // a card of the same words that is not a mirror ("GitHub PR" mid-title) is no review card
  const other = Number((await sql`select cb.task_add(project => 'p', title => 'Fix the GitHub PR #7 poller', status => 'review', assignee => 'R1@m', actor => 'orch@m') as id`)[0].id);
  await sql`update cb.events set at = at - interval '2 hours' where task_id = ${other}`;
  assert.deepEqual(ids(await stale(sql)), [id]);
});

test('#6688: only the holder\'s own writing counts: another seat logging on the card does not end it', async () => {
  const sql = await board();
  const id = await reviewCard(sql, 'R1@m', 120);
  await sql`select cb.log('p', 'how is it going?', ${String(id)}, '{}', 'orch@m')`;
  assert.deepEqual(ids(await stale(sql)), [id]);
});
