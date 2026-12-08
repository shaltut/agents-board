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
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: card }), /R2@m built acme\/app#12/);
  // the builder named in a card's crew or a part's crew counts too
  await sql`update cb.tasks set assignee = 'B1@m', crew = ${sql.json({ build: 'R2@m' })} where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: card }), /R2@m built/);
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
  await assert.rejects(add(sql, 'MAYBE', 'R1@m'), /kind is GO, NO-GO, PASS, FAIL, LEAD or WORDS/);
  assert.equal((await add(sql, 'nogo', 'R1@m')).kind, 'NO-GO');
});

test('a verdict names a full sha and a repo; the repo comes from the card\'s PR link; another project\'s seat is refused', async () => {
  const sql = await db();
  const card = await seed(sql);
  await assert.rejects(add(sql, 'GO', 'R1@m', { sha: 'aaaaaaa' }), /full 40-character head sha/);
  assert.equal((await add(sql, 'GO', 'R1@m', { sha: 'A'.repeat(40), task: card })).sha, A);
  await assert.rejects(add(sql, 'GO', 'R1@m', { repo: 'not a repo', task: card }), /owner\/name/);
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 0 }), /PR number/);
  // no repo given: the card's PR link names it; neither: refused with what to give
  assert.equal((await add(sql, 'GO', 'R1@m', { repo: null, task: card })).repo, 'acme/app');
  await assert.rejects(add(sql, 'PASS', 'Q1@m', { repo: null }), /--repo <owner\/name>/);
  assert.equal((await add(sql, 'GO', 'R1@m', { repo: 'Acme/App', task: card })).repo, 'acme/app');
  await assert.rejects(add(sql, 'GO', 'R1@m', { task: 99999 }), /no card #99999/);
  await sql`select cb.ensure_project('other')`;
  await sql`select cb.iam('m', 'r9', 'R9@m', 'other', role => 'reviewer')`;
  await assert.rejects(add(sql, 'GO', 'R9@m', { task: card }), /R9@m is a seat of other, not of demo/);
  await assert.rejects(add(sql, 'GO', 'nobody@m', { task: card }), /GO is a reviewer seat's/);
});

const withdraw = (sql: any, id: number, actor: string) =>
  sql`select cb.verdict_withdraw(id => ${id}, actor => ${actor}) as v`.then((r: any) => r[0].v);

test('a NO-GO at the head cancels every GO at that head; one at an older sha does not; it is a reviewer seat\'s', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  await add(sql, 'PASS', 'Q1@m', { task: card });
  await assert.rejects(add(sql, 'NO-GO', 'Q1@m'), /NO-GO is a reviewer seat's/);
  const ng = await add(sql, 'no-go', 'R2@m', { task: card });
  assert.equal(ng.kind, 'NO-GO');
  const now = await list(sql, A);
  assert.deepEqual(now.counted, ['PASS'], 'the GO at A no longer counts; NO-GO itself is never a counted kind');
  assert.deepEqual(now.nogo, [ng.id]);
  // the builder pushes B: the NO-GO at A is stale, a GO at B counts
  await add(sql, 'GO', 'R2@m', { task: card, sha: B });
  const next = await list(sql, B);
  assert.deepEqual(next.counted, ['GO']);
  assert.deepEqual(next.nogo, []);
});

test('cb.verdict_withdraw: by its author or the owner; a withdrawn row is listed and never counted, a withdrawn NO-GO cancels nothing', async () => {
  const sql = await db();
  const card = await seed(sql);
  const go = await add(sql, 'GO', 'R1@m', { task: card });
  const ng = await add(sql, 'NO-GO', 'R2@m', { task: card });
  await assert.rejects(withdraw(sql, ng.id, 'R1@m'), /only R2@m, who recorded it, or Ahmed can withdraw verdict #\d+/);
  const w = await withdraw(sql, ng.id, 'R2@m');
  assert.equal(w.withdrawn_by, 'R2@m');
  assert.ok(w.withdrawn_at);
  await assert.rejects(withdraw(sql, ng.id, 'R2@m'), /already withdrawn/);
  await assert.rejects(withdraw(sql, 99999, 'R2@m'), /no verdict #99999/);
  let now = await list(sql, A);
  assert.deepEqual(now.counted, ['GO']);
  assert.deepEqual(now.rows.map((r: any) => [r.kind, r.state]), [['GO', 'current'], ['NO-GO', 'withdrawn']]);
  // the owner withdraws anyone's; then nothing counts
  await withdraw(sql, go.id, 'ahmed');
  now = await list(sql, A);
  assert.deepEqual(now.counted, []);
  assert.equal(now.rows[0].state, 'withdrawn');
  // withdrawn reads the same with no head
  assert.equal((await list(sql, null)).rows[0].state, 'withdrawn');
});

test('cb verdict NO-GO and cb verdict withdraw <id>; cb verdicts shows both; cb tick: a NO-GO at the head is STUCK, never READY', async () => {
  const sql = await db();
  const card = await seed(sql);
  const at = fakeGh({ 12: open(A) });
  assert.equal(runCb(['verdict', 'GO', '12', '--sha', A, '-t', String(card)], { CB_ACTOR: 'R1@m', ...at }).code, 0);
  const ng = runCb(['verdict', 'NO-GO', '12', '--sha', A, '-t', String(card)], { CB_ACTOR: 'R2@m', ...at });
  assert.equal(ng.code, 0, ng.err);
  assert.match(ng.out, /NO-GO recorded for acme\/app#12 at a{40} \(verdict #2\), the head now: every GO at this sha stops counting/);
  const ls = runCb(['verdicts', '12', '--repo', 'acme/app'], { CB_ACTOR: 'R1@m', ...at });
  assert.match(ls.out, /NO-GO a{10} R2@m .* current/);
  assert.match(ls.out, /counted: none \(NO-GO #2 at the head cancels the GO\)/);
  const t = runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...at });
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, /READY TO MERGE/);
  assert.match(t.out, /#12 NO-GO@aaaaaaaaaa = head by R2@m → cb tell B1@m '#12 has a NO-GO at its head \(verdict #2\): fix it, then ask for a new review'/);
  const not = runCb(['verdict', 'withdraw', '2'], { CB_ACTOR: 'R1@m', ...at });
  assert.equal(not.code, 1);
  assert.match(not.err, /only R2@m, who recorded it, or Ahmed/);
  const wd = runCb(['verdict', 'withdraw', '#2'], { CB_ACTOR: 'R2@m', ...at });
  assert.equal(wd.code, 0, wd.err);
  assert.match(wd.out, /verdict #2 \(NO-GO on acme\/app#12 at aaaaaaaaaa\) withdrawn/);
  const ls2 = runCb(['verdicts', '12', '--repo', 'acme/app'], { CB_ACTOR: 'R1@m', ...at });
  assert.match(ls2.out, /NO-GO a{10} R2@m .* withdrawn by R2@m/);
  assert.match(ls2.out, /counted: GO$/m);
  assert.match(runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...at }).out, /READY TO MERGE\n\s+#12 GO@aaaaaaaaaa = head/);
});

test('kinds are read exactly: GO, NO-GO, NOGO, NO GO, PASS, WORDS in any case; G-O, No_Go and the like are refused', async () => {
  const sql = await db();
  const card = await seed(sql);
  for (const k of ['NOGO', 'no go', 'No-Go']) assert.equal((await add(sql, k, 'R1@m')).kind, 'NO-GO', k);
  assert.equal((await add(sql, ' go ', 'R1@m', { task: card })).kind, 'GO');
  for (const k of ['G-O', 'No_Go', 'NO  GO', 'N-O-G-O', 'GO!']) await assert.rejects(add(sql, k, 'R1@m'), /kind is GO, NO-GO, PASS, FAIL, LEAD or WORDS/, k);
  const at = fakeGh({ 12: open(A) });
  const bad = runCb(['verdict', 'No_Go', '12', '--repo', 'acme/app', '--sha', A], { CB_ACTOR: 'R1@m', ...at });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /"No_Go" is not a kind/);
  assert.equal(runCb(['verdict', 'no go', '12', '--repo', 'acme/app', '--sha', A], { CB_ACTOR: 'R1@m', ...at }).code, 0);
});

test('cb tick: a withdrawn GO keeps the PR on the rows path (no READY from a review card note); an old NO-GO with the head moved is STUCK', async () => {
  const sql = await db();
  const card = await seed(sql);
  // a review card finished with a GO note at the head, and a GO row at the head
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12', commit: 'aaaaaaa' })}, actor => 'R1@m') as id`;
  await sql`select cb.task_done(${String(rv)}, 'GO @ aaaaaaa', ${sql.json({ pr: URL + '12', commit: 'aaaaaaa' })}, 'R1@m')`;
  const go = await add(sql, 'GO', 'R1@m', { task: card });
  const tick = () => runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(A), 20: open(B) }) });
  let t = tick();
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /READY TO MERGE\n\s+#12 GO@aaaaaaaaaa = head \(verdict by R1@m\)/);
  await withdraw(sql, go.id, 'R1@m');
  t = tick();
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, /READY TO MERGE/);
  assert.doesNotMatch(t.out, /GO WITH CONDITIONS/);
  assert.match(t.out, /#12 GO withdrawn \(verdict #\d+ by R1@m\), needs review → cb add demo 'Review #12 \(GO withdrawn\)' -s next -l review --link pr=https:\/\/github\.com\/acme\/app\/pull\/12/);
  // PR 20: only a NO-GO at an older sha, the head moved on: STUCK with a delta review, not gone
  await add(sql, 'NO-GO', 'R2@m', { pr: 20, sha: A });
  t = tick();
  assert.match(t.out, /#20 NO-GO@aaaaaaaaaa by R2@m at an old sha, HEAD MOVED to bbbbbbbbbb → cb add demo 'Delta review #20 aaaaaaaaaa\.\.bbbbbbbbbb' -s next -l review --link pr=https:\/\/github\.com\/acme\/app\/pull\/20/);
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
  const [{ id: c20 }] = await sql`select cb.task_add(project => 'demo', title => 'fix rounding', status => 'review', assignee => 'B1@m',
    links => ${sql.json({ pr: URL + '20' })}, actor => 'B1@m') as id`;
  await add(sql, 'GO', 'R2@m', { pr: 20, sha: A, task: Number(c20) });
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

// ---------------------------------------------------------------- #6670 (PR 442 review follow-ups)
test('#6670: a GO names its card (-t); the card must link that PR (or none); NO-GO, PASS and WORDS may go without one', async () => {
  const sql = await db();
  const card = await seed(sql);
  await assert.rejects(add(sql, 'GO', 'R1@m'), /a GO names its card: -t <card>/);
  // another project's reviewer with no card: refused, so its own project's tick never counts it
  await sql`select cb.ensure_project('other')`;
  await sql`select cb.iam('m', 'r9', 'R9@m', 'other', role => 'reviewer')`;
  await assert.rejects(add(sql, 'GO', 'R9@m'), /a GO names its card/);
  assert.equal((await sql`select count(*)::int as n from cb.verdicts`)[0].n, 0);
  // a card linked to another PR is refused for every kind
  const [{ id: c13 }] = await sql`select cb.task_add(project => 'demo', title => 'fix rounding', status => 'review', assignee => 'B1@m',
    links => ${sql.json({ pr: URL + '13' })}, actor => 'B1@m') as id`;
  for (const [k, who] of [['GO', 'R1@m'], ['NO-GO', 'R1@m'], ['PASS', 'Q1@m']] as const)
    await assert.rejects(add(sql, k, who, { task: Number(c13) }), new RegExp(`card #${c13} links .*/pull/13, not acme/app#12`), k);
  // a card that links no PR is accepted; so is the PR's own card
  const [{ id: none }] = await sql`select cb.task_add(project => 'demo', title => 'review the totals', status => 'review', actor => 'R1@m') as id`;
  assert.equal((await add(sql, 'GO', 'R1@m', { task: Number(none) })).task_id, Number(none));
  assert.equal((await add(sql, 'GO', 'R2@m', { task: card })).task_id, card);
  assert.equal((await add(sql, 'NO-GO', 'R2@m')).kind, 'NO-GO');
  assert.equal((await add(sql, 'PASS', 'Q1@m')).kind, 'PASS');
});

test('#6670: a builder who held the PR\'s card before (released, reassigned, or the card unlinked since) cannot GO it', async () => {
  const sql = await db();
  const card = await seed(sql);
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R1@m') as id`;
  // R2 held the build card, then released it
  await sql`update cb.tasks set assignee = 'R2@m' where id = ${card}`;
  await sql`update cb.tasks set assignee = null where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: Number(rv) }), /R2@m built acme\/app#12/);
  // the card's PR link removed afterwards: its holders past and present still built it
  await sql`update cb.tasks set assignee = 'R2@m' where id = ${card}`;
  await sql`update cb.tasks set links = '{}' where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: Number(rv) }), /R2@m built acme\/app#12/);
  const [ev] = await sql`select data from cb.events where task_id = ${card} and data ? 'pr_link' order by id desc limit 1`;
  assert.deepEqual(ev.data.pr_link, { from: URL + '12', to: null });
  // a reviewer who only ever held the review card is not a builder
  assert.equal((await add(sql, 'GO', 'R1@m', { task: Number(rv) })).actor, 'R1@m');
});

