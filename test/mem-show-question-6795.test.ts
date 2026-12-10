// #6795: cb mem show Q<n> prints one question with its answer: the chosen option, who answered and when, and the memory
// the answer made. Read-only, for the seats of the question's project (and Ahmed).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { postgres, TEST_URL } from './helpers.ts';
import { freshDb, runCb as cb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db() { const s = await freshDb(); clients.push(s); return s; }
/** A session's connection: anything but the dashboard's application_name. */
function session() { const s = postgres(TEST_URL, { onnotice: () => {} }); clients.push(s); return s; }

const OPTIONS = [{ label: 'Merge now (Recommended)', why: 'fast' }, { label: 'Wait', why: 'safe' }];

async function seed() {
  const web = await db();
  const s = session();
  await web`select cb.ensure_project('demo')`;
  await web`select cb.ensure_project('other')`;
  await s`select cb.iam('pc', 'p1', 'B1@pc', 'demo', 'builder')`;
  await s`select cb.iam('pc', 'p2', 'B2@pc', 'other', 'builder')`;
  return { web, s };
}
const ask = async (s: any, body: string, options: unknown = null) =>
  (await s`select cb.ask('demo', ${body}, ${options === null ? null : s.json(options)}, false, null, null, null, false, 'B1@pc') as q`)[0].q;

test('#6795: an answered question shows its answer, the picked option, who answered and the ruling made from it', async () => {
  const { web, s } = await seed();
  const q = await ask(s, 'Merge now and owe the docs?', OPTIONS);
  const open = (await s`select cb.question_show(${'Q' + q}, 'B1@pc') as m`)[0].m;
  assert.equal(Number(open.id), Number(q));
  assert.equal(open.status, 'open');
  assert.equal(open.answer, null);
  assert.deepEqual(open.memories, []);

  await web`select cb.answer(${String(q)}, 'Merge now — owe the docs as a board task', 'ahmed')`;
  const m = (await s`select cb.mem_rule(${'Q' + q}, null, 'orch@pc') as m`)[0].m;
  for (const id of [`Q${q}`, `q${q}`]) {
    const r = (await s`select cb.question_show(${id}, 'B1@pc') as m`)[0].m;
    assert.equal(r.project, 'demo');
    assert.equal(r.asked_by, 'B1@pc');
    assert.equal(r.body, 'Merge now and owe the docs?');
    assert.equal(r.status, 'answered');
    assert.equal(r.answer, 'Merge now — owe the docs as a board task');
    assert.equal(r.answered_by, 'ahmed');
    assert.ok(r.answered_at);
    assert.deepEqual(r.picked, ['Merge now (Recommended)']);
    assert.deepEqual(r.memories.map((x: any) => Number(x.id)), [Number(m.id)]);
    assert.equal(r.memories[0].status, 'proposed');
  }
  // a plain number is still a memory id, not a question
  // a Q is not a memory id, and a plain number is still no question
  await assert.rejects(s`select cb.mem_show(${'Q' + q})`, /bad memory id/);
  await assert.rejects(s`select cb.mem_show('99999999')`, /memory M99999999 not found/);
});

test('#6795: a seat of another project is refused; the dashboard reads any; an unknown question is named', async () => {
  const { web, s } = await seed();
  const q = await ask(s, 'Private to demo?');
  await assert.rejects(s`select cb.question_show(${'Q' + q}, 'B2@pc')`, /not in your project/);
  await assert.rejects(s`select cb.question_show(${'Q' + q}, null)`, /not in your project/);
  await assert.rejects(s`select cb.question_show(${'Q' + q}, 'nobody@pc')`, /not in your project/);
  await assert.rejects(s`select cb.question_show(${'Q' + q}, 'ahmed')`, /not in your project/); // a session cannot read as ahmed
  assert.equal((await web`select cb.question_show(${'Q' + q}) as m`)[0].m.body, 'Private to demo?');
  await assert.rejects(s`select cb.question_show('Q99999999', 'B1@pc')`, /question Q99999999 not found/);
  // reading writes nothing: no event, no actor row
  const before = (await web`select count(*)::int as n from cb.events`)[0].n;
  await s`select cb.question_show(${'Q' + q}, 'B1@pc')`;
  assert.equal((await web`select count(*)::int as n from cb.events`)[0].n, before);
});

test('#6795: cb mem show Q<n> from the CLI', async () => {
  const { web, s } = await seed();
  const q = await ask(s, 'Merge now and owe the docs?', OPTIONS);
  await web`select cb.answer(${String(q)}, 'Wait', 'ahmed')`;
  const r = cb(['mem', 'show', `Q${q}`, '--as', 'B1@pc']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^Q${q} \\[answered\\] demo`));
  assert.match(r.out, /Merge now and owe the docs\?/);
  assert.match(r.out, /answer: Wait/);
  assert.match(r.out, /picked: Wait/);
  assert.match(r.out, /answered by ahmed/);
  assert.equal(cb(['mem', 'show', 'Q99999999', '--as', 'B1@pc']).code, 1);
  assert.equal(cb(['mem', 'show', `Q${q}`, '--as', 'B2@pc']).code, 1);
});
