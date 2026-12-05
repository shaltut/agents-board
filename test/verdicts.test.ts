// #6643: verdicts as data. A reviewer's GO, QA's PASS and the words seat's WORDS are rows naming the PR's full head sha;
// a row whose sha is not the PR's head now is stale and never counted, and an unknown head counts nothing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const URL = 'https://github.com/acme/app/pull/';

const dir = mkdtempSync(join(tmpdir(), 'cb-verdicts-'));
let n = 0;
/** A node script standing in for gh (as in tick.test.ts): these PRs by number, or a failing gh when prs is null. */
function fakeGh(prs: Record<string, any> | null) {
  const f = join(dir, `gh${++n}.mjs`);
  writeFileSync(f, prs
    ? `const prs = ${JSON.stringify(prs)};
       const q = process.argv.find((a) => a.startsWith('query='));
       const repo = {}; for (const [, n] of q.matchAll(/p(\\d+): *pullRequest/g)) repo['p' + n] = prs[n] ?? null;
       process.stdout.write(JSON.stringify({ data: { repository: repo } }));`
    : `process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n'); process.exit(4);`);
  return { CB_GH: f, CB_GH_CACHE: join(dir, `cache${n}.json`) };
}
const open = (head: string, mergeable = 'MERGEABLE') => ({ state: 'OPEN', headRefOid: head, mergeable });

/** demo with a builder B1 holding the PR 12 card, reviewers R1 and R2, QA Q1, a words seat by area and one by name. */
async function seed(sql: any) {
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('m', 'b1', 'B1@m', 'demo', role => 'builder')`;
  await sql`select cb.iam('m', 'r1', 'R1@m', 'demo', role => 'reviewer')`;
  await sql`select cb.iam('m', 'r2', 'R2@m', 'demo', role => 'reviewer')`;
  await sql`select cb.iam('m', 'q1', 'Q1@m', 'demo', role => 'qa')`;
  await sql`select cb.iam('m', 'w1', 'W1@m', 'demo', role => 'reviewer', area => 'words')`;
  await sql`select cb.iam('m', 'w2', 'WORDS@m', 'demo', role => 'reviewer')`;
  const [{ id }] = await sql`select cb.task_add(project => 'demo', title => 'fix totals', status => 'review', assignee => 'B1@m',
    links => ${sql.json({ pr: URL + '12' })}, actor => 'B1@m') as id`;
  return Number(id);
}
const add = (sql: any, kind: string, actor: string, o: { repo?: string | null; pr?: number; sha?: string; task?: number | null } = {}) =>
  sql`select cb.verdict_add(kind => ${kind}, repo => ${o.repo === undefined ? 'acme/app' : o.repo}, pr => ${o.pr ?? 12},
      sha => ${o.sha ?? A}, task_id => ${o.task ?? null}, actor => ${actor}) as v`.then((r: any) => r[0].v);
const list = (sql: any, head: string | null, repo = 'acme/app', pr = 12) =>
  sql`select cb.verdict_list(repo => ${repo}, pr => ${pr}, head => ${head}) as v`.then((r: any) => r[0].v);

test('a GO counts only while its sha is the head: current, stale after a push, unknown head counts nothing', async () => {
  const sql = await db();
  const card = await seed(sql);
  const v = await add(sql, 'GO', 'R1@m', { task: card });
  assert.deepEqual({ kind: v.kind, repo: v.repo, pr: v.pr, sha: v.sha, actor: v.actor, task_id: v.task_id, project: v.project },
    { kind: 'GO', repo: 'acme/app', pr: 12, sha: A, actor: 'R1@m', task_id: card, project: 'demo' });
  const now = await list(sql, A);
  assert.equal(now.head, A);
  assert.deepEqual(now.rows.map((r: any) => [r.kind, r.actor, r.state]), [['GO', 'R1@m', 'current']]);
  assert.deepEqual(now.counted, ['GO']);
  const moved = await list(sql, B);
  assert.deepEqual(moved.rows.map((r: any) => r.state), ['stale']);
  assert.deepEqual(moved.counted, []);
  // fail closed: no head, or one that is not a full sha, counts nothing
  for (const head of [null, '', 'aaaaaaa']) {
    const unknown = await list(sql, head);
    assert.equal(unknown.head, null);
    assert.deepEqual(unknown.rows.map((r: any) => r.state), ['unknown']);
    assert.deepEqual(unknown.counted, []);
  }
  // another PR, or the same number in another repo, has none
  assert.deepEqual((await list(sql, A, 'acme/app', 13)).rows, []);
  assert.deepEqual((await list(sql, A, 'acme/other', 12)).rows, []);
});

test('GO is a reviewer\'s, never the builder\'s: the card holder is refused even with no card named', async () => {
  const sql = await db();
  const card = await seed(sql);
  await assert.rejects(add(sql, 'GO', 'B1@m', { task: card }), /GO is a reviewer seat's/);
  await assert.rejects(add(sql, 'GO', 'Q1@m'), /GO is a reviewer seat's/);
  // a reviewer that holds the build card of the PR built it: refused, with the card named or found from its PR link
  await sql`update cb.tasks set assignee = 'R2@m' where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: card }), /R2@m built acme\/app#12/);
  await assert.rejects(add(sql, 'GO', 'R2@m'), /R2@m built acme\/app#12/);
  // the builder named in a card's crew or a part's crew counts too
  await sql`update cb.tasks set assignee = 'B1@m', crew = ${sql.json({ build: 'R2@m' })} where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m'), /R2@m built/);
  // a review card the reviewer holds is not building it
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R1@m') as id`;
  const v = await add(sql, 'GO', 'R1@m', { task: Number(rv) });
  assert.equal(v.task_id, Number(rv));
});

