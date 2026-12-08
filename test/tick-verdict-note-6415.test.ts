// #6415: cb tick's "in review, no reviewer task" (unreviewed) counts a card as covered when a reviewer seat has recorded a GO or
// NO-GO verdict row (cb verdict) on it since it last moved into review. The demo-app squad routes reviews by its review lead, so there is
// no reviewer task to find, and the suggested "add a review task" would let idle seats grab reviews. A note never counts (R3 on PR 675:
// "Waiting for GO at <sha>; tests still running" is not a verdict).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }

const SHA = '9d5e790b0a1f2c3d4e5f60718293a4b5c6d7e8f9';
const PR = 'https://github.com/acme/app/pull/7';
/** A project with a builder holding card 1 (PR 7) in review, a reviewer seat R1, a second builder B2 and a qa seat Q1. */
async function board(link: string = PR) {
  const sql = await db();
  await sql`select cb.ensure_project('p')`;
  await sql`select cb.iam('m', 'p1', 'B1@m', 'p', 'builder')`;
  await sql`select cb.iam('m', 'p2', 'R1@m', 'p', 'reviewer')`;
  await sql`select cb.iam('m', 'p3', 'B2@m', 'p', 'builder')`;
  await sql`select cb.iam('m', 'p4', 'Q1@m', 'p', 'qa')`;
  await sql`select cb.task_add(project => 'p', title => 'a fix', status => 'in_progress', assignee => 'B1@m', links => ${sql.json({ pr: link })}, actor => 'B1@m')`;
  await sql`select cb.task_move('1', 'review', 'PR up', 'B1@m')`;
  return sql;
}
const unreviewed = async (sql: any) => (await sql`select cb.tick('p') as t`)[0].t.unreviewed.map((x: any) => Number(x.id));
const verdict = (sql: any, kind: string, actor = 'R1@m', task: number | null = 1, pr = 7) =>
  sql`select cb.verdict_add(${kind}, 'acme/app', ${pr}, ${SHA}, ${task}, ${actor}) as v`.then((r: any) => r[0].v);

test('#6415: a card with no verdict is still unreviewed, and a note that only mentions one never covers it', async () => {
  const sql = await board();
  assert.deepEqual(await unreviewed(sql), [1]);
  // R3's shape, and the notes demo-app reviewers write: text is never a verdict (cb verdict records it)
  for (const note of ['Waiting for GO at deadbee; tests still running', `GO at ${SHA}`, `NO-GO #1153 at ${SHA}`, `R1: GO 603 at ${SHA.slice(0, 7)} (verdict #1023)`]) {
    await sql`select cb.log('p', ${note}, '1', '{}', 'R1@m')`;
    assert.deepEqual(await unreviewed(sql), [1], note);
  }
});

test('#6415: a reviewer seat\'s GO or NO-GO verdict row covers the card, by its card or by its PR', async () => {
  for (const [kind, task] of [['GO', 1], ['NO-GO', 1], ['NO-GO', null]] as const) {
    const sql = await board();
    await verdict(sql, kind, 'R1@m', task);
    assert.deepEqual(await unreviewed(sql), [], `${kind} task ${task}`);
  }
});

// R3 on PR 675 (#1214): one PR, one NO-GO recorded without -t, and the same result whatever spelling the card's link has
// (cb verdict ties a row to a card's PR by cb._is_pr_link; _pr_key reads URLs only)
test('#6415: a PR-only verdict covers the card whichever way its link spells the PR', async () => {
  for (const link of [PR, 'https://www.github.com/Acme/App/pull/7/files', 'acme/app#7', 'Acme/App#7', 'github.com/acme/app/pull/7']) {
    const sql = await board(link);
    await verdict(sql, 'NO-GO', 'R1@m', null);
    assert.deepEqual(await unreviewed(sql), [], link);
  }
  // another repo's PR 7 is not it
  const sql = await board('acme/app#7');
  await sql`select cb.verdict_add('NO-GO', 'acme/other', 7, ${SHA}, null, 'R1@m')`;
  assert.deepEqual(await unreviewed(sql), [1]);
});

test('#6415: a withdrawn verdict, a verdict of another kind, another PR or another card does not cover it', async () => {
  const sql = await board();
  const v = await verdict(sql, 'NO-GO');
  await sql`select cb.verdict_withdraw(${v.id}, 'R1@m')`;
  assert.deepEqual(await unreviewed(sql), [1], 'withdrawn');
  await sql`select cb.verdict_add('PASS', 'acme/app', 7, ${SHA}, 1, 'Q1@m')`;
  assert.deepEqual(await unreviewed(sql), [1], 'a qa PASS is not a review');
  await verdict(sql, 'NO-GO', 'R1@m', null, 8);
  assert.deepEqual(await unreviewed(sql), [1], 'another PR, no card');
  await sql`select cb.task_add(project => 'p', title => 'another', status => 'in_progress', assignee => 'B2@m', links => ${sql.json({ pr: 'https://github.com/acme/app/pull/9' })}, actor => 'B2@m')`;
  await sql`select cb.task_move('2', 'review', 'PR up', 'B2@m')`;
  await verdict(sql, 'GO', 'R1@m', 2, 9);
  assert.deepEqual(await unreviewed(sql), [1], 'the verdict covers its own card only');
});

test('#6415: a verdict from an earlier round does not cover a card that moved into review again', async () => {
  const sql = await board();
  await verdict(sql, 'NO-GO');
  assert.deepEqual(await unreviewed(sql), []);
  await sql`select cb.task_move('1', 'in_progress', 'fixing', 'B1@m')`;
  await sql`select cb.task_move('1', 'review', 'new head', 'B1@m')`;
  assert.deepEqual(await unreviewed(sql), [1], 'the new round has no verdict yet');
  await verdict(sql, 'GO');
  assert.deepEqual(await unreviewed(sql), []);
});