// ---------------------------------------------------------------- #6671 (PR 442 review follow-ups)
test('#6671: after a push, an open delta review is named instead of another cb add; a GO note at the head asks for the row', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  const tick = () => runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(B) }) });
  let t = tick();
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb → cb add demo 'Delta review #12/);
  // the lead adds the delta review; the next tick names it and suggests no second one
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Delta review #12 aaaaaaaaaa..bbbbbbbbbb', status => 'in_progress',
    labels => '["review"]', assignee => 'R2@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R2@m') as id`;
  t = tick();
  assert.match(t.out, new RegExp(`#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb; review #${rv} is open \\(R2@m\\)`));
  assert.doesNotMatch(t.out, /cb add demo 'Delta review #12/);
  // it ends with a GO note at the head, not a row: STUCK, with the command that records the row
  await sql`select cb.task_done(${String(rv)}, 'GO @ bbbbbbb', ${sql.json({ pr: URL + '12', commit: 'bbbbbbb' })}, 'R2@m')`;
  t = tick();
  assert.doesNotMatch(t.out, /READY TO MERGE/);
  assert.match(t.out, new RegExp(`#12 review #${rv} GO@bbbbbbb by R2@m = head is a note, not a verdict row → cb tell R2@m '#12: if you gave GO at bbbbbbbbbb, record it: cb verdict GO https://github.com/acme/app/pull/12 --sha ${B} -t ${rv}'`));
  assert.doesNotMatch(t.out, /cb add demo 'Delta review #12/);
  // once the row is there, it is READY
  await add(sql, 'GO', 'R2@m', { task: Number(rv), sha: B });
  assert.match(tick().out, /READY TO MERGE\n\s+#12 GO@bbbbbbbbbb = head \(verdict by R2@m\)/);
});

// rv462 round 2: a GO note counts by the time of the note, and a withdrawn row is never asked for again
test('#6671 rv462: an old GO note does not ask for a row the reviewer withdrew; a "GO withdrawn" finish is no GO', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  const tick = () => runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(B) }) });
  const review = async (title: string) => {
    const [{ id }] = await sql`select cb.task_add(project => 'demo', title => ${title}, status => 'in_progress', labels => '["review"]',
      assignee => 'R2@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R2@m') as id`;
    return Number(id);
  };
  // 1. a GO note, then the row, then the row withdrawn, then the card finished with words that are no GO: the old note must not revive it
  const rv = await review('Delta review #12 aaaaaaaaaa..bbbbbbbbbb');
  await sql`select cb.log('demo', 'GO at bbbbbbb', ${String(rv)}, '{}', 'R2@m')`;
  const row = await add(sql, 'GO', 'R2@m', { task: rv, sha: B });
  await sql`select cb.verdict_withdraw(${row.id}, 'R2@m')`;
  await sql`select cb.task_done(${String(rv)}, 'found a problem, review again', ${sql.json({ pr: URL + '12', commit: 'bbbbbbb' })}, 'R2@m')`;
  let t = tick();
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, /is a note, not a verdict row/);
  assert.match(t.out, /#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb → cb add demo 'Delta review #12/);
  // 2. the finish itself says GO withdrawn: it is no GO either
  const rv2 = await review('Review #12 (GO withdrawn)');
  await sql`select cb.task_done(${String(rv2)}, 'GO withdrawn at bbbbbbb', ${sql.json({ pr: URL + '12', commit: 'bbbbbbb' })}, 'R2@m')`;
  t = tick();
  assert.doesNotMatch(t.out, /is a note, not a verdict row/);
});