test('PASS is QA\'s; WORDS is the words seat\'s (area words, or named WORDS@); the owner records any', async () => {
  const sql = await db();
  await seed(sql);
  await assert.rejects(add(sql, 'PASS', 'R1@m'), /PASS is a qa seat's/);
  assert.equal((await add(sql, 'pass', 'Q1@m')).kind, 'PASS');
  await assert.rejects(add(sql, 'WORDS', 'R1@m'), /WORDS is the words seat's/);
  await assert.rejects(add(sql, 'WORDS', 'Q1@m'), /WORDS is the words seat's/);
  assert.equal((await add(sql, 'WORDS', 'W1@m')).kind, 'WORDS');
  assert.equal((await add(sql, 'WORDS', 'WORDS@m')).kind, 'WORDS');
  // the test connection is the dashboard's: Ahmed may record any kind
  for (const k of ['GO', 'PASS', 'WORDS']) assert.equal((await add(sql, k, 'ahmed')).actor, 'ahmed');
  const all = await list(sql, A);
  assert.deepEqual(all.counted, ['GO', 'PASS', 'WORDS']);
  await assert.rejects(add(sql, 'NOGO', 'R1@m'), /kind is GO, PASS or WORDS/);
});

test('a verdict names a full sha and a repo; the repo comes from the card\'s PR link; another project\'s seat is refused', async () => {
  const sql = await db();
  const card = await seed(sql);
  await assert.rejects(add(sql, 'GO', 'R1@m', { sha: 'aaaaaaa' }), /full 40-character head sha/);
  assert.equal((await add(sql, 'GO', 'R1@m', { sha: 'A'.repeat(40) })).sha, A);
  await assert.rejects(add(sql, 'GO', 'R1@m', { repo: 'not a repo' }), /owner\/name/);
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 0 }), /PR number/);
  // no repo given: the card's PR link names it; neither: refused with what to give
  assert.equal((await add(sql, 'GO', 'R1@m', { repo: null, task: card })).repo, 'acme/app');
  await assert.rejects(add(sql, 'GO', 'R1@m', { repo: null }), /--repo <owner\/name>/);
  assert.equal((await add(sql, 'GO', 'R1@m', { repo: 'Acme/App' })).repo, 'acme/app');
  await assert.rejects(add(sql, 'GO', 'R1@m', { task: 99999 }), /no card #99999/);
  await sql`select cb.ensure_project('other')`;
  await sql`select cb.iam('m', 'r9', 'R9@m', 'other', role => 'reviewer')`;
  await assert.rejects(add(sql, 'GO', 'R9@m', { task: card }), /R9@m is a seat of other, not of demo/);
  await assert.rejects(add(sql, 'GO', 'nobody@m', { task: card }), /GO is a reviewer seat's/);
});

test('cb verdict records at the head GitHub reports and refuses another sha; cb verdicts lists and counts', async () => {
  const sql = await db();
  const card = await seed(sql);
  const at = fakeGh({ 12: open(A) });
  const wrong = runCb(['verdict', 'GO', '12', '--sha', B, '-t', String(card)], { CB_ACTOR: 'R1@m', ...at });
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.err, new RegExp(`acme/app#12's head is ${A}, not ${B}`));
  assert.equal((await sql`select count(*)::int as n from cb.verdicts`)[0].n, 0);
  const r = runCb(['verdict', 'GO', URL + '12', '--sha', A, '-t', String(card)], { CB_ACTOR: 'R1@m', ...at });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`GO recorded for acme/app#12 at ${A} \\(verdict #\\d+\\), the head now`));
  const ls = runCb(['verdicts', '12', '--repo', 'acme/app'], { CB_ACTOR: 'R1@m', ...at });
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, new RegExp(`^acme/app#12 head ${A}`));
  assert.match(ls.out, /GO +a{10} R1@m .*#\d+ current/);
  assert.match(ls.out, /counted: GO$/m);
  const js = JSON.parse(runCb(['verdicts', '12', '--repo', 'acme/app', '--json'], { CB_ACTOR: 'R1@m', ...at }).out);
  assert.deepEqual(js.counted, ['GO']);
  // a push: the GO is stale and nothing counts
  const ls2 = runCb(['verdicts', '12', '--repo', 'acme/app'], { CB_ACTOR: 'R1@m', ...fakeGh({ 12: open(B) }) });
  assert.match(ls2.out, /GO +a{10} R1@m .* stale/);
  assert.match(ls2.out, /counted: none/);
  // a merged PR takes no new verdict
  const done = runCb(['verdict', 'PASS', '12', '--repo', 'acme/app', '--sha', A], { CB_ACTOR: 'Q1@m', ...fakeGh({ 12: { ...open(A), state: 'MERGED' } }) });
  assert.equal(done.code, 1);
  assert.match(done.err, /acme\/app#12 is merged/);
});

