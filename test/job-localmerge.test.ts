// #6652: cb run --pr is built by the runner (the PR head merged on the current origin main), not read from GitHub's merge ref.
// The board's side: only a runner that says 'localmerge' takes a PR job (an older one would run GitHub's possibly stale merge ref);
// the runner records the base and head it merged (cb.job_set_merge) for merge-on-green (#6646). The runner's merge itself is in
// test/runner.test.ts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';
import { help } from '../cli/help.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };
const refusal = (re: RegExp) => (e: any) => { assert.match(String(e.message), re); return true; };
const B = 'b'.repeat(40), H = 'c'.repeat(40);

async function setup(caps: Record<string, string[] | null>) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runners: Record<string, any> = {};
  for (const [name, c] of Object.entries(caps)) {
    const r = runners[name] = conn(`cb-runner/${name}`);
    await r`select cb.runner_hello(${name}, 'http://127.0.0.1:1', ${r.json([{ project: 'demo', recipe: 'test', params: {}, db: false }] as any)}, caps => ${c ? r.json([...c, 'claim_no']) : null})`;
  }
  const session = conn('claude-session');
  const addPr = (pr: number, pin: string | null = null) =>
    session`select cb.job_add('demo', 'test', null, '{}'::jsonb, null, 'B1@mac', null, ${pin}, ${pr}::int) as r`.then((x: any) => x[0].r);
  return { sql, runners, session, addPr };
}

test('a runner from before #6652 (it says pr, not localmerge) never claims a PR job; one that says localmerge does', async () => {
  const { sql, runners: { old, pc }, addPr } = await setup({ old: ['pr'], pc: ['pr', 'localmerge'] });
  const j = await addPr(12);
  assert.equal((await old`select cb.job_claim('old', true) as c`)[0].c, null, 'the old runner leaves it');
  assert.equal((await pc`select cb.job_claim('pc', true) as c`)[0].c?.id, j.id);
  assert.equal((await sql`select runner from cb.jobs where id = ${j.id}`)[0].runner, 'pc');
});

test('a PR job is refused at queue time while no live runner builds the merge itself, and pinned to one that does not', async () => {
  const { sql, addPr } = await setup({ old: ['pr'], pc: ['pr', 'localmerge'] });
  await assert.rejects(addPr(12, 'old'), refusal(/old does not run PR jobs yet/));
  assert.equal((await addPr(12, 'pc')).pin, 'pc');
  await sql`update cb.runners set last_seen = now() - interval '2 minutes' where name = 'pc'`;
  await assert.rejects(addPr(13), refusal(/no live runner of demo runs PR jobs yet/));
});

test('job_set_merge records the base and head the runner merged, once, only for its own running job, full shas only', async () => {
  const { sql, runners: { pc, other }, session, addPr } = await setup({ pc: ['pr', 'localmerge'], other: ['pr', 'localmerge'] });
  const j = await addPr(12, 'pc');
  // queued: not running yet, nothing recorded
  assert.equal((await pc`select cb.job_set_merge(${j.id}, 'pc', ${B}, ${H}) as r`)[0].r, false);
  await pc`select cb.job_claim('pc', true)`;
  assert.equal((await other`select cb.job_set_merge(${j.id}, 'other', ${B}, ${H}) as r`)[0].r, false, 'another runner\'s job');
  await assert.rejects(pc`select cb.job_set_merge(${j.id}, 'pc', 'abc1234', ${H})`, refusal(/full commit sha/));
  await assert.rejects(pc`select cb.job_set_merge(${j.id}, 'pc', ${B}, ${'C'.repeat(40)})`, refusal(/full commit sha/));
  await assert.rejects(session`select cb.job_set_merge(${j.id}, 'pc', ${B}, ${H})`, refusal(/only the runner/));
  assert.equal((await pc`select cb.job_set_merge(${j.id}, 'pc', ${B}, ${H}) as r`)[0].r, true);
  const row = (await sql`select merge_base, merge_head from cb.jobs where id = ${j.id}`)[0];
  assert.deepEqual({ ...row }, { merge_base: B, merge_head: H });
  // write-once: a second write in the same run is refused, and the first stays
  await assert.rejects(pc`select cb.job_set_merge(${j.id}, 'pc', ${'e'.repeat(40)}, ${H})`, refusal(/already has its merge recorded/));
  assert.equal((await sql`select merge_base from cb.jobs where id = ${j.id}`)[0].merge_base, B);
  // cb job show --json reads the row: both are there
  const got = (await sql`select cb.job_get(${j.id}) as j`)[0].j;
  assert.equal(got.merge_base, B);
  assert.equal(got.merge_head, H);
  // a job that is not a PR job records nothing
  const plain = (await session`select cb.job_add('demo', 'test', 'abcdef1', '{}'::jsonb, null, 'B1@mac', null, 'pc') as r`)[0].r;
  await pc`select cb.job_finish(${j.id}, 'pc', 'passed', 0, 'ok')`;
  await pc`select cb.job_claim('pc', true)`;
  await assert.rejects(pc`select cb.job_set_merge(${plain.id}, 'pc', ${B}, ${H})`, refusal(/not a PR job/));
});

test('a job handed back to the queue forgets the merge it recorded (so its next run records its own), and a retry starts with none', async () => {
  const { sql, runners: { pc }, addPr } = await setup({ pc: ['pr', 'localmerge'] });
  const j = await addPr(12);
  const first = (await pc`select cb.job_claim('pc', true) as j`)[0].j;
  await pc`select cb.job_set_merge(${j.id}, 'pc', ${B}, ${H}, ${first.claim_no})`;
  assert.equal((await pc`select cb.job_requeue(${j.id}, 'pc', 'lane port taken', true, ${first.claim_no}) as r`)[0].r, 'queued');
  assert.deepEqual({ ...(await sql`select merge_base, merge_head from cb.jobs where id = ${j.id}`)[0] }, { merge_base: null, merge_head: null });
  const retry = (await pc`select cb.job_claim('pc', true) as j`)[0].j;
  assert.equal((await pc`select cb.job_set_merge(${j.id}, 'pc', ${'e'.repeat(40)}, ${H}, ${first.claim_no}) as r`)[0].r, false, 'a stale claim cannot write replacement metadata');
  await pc`select cb.job_set_merge(${j.id}, 'pc', ${B}, ${H}, ${retry.claim_no})`;
  await pc`select cb.job_finish(${j.id}, 'pc', 'passed', 0, 'ok', false, ${retry.claim_no})`;
  const n = (await sql`select cb.job_retry(${j.id}::bigint, 'ahmed') as n`)[0].n;
  assert.deepEqual({ ...(await sql`select merge_base, merge_head from cb.jobs where id = ${n.id}`)[0] }, { merge_base: null, merge_head: null });
});

test('help for cb run says a PR job is the head merged on the current main by the runner, not GitHub\'s merge ref', () => {
  const run = JSON.stringify(help('run'));
  assert.match(run, /merges the PR head \(GitHub's refs\/pull\/<n>\/head\) on the current tip of main \(master when origin has no main; never origin\/HEAD/);
  assert.match(run, /never GitHub's merge ref/);
  assert.match(run, /merge conflict: PR #N does not merge onto main/);
  assert.match(run, /merge_base and merge_head/);
});
