// #6179: two runners may offer a recipe of the same name with different parameters (one takes app + files, the other files
// only). A runner claims only a job its own recipe can run, and a new job is queued only when a live runner's recipe takes
// its parameters; before, either runner claimed it and the wrong one ended it "bad parameter app: unknown".
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const conn = (app: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: app } }); clients.push(c); return c; };

const PC = [{ project: 'demo', recipe: 'itest', params: { files: { min: 1, max: 20 } }, db: false }];
const VPS = [{ project: 'demo', recipe: 'itest', params: { app: { min: 1, max: 1 }, files: { min: 1, max: 20 } }, db: false },
  { project: 'demo', recipe: 'check', params: {}, db: false }];

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  await runner`select cb.runner_hello('pc', 'http://127.0.0.1:1', ${runner.json(PC as any)})`;
  await runner`select cb.runner_hello('vps', 'http://127.0.0.1:1', ${runner.json(VPS as any)})`;
  const session = conn('claude-session');
  const add = (params: any, recipe = 'itest') =>
    session`select cb.job_add('demo', ${recipe}, 'abcdef1234', ${session.json(params)}, null, 'B1@mac') as r`.then((r: any) => r[0].r);
  const claim = (who: string) => runner`select cb.job_claim(${who}, true) as j`.then((r: any) => r[0].j);
  return { sql, add, claim };
}

test('a job with a parameter only one runner\'s recipe takes goes to that runner, never the other', async () => {
  const { add, claim } = await setup();
  const { id } = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  assert.equal(await claim('pc'), null, 'the runner whose itest has no app parameter leaves it');
  const j = await claim('vps');
  assert.equal(j?.id, id);
  assert.equal(j.runner, 'vps');
});

test('a files-only job is not claimed by the runner whose recipe needs an app, and does not hold up the jobs behind it', async () => {
  const { add, claim } = await setup();
  const first = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  const second = await add({ files: ['b.test.ts'] });
  assert.equal((await claim('pc'))?.id, second.id, 'pc skips the app job ahead of it and takes the one it can run');
  assert.equal((await claim('pc')), null);
  assert.equal((await claim('vps'))?.id, first.id);
  assert.equal(await claim('vps'), null, 'the files-only job needs an app on vps');
});

test('a new job needs a live runner whose recipe takes its parameters', async () => {
  const { sql, add } = await setup();
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'vps'`;
  // a live runner offers the recipe but none of its recipes takes the parameters: said so, not "no runner is live"
  await assert.rejects(add({ app: ['claims-api'], files: ['a.test.ts'] }), /no live runner for demo has a recipe itest that takes these parameters/, 'only pc is live, and its itest has no app');
  const ok = await add({ files: ['a.test.ts'] });
  assert.ok(ok.id, 'pc takes a files-only job');
  // no live runner offers the recipe at all: the old words
  await sql`update cb.runners set last_seen = now() - interval '5 minutes'`;
  await assert.rejects(add({ files: ['a.test.ts'] }), /no runner is live for demo/);
});

test('a job only a down runner takes is claimed by a live one and ended with its reason, not left waiting silently', async () => {
  const { sql, add, claim } = await setup();
  const { id } = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'vps'`; // vps goes down with the job queued
  assert.equal((await claim('pc'))?.id, id, 'only a runner that stopped beating takes it: pc claims it, and its own check says bad parameter app');
});

// "down" is a runner that stopped beating, not one that is paused or draining: those still own their queue (the dashboard says so)
test('a job only a paused or draining runner takes stays for it while it beats; once it stops beating, a live runner claims it', async () => {
  const { sql, add, claim } = await setup();
  const { id } = await add({ app: ['claims-api'], files: ['a.test.ts'] });
  for (const mode of ['paused', 'draining']) {
    await sql`update cb.runners set mode = ${mode}, last_seen = now() where name = 'vps'`;
    assert.equal(await claim('pc'), null, `vps is ${mode} but beating: pc leaves its app job`);
  }
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'vps'`;
  assert.equal((await claim('pc'))?.id, id, 'vps stopped beating: pc claims it');
});

test('parameters no runner offers are still refused with the old words, and a plain recipe is unchanged', async () => {
  const { add, claim } = await setup();
  await assert.rejects(add({ zzz: ['a'], files: ['a'] }), /unknown parameter zzz for recipe itest/);
  await assert.rejects(add({ app: ['x'] }), /unknown parameter app for recipe itest/, 'neither takes it: the first runner\'s words, as before');
  const { id } = await add({}, 'check');
  assert.equal(await claim('pc'), null, 'pc has no check recipe');
  assert.equal((await claim('vps'))?.id, id);
});

test('a row no runner\'s recipe takes (written around job_add) is still claimed, so the runner\'s own check ends it', async () => {
  const { sql, claim } = await setup();
  const [{ id }] = await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester) values ('demo', 'main', 'itest', '{}', 'abcdef1', 'forged') returning id`;
  assert.equal((await claim('pc'))?.id, Number(id), 'neither runner takes it: the first to ask gets it and its own fence says bad job row');
});