test('cb verdict with GitHub unreadable records it and says it counts only once a reader sees that head', async () => {
  const sql = await db();
  const card = await seed(sql);
  const r = runCb(['verdict', 'GO', '12', '--sha', A, '-t', String(card)], { CB_ACTOR: 'R1@m', ...fakeGh(null) });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /GitHub could not be read .*counts only once a reader sees acme\/app#12's head at this sha/);
  const ls = runCb(['verdicts', '12', '-t', String(card)], { CB_ACTOR: 'R1@m', ...fakeGh(null) });
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /head unknown \(GitHub could not be read/);
  assert.match(ls.out, /unknown$/m);
  assert.match(ls.out, /counted: none/);
  const bad = runCb(['verdict', 'GO', '12', '--sha', A], { CB_ACTOR: 'R1@m', ...fakeGh(null) });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /--repo <owner\/name>/);
});

test('cb tick reads GO rows: READY at the head, STUCK when the head moved; rows win over a review card note', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  await add(sql, 'PASS', 'Q1@m', { task: card });
  // PR 20: a GO row, then a push. A review card's GO note on PR 12 at another commit loses to the row
  await add(sql, 'GO', 'R2@m', { pr: 20, sha: A });
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R2@m', links => ${sql.json({ pr: URL + '12', commit: 'ccc3333' })}, actor => 'R2@m') as id`;
  await sql`select cb.task_done(${String(rv)}, 'GO @ ccc3333', ${sql.json({ pr: URL + '12', commit: 'ccc3333' })}, 'R2@m')`;
  const r = runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(A), 20: open(B) }) });
  assert.equal(r.code, 0, r.err);
  const group = (t: string) => r.out.split(/\n(?=\S)/).find((s) => s.startsWith(t)) ?? '';
  assert.match(group('READY TO MERGE'), new RegExp(`#12 GO@aaaaaaaaaa = head \\(verdict by R1@m; PASS\\) → gh pr merge 12 -R acme/app --match-head-commit ${A}`));
  assert.doesNotMatch(r.out, /ccc3333/);
  assert.match(group('STUCK'), /#20 GO@aaaaaaaaaa by R2@m, HEAD MOVED to bbbbbbbbbb → cb add demo 'Delta review #20 aaaaaaaaaa\.\.bbbbbbbbbb' -s next -l review --link pr=https:\/\/github\.com\/acme\/app\/pull\/20/);
});
