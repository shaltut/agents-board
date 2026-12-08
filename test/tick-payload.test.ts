import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb('W5@m', 'W6@m', 'W7@m'); clients.push(s); return s; }

const URL = 'https://github.com/acme/app/pull/';
const prs = async (sql: any) => {
  const [r] = await sql`select cb.tick('demo', 'orch@test') as t`;
  return Object.fromEntries(r.t.prs.map((p: any) => [p.id, p]));
};

// #6860: cb.tick's prs list was 444 KB for a big project (625 cards), nearly all of it the verdict text of cards the CLI never
// reads: it merges on the newest finished review of a PR, and only that card's verdict says whether the GO holds
test('tick prs: only the newest finished review of a PR carries its verdict text', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'fix A', status => 'in_progress', assignee => 'W7@m', actor => 'W7@m')`;
  await sql`select cb.task_done('1', 'done', ${sql.json({ pr: URL + '10', commit: 'aaa1111' })}, 'W7@m')`;
  await sql`select cb.task_add(project => 'demo', title => 'Cross-review #10', status => 'in_progress', labels => '["review"]', assignee => 'W5@m', actor => 'W5@m')`;
  await sql`select cb.task_done('2', 'GO @ aaa1111: old and long', ${sql.json({ pr: URL + '10', commit: 'aaa1111' })}, 'W5@m')`;
  await sql`select cb.task_add(project => 'demo', title => 'Delta review #10', status => 'in_progress', labels => '["review"]', assignee => 'W5@m', actor => 'W5@m')`;
  await sql`select cb.task_done('3', 'GO @ bbb2222 if CI is green', ${sql.json({ pr: URL + '10', commit: 'bbb2222' })}, 'W5@m')`;
  await sql`update cb.tasks set done_at = now() - interval '2 hours' where id = 2`;
  // a builder's card that says GO in a note is no review: nothing reads its text
  await sql`select cb.task_add(project => 'demo', title => 'fix B', status => 'in_progress', assignee => 'W7@m', links => ${sql.json({ pr: URL + '11' })}, actor => 'W7@m')`;
  await sql`select cb.log('demo', 'GO for the migration', '4', '{}', 'W7@m')`;
  // a review still in progress, and a finished one of another PR
  await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]', assignee => 'W5@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'W5@m')`;
  await sql`select cb.log('demo', 'GO so far', '5', '{}', 'W5@m')`;

  const p = await prs(sql);
  assert.equal(p[2].verdict, null, 'the older review of PR 10');
  assert.equal(p[3].verdict, 'GO @ bbb2222 if CI is green');
  assert.equal(p[3].go, true);
  assert.equal(p[2].go, true, 'go stays: it is one boolean');
  assert.equal(p[4].verdict, null, 'a builder card is no review');
  assert.equal(p[5].verdict, null, 'a review still open is not a finished one');
  assert.equal(p[1].verdict, null);
});

// the same ties as the CLI's sort (done_at to the millisecond, then the lower id): every tied review keeps its text
test('tick prs: reviews of one PR finished in the same millisecond all keep their verdict', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  for (const [id, who] of [['1', 'W5@m'], ['2', 'W6@m']]) {
    await sql`select cb.task_add(project => 'demo', title => ${'Cross-review #' + (9 + +id)}, status => 'in_progress', labels => '["review"]', assignee => ${who}, actor => ${who})`;
    await sql`select cb.task_done(${id}, ${'GO @ ccc' + id}, ${sql.json({ pr: URL + '20', commit: 'ccc3333' })}, ${who})`;
  }
  await sql`update cb.tasks set done_at = '2026-12-01 10:00:00.0001+00' where id = 1`;
  await sql`update cb.tasks set done_at = '2026-12-01 10:00:00.0009+00' where id = 2`;
  const p = await prs(sql);
  assert.equal(p[1].verdict, 'GO @ ccc1');
  assert.equal(p[2].verdict, 'GO @ ccc2');
});