// R1 on PR 462: only a board without cb.pr_builders (older) may leave the builders unknown; any other failure is the tick's
test('#6671: tick asks cb.pr_builders for a stuck PR: an older board without it is fine, any other error is shown', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  const tick = () => runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(B) }) });
  let t = tick();
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb/);
  // the database is shared by the tests of this file: put the function back whatever happens
  const [{ def }] = await sql`select pg_get_functiondef('cb.pr_builders(text, int, text)'::regprocedure) as def`;
  try {
  await sql`drop function cb.pr_builders`;
  t = tick();
  assert.equal(t.code, 0, t.err);
  assert.match(t.out, /#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb/);
  await sql.unsafe("create function cb.pr_builders(repo text, pr int, project text default null) returns text[] language plpgsql as $$ begin raise exception 'boom'; end $$");
  t = tick();
  assert.notEqual(t.code, 0, t.out);
  assert.match(t.err, /boom/);
  } finally {
    await sql`drop function if exists cb.pr_builders`;
    await sql.unsafe(def);
  }
});

test('#6671: WORDS is the words seat\'s exactly: area words, or a seat (any session row, however old) named WORDS@<machine>', async () => {
  const sql = await db();
  await seed(sql);
  await sql`select cb.iam('m', 'w3', 'words@m2', 'demo', role => 'reviewer')`;
  await sql`select cb.iam('m', 'w4', 'WORDS@m@n', 'demo', role => 'reviewer')`;
  for (const who of ['words@m2', 'WORDS@m@n', 'WORDS@nosession', 'Words@m'])
    await assert.rejects(add(sql, 'WORDS', who), /WORDS is the words seat's/, who);
  assert.equal((await add(sql, 'WORDS', 'WORDS@m')).actor, 'WORDS@m');
  assert.equal((await add(sql, 'WORDS', 'W1@m')).actor, 'W1@m');
  // rv462: a session row is enough, however long ago it was last seen (the check is a seat, not a live one)
  await sql`update cb.sessions set last_seen = now() - interval '30 days' where actor = 'WORDS@m'`;
  assert.equal((await add(sql, 'WORDS', 'WORDS@m')).actor, 'WORDS@m');
});

test('rv462: a GO note counts as a reason to ask only when its holder wrote it: a NO-GO reviewer, a builder\'s note, a builder\'s review card handed on', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  const tick = () => runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(B) }) });
  // (a) R2 ends the delta review with a NO-GO note and no row; the builder then logs a GO note on that card
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Delta review #12', status => 'in_progress',
    labels => '["review"]', assignee => 'R2@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R2@m') as id`;
  await sql`select cb.task_done(${String(rv)}, 'NO-GO @ bbbbbbb: totals off by one', ${sql.json({ pr: URL + '12', commit: 'bbbbbbb' })}, 'R2@m')`;
  await sql`select cb.log('demo', 'GO @ bbbbbbb', ${String(rv)}, actor => 'B1@m')`;
  let t = tick();
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, /record it: cb verdict GO/, '(a)');
  assert.match(t.out, /#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb → cb add demo 'Delta review #12/, '(a)');
  // (b) a review card the builder held, closed with a GO, then handed to R2, who never reviewed it
  await sql`update cb.tasks set status = 'cancelled' where id = ${rv}`;
  await sql`select cb.iam('m', 'r4', 'R4@m', 'demo', role => 'reviewer')`;
  const [{ id: own }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12 again', status => 'in_progress',
    labels => '["review"]', assignee => 'R4@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R4@m') as id`;
  await sql`select cb.task_done(${String(own)}, 'GO @ bbbbbbb', ${sql.json({ pr: URL + '12', commit: 'bbbbbbb' })}, 'R4@m')`;
  await sql`update cb.tasks set assignee = 'R2@m' where id = ${own}`;
  t = tick();
  assert.doesNotMatch(t.out, /record it: cb verdict GO/, '(b)');
});