// params that are no object (an array, null, a string, a number) make jsonb_object_keys throw: that claim failed every tick and
// claimed nothing, good jobs included. They count as taken, so the runner claims the row and its own check ends it.
test('a forged row whose params are no JSON object does not stop a runner claiming (and is claimed itself)', async () => {
  const { sql, add, claim } = await setup();
  const ids: number[] = [];
  for (const forged of ['[]', 'null', '"x"', '7'])
    ids.push(Number((await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester) values ('demo', 'main', 'itest', ${forged}::text::jsonb, 'abcdef1', 'forged') returning id`)[0]!.id));
  const good = await add({ files: ['a.test.ts'] });
  const got: number[] = [];
  for (let i = 0; i < 6; i++) { const j = await claim('pc'); if (!j) break; got.push(j.id); }
  assert.deepEqual(got.sort((a, b) => a - b), [...ids, good.id].sort((a, b) => a - b), 'every row is claimed, none throws');
});

// #6208: the board also judges each parameter's pattern (and is told its paths rule): two runners may offer one recipe name
// with the same keys and counts but another pattern, and the one whose pattern refuses a value used to claim the job and
// end it "bad parameter". A runner that published only min and max (older code) takes any value, as before.
test('a job whose values only one runner\'s pattern accepts goes to that runner, and is queued only while one is live', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  const offer = (pattern: string, extra: object = {}) =>
    [{ project: 'demo', recipe: 'itest', params: { files: { min: 1, max: 20, pattern, paths: true, ...extra } }, db: false }];
  await runner`select cb.runner_hello('unit', 'http://127.0.0.1:1', ${runner.json(offer('^[a-z-]+\\.test\\.ts$') as any)})`;
  await runner`select cb.runner_hello('e2e', 'http://127.0.0.1:1', ${runner.json(offer('^e2e/.*\\.spec\\.ts$') as any)})`;
  const session = conn('claude-session');
  const add = (files: string[]) => session`select cb.job_add('demo', 'itest', 'abcdef1234', ${session.json({ files })}, null, 'B1@mac') as r`.then((r: any) => r[0].r);
  const claim = (who: string) => runner`select cb.job_claim(${who}, true) as j`.then((r: any) => r[0].j);
  const spec = await add(['e2e/a.spec.ts']), unit = await add(['a-b.test.ts']);
  // job_add refuses a list no runner's pattern takes, naming the value: such a row exists only written around it
  await assert.rejects(add(['e2e/a.spec.ts', 'a.test.ts']), /takes these parameters \(files: a\.test\.ts does not match \^e2e\/\.\*\\\.spec\\\.ts\$\)|takes these parameters \(files: e2e\/a\.spec\.ts does not match/);
  assert.equal((await claim('unit'))?.id, unit.id, 'unit takes the file its pattern accepts, and skips the e2e job ahead of it');
  assert.equal(await claim('unit'), null, 'the e2e job is not unit\'s');
  assert.equal((await claim('e2e'))?.id, spec.id);
  assert.equal(await claim('e2e'), null);
  // the mixed list no runner takes is what a hand-written row looks like: still claimed (by whoever asks), so its own check ends it
  const [both] = await sql`insert into cb.jobs (project, repo, recipe, params, sha, requester) values ('demo', 'main', 'itest', ${sql.json({ files: ['e2e/a.spec.ts', 'a.test.ts'] })}, 'abcdef1', 'forged') returning id`;
  assert.equal((await claim('e2e'))?.id, Number(both!.id));
  // queue time: with only the unit runner live, an e2e file is refused, naming the parameters
  await sql`delete from cb.jobs`;
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'e2e'`;
  // and the refusal says what the live runner expects, so the filer does not guess (#6208)
  await assert.rejects(add(['e2e/a.spec.ts']), (e: any) => {
    assert.match(e.message, /no live runner for demo has a recipe itest that takes these parameters \(files: e2e\/a\.spec\.ts does not match \^\[a-z-\]\+\\\.test\\\.ts\$\)/);
    return true;
  });
  assert.ok((await add(['a-b.test.ts'])).id);
});

test('a pattern the board cannot read, a value that is no string and a runner that published no pattern never keep a job from being claimed', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  const hello = (name: string, spec: object) =>
    runner`select cb.runner_hello(${name}, 'http://127.0.0.1:1', ${runner.json([{ project: 'demo', recipe: 'itest', params: { files: spec }, db: false }] as any)})`;
  await hello('old', { min: 1, max: 20 });          // code from before: min and max only
  await hello('broken', { min: 1, max: 20, pattern: '(' }); // does not compile in Postgres (nor in JS: the runner never loads it)
  const takes = (rp: object, params: object) => sql`select cb._recipe_takes(${sql.json(rp as any)}, ${sql.json(params as any)}) as t`.then((r: any) => r[0].t);
  assert.equal(await takes({ files: { min: 1, max: 20 } }, { files: ['anything.at.all'] }), true);
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '(' } }, { files: ['x'] }), true, 'a pattern Postgres cannot compile is the runner\'s own check');
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^a' } }, { files: [7, 'a1'] }), true, 'a non-string value is the runner\'s "bad job row", not a pattern miss');
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^a' } }, { files: ['b1'] }), false);
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^a' } }, { files: ['a1', 'b1'] }), false, 'every value must fit');
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^a', paths: false } }, { files: ['a1'] }), true);
  // PR 414 review: Postgres reads \b (backspace), \B (a backslash), \a (BEL) and \x (more digits) other than JS does, and its POSIX
  // brackets are not JS's: such a pattern is not judged here (taken, as before this card), so a value the runner would run is not refused
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '\\bfoo\\b' } }, { files: ['foo-bar'] }), true, '\\bfoo\\b takes foo-bar');
  for (const pattern of ['^a\\Bb', '^\\a', '^\\x41', '^[[:alpha:]]+$', '^[[.a.]]', '^[[=a=]]', '^[]a]', '^\\e', '^\\y']) {
    assert.equal(await takes({ files: { min: 1, max: 20, pattern } }, { files: ['ZZ'] }), true, `${pattern} is not judged`);
  }
  // PR 414 re-read: three more shapes the runner's RegExp takes and a Postgres regex refuses
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^[^[:digit:]]*$' } }, { files: ['1'] }), true, 'a POSIX class not at a bracket start: JS reads [:digit:] as plain characters');
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^(a)?\\1b$' } }, { files: ['b'] }), true, 'a back-reference to a group that did not match: JS matches empty');
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^[^]x]?$' } }, { files: ['ax'] }), true, '[^] is any character in JS, a literal ] in Postgres');
  // PR 414 re-read 2: \c before a non-letter is a backslash then c in JS, a control character plus the next character in Postgres
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '^[\\c.]+$' } }, { files: ['c'] }), true, '\\c in a bracket: the characters \\ and c in JS');
  assert.equal(await takes({ files: { min: 1, max: 20, pattern: '\\c|x' } }, { files: ['x'] }), true, '\\c|x takes x');
  // the escapes both flavours read alike are still judged, and an escaped backslash does not hide a plain letter after it
  for (const pattern of ['^\\d+$', '^\\w+\\.ts$', '^a\\sb$', '^\\u0061', '^a\\tb', '^\\\\bfoo$']) {
    assert.equal(await takes({ files: { min: 1, max: 20, pattern } }, { files: ['ZZ'] }), false, `${pattern} is judged`);
  }
});

