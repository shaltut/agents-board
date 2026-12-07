// #6738: two more verdict kinds for a merge gate that needs a lead's say and a QA that can say no. LEAD is the project lead's
// or an architect's (like GO, never the PR's builder, and it names its card); a NO-GO at the same sha cancels it as it
// cancels a GO. FAIL is QA's no: it cancels a PASS at the same sha. PASS and FAIL also come from the QA architect (an
// architect seat bound with --area qa), who is no qa seat.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const URL = 'https://github.com/acme/app/pull/';
const dir = mkdtempSync(join(tmpdir(), 'cb-verdicts-lf-'));
let n = 0;
function fakeGh(prs: Record<string, any>) {
  const f = join(dir, `gh${++n}.mjs`);
  writeFileSync(f, `const prs = ${JSON.stringify(prs)};
    const q = process.argv.find((a) => a.startsWith('query='));
    const repo = {}; for (const [, n] of q.matchAll(/p(\\d+): *pullRequest/g)) repo['p' + n] = prs[n] ?? null;
    process.stdout.write(JSON.stringify({ data: { repository: repo } }));`);
  return { CB_GH: f, CB_GH_CACHE: join(dir, `cache${n}.json`) };
}
const open = (head: string) => ({ state: 'OPEN', headRefOid: head, mergeable: 'MERGEABLE' });

async function seed() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  for (const [key, actor, role, area] of [['b1', 'B1@m', 'builder', null], ['r1', 'R1@m', 'reviewer', null], ['q1', 'Q1@m', 'qa', null],
    ['l1', 'L1@m', 'lead', null], ['a1', 'A1@m', 'architect', null], ['a2', 'QLEAD@m', 'architect', 'qa']])
    await sql`select cb.iam('m', ${key}, ${actor}, 'demo', role => ${role}, area => ${area})`;
  const [{ id }] = await sql`select cb.task_add(project => 'demo', title => 'fix totals', status => 'review', assignee => 'B1@m',
    links => ${sql.json({ pr: URL + '12' })}, actor => 'B1@m') as id`;
  return { sql, card: Number(id) };
}
const add = (sql: any, kind: string, actor: string, o: { sha?: string; task?: number | null } = {}) =>
  sql`select cb.verdict_add(kind => ${kind}, repo => 'acme/app', pr => 12, sha => ${o.sha ?? A}, task_id => ${o.task ?? null}, actor => ${actor}) as v`.then((r: any) => r[0].v);
const list = (sql: any, head: string | null) => sql`select cb.verdict_list(repo => 'acme/app', pr => 12, head => ${head}) as v`.then((r: any) => r[0].v);

test('LEAD: the lead seat or an architect records it, with its card; a builder, reviewer or qa seat does not; the owner may', async () => {
  const { sql, card } = await seed();
  assert.equal((await add(sql, 'lead', 'L1@m', { task: card })).kind, 'LEAD');
  assert.equal((await add(sql, 'LEAD', 'A1@m', { task: card })).kind, 'LEAD');
  assert.equal((await add(sql, 'LEAD', 'QLEAD@m', { task: card })).kind, 'LEAD');
  for (const who of ['B1@m', 'R1@m', 'Q1@m']) await assert.rejects(add(sql, 'LEAD', who, { task: card }), /LEAD is the project lead's or an architect seat's/, who);
  await assert.rejects(add(sql, 'LEAD', 'L1@m'), /a LEAD names its card: -t <card>/);
  assert.equal((await add(sql, 'LEAD', 'ahmed', { task: card })).actor, 'ahmed');
  assert.deepEqual((await list(sql, A)).counted, ['LEAD']);
});