test('rv462: an open review card held by one of the PR\'s builders does not stand for a review', async () => {
  const sql = await db();
  const card = await seed(sql);
  await add(sql, 'GO', 'R1@m', { task: card });
  // R2 built PR 12 (it held the build card), then opens a review card on it
  await sql`update cb.tasks set assignee = 'R2@m' where id = ${card}`;
  await sql`update cb.tasks set assignee = 'B1@m' where id = ${card}`;
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Delta review #12', status => 'in_progress',
    labels => '["review"]', assignee => 'R2@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R2@m') as id`;
  const t = runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...fakeGh({ 12: open(B) }) });
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, new RegExp(`review #${rv} is open`));
  assert.match(t.out, new RegExp(`#12 GO@aaaaaaaaaa by R1@m, HEAD MOVED to bbbbbbbbbb; review #${rv} is held by R2@m, who built it → cb add demo 'Delta review #12`));
});

// ---------------------------------------------------------------- #6714 (PR 460 review: builder check gaps)
/** demo's PR 12 card held by reviewer seat R2 (it built the PR), and R1's review card of PR 12. */
async function built(sql: any) {
  const card = await seed(sql);
  await sql`update cb.tasks set assignee = 'R2@m' where id = ${card}`;
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R1@m') as id`;
  return { card, rv: Number(rv) };
}