// #6208 (lead): runners still on min and max only code (the dev-vps runner, the Mac) keep saying hello and claiming while another
// runner already publishes patterns: a recipe row with no pattern counts as any value, beside one that has one.
test('a runner still on min/max-only code takes any value beside a runner that publishes patterns, through hello, queue and claim', async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`update cb.projects set squad = '{"roles": {"builder": {}}}'::jsonb where slug = 'demo'`;
  await sql`insert into cb.sessions (machine, pane, actor, project, role) values ('mac','p2','B1@mac','demo','builder')`;
  const runner = conn('cb-runner/test');
  const offer = (spec: object) => [{ project: 'demo', recipe: 'itest', params: { files: spec }, db: false }];
  await runner`select cb.runner_hello('old', 'http://127.0.0.1:1', ${runner.json(offer({ min: 1, max: 20 }) as any)})`;
  await runner`select cb.runner_hello('new', 'http://127.0.0.1:1', ${runner.json(offer({ min: 1, max: 20, pattern: '^[a-z]+\\.test\\.ts$', paths: true }) as any)})`;
  assert.deepEqual((await sql`select runner, params from cb.runner_recipes order by runner`).map((r: any) => [r.runner, Object.keys(r.params.files).sort().join()]),
    [['new', 'max,min,paths,pattern'], ['old', 'max,min']], 'each stored as published');
  const session = conn('claude-session');
  const add = (files: string[]) => session`select cb.job_add('demo', 'itest', 'abcdef1234', ${session.json({ files })}, null, 'B1@mac') as r`.then((r: any) => r[0].r);
  const claim = (who: string) => runner`select cb.job_claim(${who}, true) as j`.then((r: any) => r[0].j);
  const odd = await add(['Odd_Name.spec.ts']); // the new runner's pattern refuses it, the old one's recipe has none: queued, and only old takes it
  assert.equal(await claim('new'), null, 'new leaves it');
  assert.equal((await claim('old'))?.id, odd.id);
  const plain = await add(['a.test.ts']);
  assert.equal((await claim('new'))?.id, plain.id, 'a value both take goes to whoever asks');
  // with only the old runner live, anything is queued (no pattern to judge)
  await sql`update cb.runners set last_seen = now() - interval '5 minutes' where name = 'new'`;
  assert.ok((await add(['Odd_Name.spec.ts'])).id);
});