test('LEAD is never the PR builder\'s: an architect who held the PR\'s card is refused', async () => {
  const { sql, card } = await seed();
  await sql`update cb.tasks set assignee = 'A1@m' where id = ${card}`;
  await assert.rejects(add(sql, 'LEAD', 'A1@m', { task: card }), /A1@m built acme\/app#12: its LEAD comes from another seat/);
  assert.equal((await add(sql, 'LEAD', 'L1@m', { task: card })).kind, 'LEAD');
});

test('PASS and FAIL: a qa seat, or the QA architect (architect bound --area qa); not another architect, reviewer or builder', async () => {
  const { sql } = await seed();
  for (const k of ['PASS', 'FAIL']) {
    assert.equal((await add(sql, k, 'Q1@m')).kind, k);
    assert.equal((await add(sql, k.toLowerCase(), 'QLEAD@m')).kind, k);
    for (const who of ['A1@m', 'R1@m', 'B1@m', 'L1@m']) await assert.rejects(add(sql, k, who), new RegExp(`${k} is a qa seat's or the QA architect's`), `${k} ${who}`);
    assert.equal((await add(sql, k, 'ahmed')).actor, 'ahmed');
  }
});

test('FAIL cancels a PASS at the same sha, NO-GO cancels GO and LEAD; neither FAIL nor NO-GO is a counted kind; a stale one cancels nothing', async () => {
  const { sql, card } = await seed();
  await add(sql, 'GO', 'R1@m', { task: card });
  await add(sql, 'LEAD', 'L1@m', { task: card });
  await add(sql, 'PASS', 'Q1@m');
  assert.deepEqual((await list(sql, A)).counted, ['GO', 'LEAD', 'PASS']);
  const f = await add(sql, 'FAIL', 'Q1@m');
  let now = await list(sql, A);
  assert.deepEqual(now.counted, ['GO', 'LEAD'], 'the PASS no longer counts');
  assert.deepEqual(now.fail, [f.id]);
  const ng = await add(sql, 'NO-GO', 'R1@m');
  now = await list(sql, A);
  assert.deepEqual(now.counted, [], 'GO and LEAD no longer count');
  assert.deepEqual(now.nogo, [ng.id]);
  // the head moved: both rows are stale, and the old FAIL does not cancel a PASS given at the new head
  await add(sql, 'PASS', 'Q1@m', { sha: B });
  now = await list(sql, B);
  assert.deepEqual(now.counted, ['PASS']);
  assert.deepEqual(now.fail, []);
  // QA takes the FAIL back: the PASS at that sha counts again
  await sql`select cb.verdict_withdraw(${f.id}, 'Q1@m')`;
  assert.deepEqual((await list(sql, A)).counted, ['PASS']);
});

test('the kind error names all six kinds', async () => {
  const { sql } = await seed();
  await assert.rejects(add(sql, 'MAYBE', 'R1@m'), /kind is GO, NO-GO, PASS, FAIL, LEAD or WORDS/);
});

test('cb tick: a FAIL at the head is STUCK; a LEAD at the head is named beside the GO; cb verdict reads the new kinds', async () => {
  const { sql, card } = await seed();
  await add(sql, 'GO', 'R1@m', { task: card });
  await add(sql, 'LEAD', 'L1@m', { task: card });
  const at = fakeGh({ 12: open(A) });
  const group = (out: string, t: string) => out.split(/\n(?=\S)/).find((s) => s.startsWith(t)) ?? '';
  let r = runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...at });
  assert.equal(r.code, 0, r.err);
  assert.match(group(r.out, 'READY TO MERGE'), /#12 GO@aaaaaaaaaa = head \(verdict by R1@m; LEAD\)/);
  r = runCb(['verdict', 'FAIL', '12', '--repo', 'acme/app', '--sha', A], { CB_ACTOR: 'Q1@m', ...at });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /FAIL recorded for acme\/app#12/);
  assert.match(r.out, /every PASS at this sha stops counting/);
  r = runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', ...at });
  assert.doesNotMatch(r.out, /READY TO MERGE/);
  assert.match(group(r.out, 'STUCK'), /#12 FAIL@aaaaaaaaaa = head by Q1@m/);
  r = runCb(['verdicts', '12', '--repo', 'acme/app'], { CB_ACTOR: 'orch@test', ...at });
  assert.match(r.out, /FAIL .*Q1@m/);
  assert.match(r.out, /FAIL #\d+ at the head cancels the PASS/);
});

test('a pane\'s guard role (CB_ROLE) must be one the kind takes: a builder pane cannot record LEAD or FAIL', async () => {
  const { sql } = await seed();
  void sql;
  const at = fakeGh({ 12: open(A) });
  for (const [kind, role] of [['LEAD', 'builder'], ['FAIL', 'reviewer']] as const) {
    const r = runCb(['verdict', kind, '12', '--repo', 'acme/app', '--sha', A], { CB_ACTOR: 'Q1@m', CB_ROLE: role, ...at });
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`CB_ROLE is ${role}.*a ${kind} is `));
  }
});