test('#6714: a build card turned into a review card (relabelled or retitled) still makes its holders builders', async () => {
  const sql = await db();
  const { card, rv } = await built(sql);
  await sql`update cb.tasks set labels = '{review}' where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: rv }), /R2@m built acme\/app#12/, 'relabelled');
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: card }), /R2@m built acme\/app#12/, 'relabelled, named');
  await sql`update cb.tasks set labels = '{}', title = 'Review the totals' where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: rv }), /R2@m built acme\/app#12/, 'retitled');
  // a card that was a review card from the start is still the reviewer's
  assert.equal((await add(sql, 'GO', 'R1@m', { task: rv })).actor, 'R1@m');
});

test('#6714: a PR link in any of its spellings names the same PR, for the builder check and for _pr_no', async () => {
  const sql = await db();
  const { card, rv } = await built(sql);
  const spellings = [URL + '12/files', 'acme/app#12', URL + '12#issuecomment-99', URL + '12?w=1', ' ' + URL + '12',
    'https://github.com/acme/app/pulls/12', 'https://github.com/ACME/App/pull/12', 'HTTPS://GITHUB.COM/acme/app/pull/12/'];
  for (const s of spellings) {
    await sql`update cb.tasks set links = ${sql.json({ pr: s })} where id = ${card}`;
    assert.equal((await sql`select cb._pr_no(${sql.json({ pr: s })}) as n`)[0].n, '12', s);
    // the card's link now, and the -t check: the card still links PR 12
    await assert.rejects(add(sql, 'GO', 'R2@m', { task: rv }), /R2@m built acme\/app#12/, s);
    await assert.rejects(add(sql, 'GO', 'R2@m', { task: card }), /R2@m built acme\/app#12/, s);
  }
  // other PRs and other repos stay other
  for (const s of [URL + '120', 'acme/app#120', 'https://github.com/acme/other/pull/12', 'other/app#12'])
    await assert.rejects(add(sql, 'GO', 'R1@m', { task: (await sql`update cb.tasks set links = ${sql.json({ pr: s })} where id = ${card} returning id`)[0].id }),
      /links .*, not acme\/app#12/, s);
  // _pr_no keeps reading what it read before: bare numbers and other hosts' trailing numbers
  for (const [s, n] of [['#12', '12'], ['12', '12'], ['https://dev.azure.com/o/p/_git/r/pullrequest/7', '7']] as const)
    assert.equal((await sql`select cb._pr_no(${sql.json({ pr: s })}) as n`)[0].n, n, s);
});

test('#6714: crew and part history: a cleared crew builder, a part\'s holder at build after it left build', async () => {
  const sql = await db();
  const card = await seed(sql);
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R1@m') as id`;
  await sql`update cb.tasks set crew = ${sql.json({ build: 'R2@m' })} where id = ${card}`;
  await sql`update cb.tasks set crew = '{}' where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: Number(rv) }), /R2@m built acme\/app#12/, 'crew build cleared');
  // a part of another card: R1 held it at build, then it moved on with no holder and no crew builder
  await sql`select cb.iam('m', 'r3', 'R3@m', 'demo', role => 'reviewer')`;
  const [{ id: other }] = await sql`select cb.task_add(project => 'demo', title => 'two repos', status => 'review', actor => 'B1@m') as id`;
  await sql`insert into cb.task_parts (task_id, repo, stage, status, assignee, pr) values (${other}, 'api', 'build', 'in_progress', 'R3@m', ${URL + '12'})`;
  await sql`update cb.task_parts set stage = 'review', status = 'next', assignee = null where task_id = ${other}`;
  await assert.rejects(add(sql, 'GO', 'R3@m', { task: Number(rv) }), /R3@m built acme\/app#12/, 'part holder at build');
  // R1 never built it
  assert.equal((await add(sql, 'GO', 'R1@m', { task: Number(rv) })).actor, 'R1@m');
});

// ---------------------------------------------------------------- #6714 (PR 467 review follow-ups)
test('#6714: a part\'s builder stays a builder of the PR the part linked, after the part is relinked or deleted', async () => {
  const sql = await db();
  await seed(sql);
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R1@m') as id`;
  await sql`select cb.iam('m', 'r3', 'R3@m', 'demo', role => 'reviewer')`;
  await sql`select cb.iam('m', 'r4', 'R4@m', 'demo', role => 'reviewer')`;
  const [{ id: other }] = await sql`select cb.task_add(project => 'demo', title => 'two repos', status => 'review', actor => 'B1@m') as id`;
  await sql`insert into cb.task_parts (task_id, repo, stage, status, assignee, pr) values (${other}, 'api', 'build', 'in_progress', 'R3@m', ${URL + '12'})`;
  await sql`insert into cb.task_parts (task_id, repo, stage, status, assignee, pr) values (${other}, 'web', 'build', 'in_progress', 'R4@m', ${URL + '12'})`;
  // the part's PR link moved to another PR, and the other part was deleted: both held PR 12 at build
  await sql`update cb.task_parts set pr = ${URL + '99'} where task_id = ${other} and repo = 'api'`;
  await sql`delete from cb.task_parts where task_id = ${other} and repo = 'web'`;
  await assert.rejects(add(sql, 'GO', 'R3@m', { task: Number(rv) }), /R3@m built acme\/app#12/, 'relinked part');
  await assert.rejects(add(sql, 'GO', 'R4@m', { task: Number(rv) }), /R4@m built acme\/app#12/, 'deleted part');
  // and not of PR 99 by the old link: R3 built PR 99 now, R4 never did
  assert.deepEqual((await sql`select cb._pr_builders('acme/app', 99, 'demo', null) as b`)[0].b, ['R3@m']);
});

test('#6714: a title that only starts with "review" (Reviewer prompt, Reviews page) is not a review card', async () => {
  const sql = await db();
  const card = await seed(sql);
  const [{ id: rv }] = await sql`select cb.task_add(project => 'demo', title => 'Review #12', status => 'in_progress', labels => '["review"]',
    assignee => 'R1@m', links => ${sql.json({ pr: URL + '12' })}, actor => 'R1@m') as id`;
  for (const [title, review] of [['Reviewer prompt: shorter', false], ['Reviews page: filter', false], ['Review #12', true], ['Cross-review #12 (R1)', true],
    ['Delta review 12', true], ['review: totals', true], ['Re-check #12', true], ['Review', true]] as const)
    assert.equal((await sql`select cb._is_review('{}', ${title}) as r`)[0].r, review, title);
  // so a builder whose card is titled like that still built the PR
  await sql`update cb.tasks set assignee = 'R2@m', title = 'Reviews page: redesign' where id = ${card}`;
  await assert.rejects(add(sql, 'GO', 'R2@m', { task: Number(rv) }), /R2@m built acme\/app#12/);
});

test('#6714: a PR link names its repo with the characters GitHub allows, nothing else', async () => {
  const sql = await db();
  const ref = async (s: string) => (await sql`select cb._pr_ref(${s}) as r`)[0].r;
  assert.equal(await ref('https://github.com/Acme/my-app.v2_x/pull/12'), 'acme/my-app.v2_x#12');
  for (const s of ['https://github.com/ac me/app/pull/12', 'https://github.com/acme/app$x/pull/12', 'https://github.com/acme/app/extra/pull/12']) assert.equal(await ref(s), null, s);
});

// #660: a refused verdict names the next command: the card that already links the PR (its link or a part's, any status but cancelled), else
// the cb add that opens its review card (the same one the tick prints for a moved head). R4's NO-GO on PR 748: cb search misses a card
// whose PR appears only in its link, so the hint reads the links itself
test('#660: a GO with no card, or with a card of another PR, names the PR\'s own card, or the cb add that opens its review card', async () => {
  const sql = await db();
  const card = await seed(sql);
  // PR 12 has a card (its link only, no "PR 12" in the title): named, with -t
  await assert.rejects(add(sql, 'GO', 'R1@m'), new RegExp(`Card #${card} already links PR 12: name it with -t ${card}`));
  const [{ id: c13 }] = await sql`select cb.task_add(project => 'demo', title => 'fix rounding', status => 'review', assignee => 'B1@m',
    links => ${sql.json({ pr: URL + '13' })}, actor => 'B1@m') as id`;
  await assert.rejects(add(sql, 'GO', 'R1@m', { task: Number(c13) }), new RegExp(`Card #${card} already links PR 12: name it with -t ${card}`));
  // a card whose part links PR 14 is found too; a cancelled card is not
  const [{ id: multi }] = await sql`select cb.task_add(project => 'demo', title => 'two repos', status => 'review', actor => 'B1@m') as id`;
  await sql`insert into cb.task_parts (task_id, repo, stage, pr) values (${multi}, 'app', 'review', ${URL + '14'})`;
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 14 }), new RegExp(`Card #${multi} already links PR 14: name it with -t ${multi}`));
  await sql`update cb.tasks set status = 'cancelled' where id = ${multi}`;
  const none = /cb search "PR 14"; none yet: cb add demo "Review PR 14" -s next -l review --link pr=https:\/\/github\.com\/acme\/app\/pull\/14, then -t its id/;
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 14 }), none);
  // R4's NO-GO at b190a8c7: a card of another project is no card for this seat (the verdict would refuse it): it is not named, and it does not use up
  // the limit before the seat's own project is read
  await sql`select cb.ensure_project('other')`;
  for (const n of [16, 16, 16, 16]) await sql`select cb.task_add(project => 'other', title => 'their review', status => 'review', links => ${sql.json({ pr: URL + n })}, actor => 'R1@m')`;
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 16 }), /Find it: cb search "PR 16"; none yet: cb add demo "Review PR 16"/);
  const [{ id: mine }] = await sql`select cb.task_add(project => 'demo', title => 'our review', status => 'review', links => ${sql.json({ pr: URL + '16' })}, actor => 'R1@m') as id`;
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 16 }), new RegExp(`Card #${mine} already links PR 16: name it with -t ${mine}$`));
  // no card at all for PR 15: the cb add
  await assert.rejects(add(sql, 'GO', 'R1@m', { pr: 15 }), /cb add demo "Review PR 15" -s next -l review --link pr=https:\/\/github\.com\/acme\/app\/pull\/15, then -t its id/);
});