// #6860: cb._has_reviewer scans the project's cards once per row; the CLI reads "reviewed" only for a finished card that is no review
test('tick prs: reviewed is answered for a finished card that is no review, the one place the CLI reads it', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'fix A', status => 'in_progress', assignee => 'W7@m', actor => 'W7@m')`;
  await sql`select cb.task_done('1', 'done', ${sql.json({ pr: URL + '10' })}, 'W7@m')`;
  await sql`select cb.task_add(project => 'demo', title => 'Cross-review #10 (W7, #1)', status => 'next', labels => '["review"]', actor => 'orch@test')`;
  await sql`select cb.task_add(project => 'demo', title => 'fix B', status => 'in_progress', assignee => 'W7@m', actor => 'W7@m')`;
  await sql`select cb.task_done('3', 'done', ${sql.json({ pr: URL + '11' })}, 'W7@m')`;
  const p = await prs(sql);
  assert.equal(p[1].reviewed, true);
  assert.equal(p[3].reviewed, false);
});

// #6860: cb._has_reviewer scans the project's cards once per card (a quadratic cost: seconds for a big project). tick reads the
// same answer from cb._reviewed_ids, one pass of equality joins; the two must never differ
test('cb._reviewed_ids names exactly the cards cb._has_reviewer says have a reviewer', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.ensure_project('other')`;
  const add = (title: string, o: { labels?: string[]; status?: string; pr?: string; project?: string } = {}) => sql`select cb.task_add(project => ${o.project ?? 'demo'},
    title => ${title}, status => ${o.status ?? 'in_progress'}, labels => ${sql.json(o.labels ?? [])}, links => ${sql.json(o.pr ? { pr: o.pr } : {})}, actor => 'W1@m')`;
  for (let i = 1; i <= 12; i++) await add(`card ${i}`, { pr: i % 3 === 0 ? URL + (100 + i) : undefined });   // ids 1-12; 3, 6, 9, 12 have a PR (103, 106, 109, 112)
  await add('Cross-review #1 (W7)');                                    // 13: names #1
  await add('Review #123 and #45');                                    // 14: no card 123, 45 (a digit run is whole)
  await add('review #2a');                                             // 15: names #2 (a letter ends the number)
  await add('Delta review of the thing', { pr: URL + '106' });          // 16: same PR as card 6
  await add('Re-check #109 again');                                    // 17: names PR 109 (card 9)
  await add('Review #4', { status: 'cancelled' });                      // 18: cancelled: covers nothing
  await add('Not a r#view #5');                                         // 19: not a review
  await add('work', { labels: ['review'], pr: URL + '112' });           // 20: label review, PR 112 (card 12)
  await add('Review #7', { project: 'other' });                         // 21: another project: card 7 here is not covered
  await add('Review #10 and #11');                                      // 22: two numbers
  await add('card with a review about itself #23', { labels: ['review'] }); // 23: a review is never its own reviewer
  const rows = await sql`select t.id::int as id, cb._has_reviewer(t) as old, t.id in (select cb._reviewed_ids('demo')) as now from cb.tasks t where t.project = 'demo' order by t.id`;
  assert.deepEqual(rows.filter((r: any) => r.old !== r.now).map((r: any) => r.id), []);
  const covered = rows.filter((r: any) => r.old).map((r: any) => r.id);
  assert.deepEqual(covered, [1, 2, 6, 9, 10, 11, 12], 'the cases above, so equal-but-empty cannot pass');
  // no project: every project's cards
  const [all] = await sql`select count(*)::int as n from cb.tasks t where t.id in (select cb._reviewed_ids(null)) and not cb._has_reviewer(t)`;
  assert.equal(all.n, 0);
});

// #6872: the CLI keeps the state of every merged PR it has seen (a merged PR never changes) and says which in `merged`; tick then
// leaves out what the CLI could do nothing with: a finished or cancelled card of such a PR, and the verdict rows of it
test('tick merged: a card of a merged PR is left out unless it is still open; verdict rows of it too; null changes nothing', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  const add = (title: string, status: string, pr: string | null, labels: string[] = []) => sql`select cb.task_add(project => 'demo', title => ${title}, status => ${status},
    labels => ${sql.json(labels)}, links => ${sql.json(pr ? { pr } : {})}, assignee => 'W1@m', actor => 'W1@m')`;
  await add('done, merged', 'done', URL + '30');                       // 1: left out
  await add('Cross-review #30', 'done', URL + '30', ['review']);        // 2: left out
  await add('open, merged', 'in_progress', URL + '31');                // 3: stays: the CLI says "in progress but PR merged"
  await add('in review, merged', 'review', URL + '31');                // 4: stays
  await add('done, not known', 'done', URL + '32');                    // 5: stays
  await add('cancelled, merged', 'cancelled', 'https://github.com/Acme/App/pull/30'); // 6: left out, whatever the case of the link
  await add('done, bare link', 'done', '#30');                          // 7: stays: no repo to tell
  await add('done, other repo', 'done', 'https://github.com/acme/other/pull/30'); // 8: stays: not the same PR
  await sql`update cb.tasks set updated_at = now()`;
  const sha = 'a'.repeat(40);
  for (const pr of [30, 32]) await sql`insert into cb.verdicts (kind, repo, pr, sha, actor, project) values ('GO', 'acme/app', ${pr}, ${sha}, 'R1@m', 'demo')`;
  const tick = async (merged?: string[] | null) => {
    const [r] = merged === undefined ? await sql`select cb.tick('demo', 'orch@test') as t` : await sql`select cb.tick('demo', 'orch@test', merged => ${merged === null ? null : sql.json(merged)}) as t`;
    return { ids: r.t.prs.map((p: any) => +p.id).sort((a: number, b: number) => a - b), verdicts: r.t.verdicts.map((v: any) => +v.pr).sort() };
  };
  const all = { ids: [1, 2, 3, 4, 5, 6, 7, 8], verdicts: [30, 32] };
  assert.deepEqual(await tick(), all);
  assert.deepEqual(await tick(null), all);
  assert.deepEqual(await tick([]), all);
  assert.deepEqual(await tick(['acme/app#30', 'acme/app#31']), { ids: [3, 4, 5, 7, 8], verdicts: [32] });
});

// #6739: tick's unreviewed list called cb._has_reviewer for every card in review, each a scan of the project's cards (4 of
// tick's 6 s at board size); it reads cb._reviewed_ids once, which the test above holds to the same answer
test('tick lists unreviewed cards without a per-card cb._has_reviewer scan', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  for (const [title, pr] of [['fix A', 201], ['fix B', 202], ['Review #2', null]] as const)
    await sql`select cb.task_add(project => 'demo', title => ${title}, status => 'review', assignee => 'W7@m',
                                 links => ${sql.json(pr ? { pr: URL + pr } : {})}, actor => 'W7@m')`;
  const [r] = await sql.begin(async (tx: any) => {
    await tx`set local track_functions = 'all'`;
    const [{ t }] = await tx`select cb.tick('demo', 'orch@test') as t`;
    const [{ n }] = await tx`select coalesce(pg_stat_get_xact_function_calls('cb._has_reviewer(cb.tasks)'::regprocedure), 0)::int as n`;
    return [{ ids: t.unreviewed.map((x: any) => Number(x.id)), n }];
  });
  assert.deepEqual(r.ids, [1], 'card 2 has its review card, card 3 is one');
  assert.equal(r.n, 0, 'cb._has_reviewer calls');
});
