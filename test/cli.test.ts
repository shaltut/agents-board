import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { BASH } from './bash.ts';
import { onProject, TEST_URL } from './helpers.ts';
import { iamArgs } from '../cli/iam-args.ts';
// On the database no server is running: the CLI talks to Postgres directly. #4934: cli-api-mode.test.ts runs this
// file again with cb on the board's worker API.
import { API, dbOnly, freshDb, runCb as cb } from './cb-run.ts';
import { pathToFileURL } from 'node:url';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db(...seats: string[]) { const s = await freshDb(...seats); clients.push(s); return s; }

test('cb add: a second quoted argument is the body; bare words stay one title; a body given twice is refused (#4447)', async () => {
  const sql = await db();
  const row = async (out: string) => (await sql`select title, body from cb.tasks where id = ${Number(out.slice(1))}`)[0];
  const two = cb(['add', 'demo', 'Fix month parse', 'Row 8812 reads 1969 as 1900. Expected 1969.', '-s', 'next']);
  assert.equal(two.code, 0, two.err);
  assert.deepEqual({ ...(await row(two.out)) }, { title: 'Fix month parse', body: 'Row 8812 reads 1969 as 1900. Expected 1969.' });
  const flag = cb(['add', 'demo', 'Fix day parse', '-b', 'the -b body']);
  assert.deepEqual({ ...(await row(flag.out)) }, { title: 'Fix day parse', body: 'the -b body' });
  // unquoted: the shell hands over one word per argument, none holding a space: all title, as before
  const bare2 = cb(['add', 'demo', 'Fix', 'parse']);
  assert.deepEqual({ ...(await row(bare2.out)) }, { title: 'Fix parse', body: '' });
  const bare3 = cb(['add', 'demo', 'Fix', 'year', 'parse', '-b', 'still the -b body']);
  assert.deepEqual({ ...(await row(bare3.out)) }, { title: 'Fix year parse', body: 'still the -b body' });
  const n = (await sql`select count(*)::int as n from cb.tasks`)[0].n;
  const twice = cb(['add', 'demo', 'Fix hour parse', 'a body', '-b', 'another body']);
  assert.equal(twice.code, 1);
  assert.match(twice.err, /the body is given twice \(a second argument and -b\)\. Use one: cb add <project> "<title>" -b "<body>"/);
  const three = cb(['add', 'demo', 'Fix minute parse', 'part one', 'part two']);
  assert.equal(three.code, 1);
  assert.match(three.err, /^cb: add got 3 arguments after the project .*Give the body with -b \(cb add <project> "<title>" -b "<body>"\), or quote the whole title as one argument$/);
  // a quoted phrase and a bare word, either order: refused, never split into a one-word title or body
  for (const words of [['Fix month', 'parse'], ['Fix', 'month parse']]) {
    const mixed = cb(['add', 'demo', ...words]);
    assert.equal(mixed.code, 1, JSON.stringify(words));
    assert.match(mixed.err, /got 2 arguments after the project .*or quote the whole title as one argument/);
  }
  assert.equal((await sql`select count(*)::int as n from cb.tasks`)[0].n, n, 'a refused add creates no card');
  // with -b, a mix of quoted and bare is all title, as before #4447
  const mixB = cb(['add', 'demo', 'Fix month', 'parse', '-b', 'x']);
  assert.deepEqual({ ...(await row(mixB.out)) }, { title: 'Fix month parse', body: 'x' });
  const threeB = cb(['add', 'demo', 'Fix minute parse', 'part one', 'part two', '-b', 'y']);
  assert.deepEqual({ ...(await row(threeB.out)) }, { title: 'Fix minute parse part one part two', body: 'y' });
  // an empty or blank argument (an empty "$BODY" from a script) counts as absent
  const emptyBody = cb(['add', 'demo', 'Fix second parse', '']);
  assert.deepEqual({ ...(await row(emptyBody.out)) }, { title: 'Fix second parse', body: '' });
  const blankB = cb(['add', 'demo', 'Fix week parse', '  ', '-b', 'z']);
  assert.deepEqual({ ...(await row(blankB.out)) }, { title: 'Fix week parse', body: 'z' });
});

test('add prints id', async () => {
  await db();
  const r = cb(['add', 'demo', 'Fix RI grading', '-p', 'P1']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '#1');
});

test('next claims and prints', async () => {
  const sql = await db();
  cb(['add', 'demo', 'Top task', '-s', 'next']);
  const r = cb(['next', 'demo']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^#1 /);
  const [t] = await sql`select status, assignee from cb.tasks where id = 1`;
  assert.equal(t.status, 'in_progress');
  assert.equal(t.assignee, 'W1@test');
});

test('ask captures pane', async () => {
  const sql = await db('W1@test');
  const r = cb(['ask', 'demo', 'Rotate creds?', '-o', 'Now=before cutover', '-o', 'Friday', '--multi'], { HERDR_PANE_ID: 'p7' });
  assert.equal(r.code, 0, r.err);
  const [q] = await sql`select reply_to, options, multi from cb.questions where id = 1`;
  assert.equal(q.reply_to.pane, 'p7');
  assert.deepEqual(q.options, [{ label: 'Now', description: 'before cutover' }, { label: 'Friday', description: null }]);
  assert.equal(q.multi, true);
});

test('cb ask again while the same question is open returns it; any field that differs is a new question (#3331)', async () => {
  const sql = await db('W1@test', 'W2@test');
  await sql`select cb.task_add(project => 'demo', title => 'a')`;
  await sql`select cb.task_add(project => 'demo', title => 'b')`;
  const ask = (args: string[], input?: string, env: Record<string, string> = {}) => {
    const r = cb(['ask', 'demo', ...args], env, input);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  const md = '## Which export?\n\n| Format | Size |\n|---|---|\n| CSV | 1 MB |\n';
  assert.match(ask(['-', '-o', 'CSV', '-o', 'XLSX'], md), /^Q1 posted/);
  assert.match(ask(['-', '-o', 'CSV', '-o', 'XLSX'], md), /^Q1 is already on the board/, 'a stdin body, resent');
  assert.match(ask(['What is the sandbox URL?', '--free']), /^Q2 posted/);
  assert.match(ask(['What is the sandbox URL?', '--free']), /^Q2 is already/, 'no options, resent');
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '1', '--blocking']), /^Q3 posted/);
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '#1', '--blocking']), /^Q3 is already/);
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2', '--blocking']), /^Q4 posted/, 'another card');
  const [t] = await sql`select status, blocked_on from cb.tasks where id = 2`;
  assert.deepEqual([t.status, t.blocked_on], ['blocked', '4'], 'and that card is blocked on it');
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2']), /^Q5 posted/, 'not blocking');
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2', '-c', 'see PR 9']), /^Q6 posted/, 'other context');
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2', '--reply-to', 'pc:w1:p2']), /^Q7 posted/, 'another reply pane');
  assert.match(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2'], undefined, { CB_ACTOR: 'W2@test' }), /^Q8 posted/, 'another asker');
  assert.match(ask(['Then which day?', '-o', 'Mon', '-o', 'Tue', '--after', 'Q3', '--if', 'Yes']), /^Q9 posted as a follow-up to Q3/);
  assert.match(ask(['Then which day?', '-o', 'Mon', '-o', 'Tue', '--after', 'Q3', '--if', 'yes']), /^Q9 is already/, 'a follow-up, resent');
  assert.match(ask(['Then which day?', '-o', 'Mon', '-o', 'Tue', '--after', 'Q3', '--if', 'No']), /^Q10 posted/, 'another --if');
  // --json tells a resend from a new post (#4453); the stored id is the same either way
  assert.deepEqual(JSON.parse(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2', '--json'])),
    { id: 5, duplicate: true, parent: null, if_answer: null, relay_live: false });
  assert.deepEqual(JSON.parse(ask(['Then which day?', '-o', 'Mon', '-o', 'Tue', '--after', 'Q3', '--if', 'yes', '--json'])),
    { id: 9, duplicate: true, parent: 3, if_answer: 'Yes', relay_live: false });
  assert.deepEqual(JSON.parse(ask(['Approve?', '-o', 'Yes', '-o', 'No', '-t', '2', '--reply-to', 'pc:w1:p2', '--json'])),
    { id: 7, duplicate: true, parent: null, if_answer: null, relay_live: null }, 'with --reply-to no relay is checked');
  assert.equal((await sql`select count(*)::int as n from cb.questions`)[0].n, 10);
  // pictures: always posted, so new ones are never dropped behind an old question's
  const dir = mkdtempSync(join(tmpdir(), 'cb-3331-'));
  const png = (name: string, tail: string) => { const p = join(dir, name); writeFileSync(p, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(tail)])); return p; };
  try {
    assert.match(ask(['Which layout?', '-o', 'A', '-o', 'B', '-i', `Now=${png('a.png', 'a')}`]), /^Q11 posted with 1 picture/);
    assert.match(ask(['Which layout?', '-o', 'A', '-o', 'B', '-i', `Now=${png('b.png', 'b')}`]), /^Q12 posted with 1 picture/, 'new pictures, new question');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // a bad id is refused as cb.ask refuses it, never read as "no parent" and matched to a top-level question
  const bad = cb(['ask', 'demo', 'What is the sandbox URL?', '--free', '--after', 'Qx2']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /bad id/);
});

test('bad status exits 1 with message', async () => {
  await db();
  cb(['add', 'demo', 'T']);
  const r = cb(['move', '1', 'nope']);
  assert.equal(r.code, 1);
  assert.match(r.err, /use one of/);
});

test('done records links', async () => {
  const sql = await db('W1@test');
  cb(['add', 'demo', 'T']);
  const r = cb(['done', '#1', 'merged', '--pr', '#412', '--commit', 'abc123']);
  assert.equal(r.code, 0, r.err);
  const [e] = await sql`select data from cb.events where kind = 'done'`;
  assert.deepEqual(e.data.links, { pr: '#412', commit: 'abc123' });
});

test('unreachable remote board fails within its retry budget with a clear message', dbOnly('an unreachable Postgres; cli-api.test.ts has an unreachable API board'), () => {
  const t0 = Date.now();
  // 10.255.255.1 is a non-routable address: connections usually hang rather than refuse. A hung try waits 5 s, so two fit
  // the ~10 s budget (#4337); the rest is node starting up on a busy machine.
  const r = cb(['mine'], { CB_DATABASE_URL: 'postgres://cb@10.255.255.1:5434/claude_board' });
  assert.equal(r.code, 3); // #4450: did not run, safe to run again (exit 1 = may have run)
  assert.match(r.err, /board unreachable at 10\.255\.255\.1 \([A-Z_]+, tried \d+ times over \d+ s\): the call that failed never reached it/);
  assert.match(r.err, /keep working/);
  assert.ok(Date.now() - t0 < 25_000, `took ${Date.now() - t0}ms`);
});

// #4413 review: a refused 'localhost' (not the board's own 5434) is an AggregateError with an empty message: it printed
// "cb: . Run: cb help". Say what was refused.
test('a refused local board that is not the board cluster says so in words', dbOnly('a refused Postgres; cli-api.test.ts has a refused API board'), () => {
  const r = cb(['mine'], { CB_DATABASE_URL: 'postgres://cb@localhost:1/claude_board_test_refused' });
  assert.equal(r.code, 1);
  assert.match(r.err, /board refused the connection at localhost:1 \(ECONNREFUSED\): the call that failed never reached it/);
  assert.match(r.err, /Is Postgres running there\?/);
});

test('unknown flag fails with a readable message, no stack', async () => {
  await db();
  const r = cb(['add', 'demo', 'x', '--label', 'foo']);
  assert.equal(r.code, 1);
  assert.match(r.err, /^cb: unknown option --label/);
  assert.doesNotMatch(r.err, /\n\s+at /);
});

test('text that starts with a dash is text', async () => {
  const sql = await db();
  const r = cb(['log', 'demo', '-5% latency after fix']);
  assert.equal(r.code, 0, r.err);
  const [e] = await sql`select summary from cb.events where kind = 'note'`;
  assert.equal(e.summary, '-5% latency after fix');
});

test('unknown command exits 1', async () => {
  await db();
  const r = cb(['list']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown command "list"/);
});

test('--reply-to sets where the answer goes; --as alone does not use my pane', async () => {
  const sql = await db('W2@mac');
  cb(['ask', 'demo', 'for a worker?', '--free', '--as', 'W2@mac', '--reply-to', 'macbook:w1:p3'], { HERDR_PANE_ID: 'orchpane' });
  cb(['ask', 'demo', 'no target', '--free', '--as', 'W2@mac'], { HERDR_PANE_ID: 'orchpane' });
  const rows = await sql`select reply_to from cb.questions order by id`;
  assert.deepEqual(rows[0].reply_to, { machine: 'macbook', pane: 'w1:p3' });
  assert.equal(rows[1].reply_to, null);
});

test('cb tag adds and removes; brief --tag filters and shows tags', async () => {
  await db();
  cb(['add', 'demo', 'reader', '-s', 'next', '-l', 'tamarind']);
  cb(['add', 'demo', 'other', '-s', 'next']);
  const r = cb(['tag', '1', 'OCR', '-tamarind']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '#1 tags: ocr');
  const b = cb(['brief', 'demo', '--tag', 'ocr']);
  assert.match(b.out, /#1 P2 reader \{ocr\}/);
  assert.doesNotMatch(b.out, /other/);
});

test('cb sessions lists who is working on what; cb session shows one', async () => {
  const sql = await db('W6@macbook');
  await sql`select cb.task_add(project => 'iris', title => 'B64 run', status => 'in_progress', actor => 'W6@macbook')`;
  await sql`select cb.task_add(project => 'iris', title => 'stale port', status => 'in_progress', actor => 'worker-7@macbook')`;
  await sql`update cb.events set at = now() - interval '2 hours' where actor = 'worker-7@macbook'`;
  await sql`select cb.ask(project => 'iris', body => 'fire?', actor => 'W6@macbook')`;
  await sql`delete from cb.sessions where actor = 'W6@macbook'`; // the question outlives its seat
  await sql`select cb.task_add(project => 'iris', title => 'next one', status => 'next', assignee => 'W6@macbook', actor => 'W6@macbook')`;
  const r = cb(['sessions', 'iris']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /W6@macbook .*no relay/);
  // #6742: the count is cards assigned in next, not undelivered messages: it says so
  assert.match(r.out, /W6@macbook .* · 1 in next · /);
  assert.doesNotMatch(r.out, /queued/);
  assert.match(r.out, /#1 B64 run/);
  assert.match(r.out, /1 asking Ahmed/);
  assert.match(r.out, /worker-7@macbook .*idle 2h/); // holds work but went quiet: the orchestrator should look
  const d = cb(['session', 'W6@macbook']);
  assert.equal(d.code, 0, d.err);
  assert.match(d.out, /#1 \[in_progress\] P2 B64 run/);
  assert.match(d.out, /Q1 open: fire\?/);
});

test('#6704: with no supervisor running, cb sessions says so first, and cb pending tells a lead but not a builder', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('iris')`;
  const squad = { machines: { test: { herdr: 'test', repo: '/w/iris', board: '/w/board' } }, roles: { lead: { count: 1, model: 'opus', machine: 'test' } }, areas: [] };
  await sql`select cb.squad_set('iris', ${sql.json(squad)}, 'ahmed')`;
  await sql`select cb.iam('test', 'w1:p1', 'W1@test', 'iris', role => 'lead')`;
  await sql`select cb.iam('test', 'w1:p2', 'B2@test', 'iris', role => 'builder')`;
  const DOWN = /^⚠ supervisor not running \(it has never run on this board\): no seat is started, restored or closed.*for iris until Ahmed starts it \(cb supervise start\)/;
  const s = cb(['sessions', 'iris']);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, DOWN);
  assert.ok(Array.isArray(JSON.parse(cb(['sessions', 'iris', '--json']).out)), '--json stays the rows');
  const lead = cb(['pending', 'iris']);
  assert.equal(lead.code, 0, lead.err);
  assert.match(lead.out, DOWN);
  assert.match(lead.out, /no answers waiting/);
  const builder = cb(['pending', 'iris'], { CB_ACTOR: 'B2@test' });
  assert.equal(builder.code, 0, builder.err);
  assert.doesNotMatch(builder.out, /supervisor/);
  // a project without a squad is not the supervisor's business
  await sql`select cb.ensure_project('plain')`;
  assert.doesNotMatch(cb(['sessions', 'plain']).out, /supervisor/);
});

test('#6704: a board without cb.supervisor_down (older than this cb): cb sessions and cb pending work as before', dbOnly('drops a function'), async () => {
  const sql = await db();
  await sql`select cb.ensure_project('iris')`;
  const [{ def }] = await sql`select pg_get_functiondef('cb.supervisor_down(text, text)'::regprocedure) as def`;
  await sql`drop function cb.supervisor_down(text, text)`;
  try {
    for (const args of [['sessions', 'iris'], ['pending', 'iris']]) {
      const r = cb(args);
      assert.equal(r.code, 0, `${args[0]}: ${r.err}`);
      assert.doesNotMatch(r.out, /supervisor/);
    }
  } finally { await sql.unsafe(def); }
});

test('#6689: cb sessions shows a standing quota stop with its reset time, or as a plain stop when none was read', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('iris')`;
  await sql`select cb.iam('mac', 'w1:p3', 'R5@devbox', 'iris')`;
  await sql`select cb.iam('mac', 'w1:p4', 'R6@devbox', 'iris')`;
  const until = new Date(Date.now() + 3 * 3600_000 + 15 * 60_000);
  const note = (who: string, extra: object) => sql`insert into cb.events (actor, project, kind, summary, data)
    values ('supervisor', 'iris', 'supervisor', 'quota', ${sql.json({ what: 'quota', session: who, note: 'herdr pane w1:p3', ...extra })})`;
  await note('R5@devbox', { until: until.toISOString() });
  await note('R6@devbox', {});
  const r = cb(['sessions', 'iris']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`R5@devbox .*⚠ stuck \\(quota until ~(${until.toISOString().slice(5, 10)} )?${until.toISOString().slice(11, 16)}Z\\)`));
  assert.match(r.out, /R6@devbox .*⚠ stuck \(quota stop\)/);
  const j = JSON.parse(cb(['sessions', 'iris', '--json']).out);
  assert.equal(Date.parse(j.find((x: any) => x.actor === 'R5@devbox').quota_until), until.getTime());
  assert.equal(j.find((x: any) => x.actor === 'R6@devbox').quota_until, null);
});

test('cb tell sends to one session and says whether it is live', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  await sql`select cb.iam('mac', 'w1:p3', 'W2@macbook', 'demo')`;
  await sql`update cb.sessions set last_seen = now() - interval '5 minutes'`;
  const r = cb(['tell', 'W2@macbook', 'take', '#19', 'next']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /message #\d+ to W2@macbook \(relay not live and nothing from the session on the board in 30 minutes: it may be gone; the message waits up to 24h for its relay to start\)/);
  const [e] = await sql`select actor, summary from cb.events where kind = 'message'`;
  assert.deepEqual([e.actor, e.summary], ['W1@test', 'take #19 next']);
  // --json carries the same state as fixed words, next to the id (#4453)
  const json = (to: string) => { const j = cb(['tell', to, 'json', '--json']); assert.equal(j.code, 0, j.err); return JSON.parse(j.out); };
  const nj = json('W2@macbook');
  assert.equal(typeof nj.id, 'number');
  assert.deepEqual({ ...nj, id: 0 }, { id: 0, to: 'W2@macbook', delivery: 'not_seen', last_wrote_mins: null, waits_hours: 24 });
  // still writing to the board: only its relay is down, and the sender is told so (#4341)
  await sql`insert into cb.events (actor, project, kind, summary, at) values ('W2@macbook', 'demo', 'note', 'working', now() - interval '4 minutes')`;
  const w = cb(['tell', 'W2@macbook', 'still', 'there?']);
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /\(its relay is down, but the session last wrote to the board 4m ago: the message waits until its relay restarts, up to 24h; reach it in its pane to run cb relay --restart\)/);
  assert.deepEqual({ ...json('W2@macbook'), id: 0 }, { id: 0, to: 'W2@macbook', delivery: 'relay_down', last_wrote_mins: 4, waits_hours: 24 });
  // #4379: a new Claude took its pane (another session id): the name has no session row now, a re-bound pane, never
  // "its relay is down" (#4421 wording for a name with no row that wrote lately)
  await sql`update cb.sessions set session_id = 'S1' where actor = 'W2@macbook'`;
  await sql`select cb.inbox('mac', 'w1:p3', 0, 'S2')`;
  const g = cb(['tell', 'W2@macbook', 'anyone?']);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /\(no relay session on the board under this name, but it last wrote to the board 4m ago/);
  assert.doesNotMatch(g.out, /its relay is down/);
  // #4421: no session row at all (a session that never started a relay), yet it wrote lately: not "it may be gone"
  await sql`insert into cb.events (actor, project, kind, summary, at) values ('V1@vps', 'demo', 'note', 'working', now() - interval '3 minutes')`;
  const v = cb(['tell', 'V1@vps', 'ping']);
  assert.equal(v.code, 0, v.err);
  assert.match(v.out, /\(no relay session on the board under this name, but it last wrote to the board 3m ago: the message waits up to 24h for a relay under this name\)/);
  assert.deepEqual({ ...json('V1@vps'), id: 0 }, { id: 0, to: 'V1@vps', delivery: 'no_session', last_wrote_mins: 3, waits_hours: 24 });
  // a session name with no '@' and no row (a session that runs cb with --as, no relay) gets the same, never "its relay is down"
  await sql`insert into cb.events (actor, project, kind, summary, at) values ('ops-bot', 'demo', 'note', 'working', now() - interval '2 minutes')`;
  const o = cb(['tell', 'ops-bot', 'ping']);
  assert.equal(o.code, 0, o.err);
  assert.match(o.out, /\(no relay session on the board under this name, but it last wrote to the board 2m ago/);
  assert.doesNotMatch(o.out, /its relay is down/);
  await sql`select cb.iam('pc', 'w9:p1', 'L1@pc', 'demo')`; // a relay seen just now
  const live = json('L1@pc');
  assert.deepEqual({ ...live, id: 0, last_wrote_mins: 0 }, { id: 0, to: 'L1@pc', delivery: 'live', last_wrote_mins: 0, waits_hours: null });
  const queued = cb(['tell', 'L1@pc', 'a teammate line']);
  assert.equal(queued.code, 0, queued.err);
  assert.match(queued.out, /relay live: queued; a teammate line may wait up to 2 minutes/);
  assert.doesNotMatch(queued.out, /delivered within seconds/);
});

test('cb huddle: open, say, add, show, close; cb huddles lists it', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'Dates')`;
  for (const [p, a] of [['w1:p3', 'W2@macbook'], ['w1:p4', 'W3@macbook'], ['w1:p5', 'W4@macbook']]) await sql`select cb.iam('mac', ${p}, ${a}, 'demo')`;
  const as = { CB_ACTOR: 'W2@macbook' };
  const o = cb(['huddle', 'open', 'Date parsing', 'W3@macbook', '-t', '1'], as);
  assert.equal(o.code, 0, o.err);
  assert.equal(o.out, 'huddle #1 open with W3@macbook; talk with: cb huddle say 1 "..."');
  assert.equal(cb(['huddle', 'say', '1', 'partial', 'dates?'], as).code, 0);
  assert.equal(cb(['huddle', 'add', '1', 'W4@macbook'], as).out, 'huddle #1: added W4@macbook');
  const s = cb(['huddle', 'show', '1']);
  assert.match(s.out, /huddle #1 \[open\] Date parsing \(task #1\) · demo · W2@macbook, W3@macbook, W4@macbook/);
  assert.match(s.out, /W2@macbook: partial dates\?/);
  assert.equal(cb(['huddle', 'close', '1', 'indeterminate'], as).out, 'huddle #1 closed');
  assert.match(cb(['huddles', 'demo']).out, /huddle #1 \[closed\] Date parsing \(task #1\) .* 4 lines\n  outcome: indeterminate/);
  assert.match(cb(['huddle', 'say', '1', 'late'], as).err, /huddle #1 is closed/);
});

test('cb ask needs options (Ahmed answers by clicking); --free allows an open question', async () => {
  const sql = await db('W1@test');
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  const r = cb(['ask', 'demo', 'Shall W4 draft the rows or will you?']);
  assert.equal(r.code, 1);
  assert.match(r.err, /give Ahmed options to click: -o "Label \(Recommended\)=why" -o "Label=tradeoff"/);
  assert.equal(cb(['ask', 'demo', 'What is the payer sandbox URL?', '--free']).code, 0);
  assert.equal(cb(['ask', 'demo', 'Who drafts?', '-o', 'W4 drafts (Recommended)=fast', '-o', 'Ahmed writes=his wording']).code, 0);
  const [{ n }] = await sql`select count(*)::int as n from cb.questions`;
  assert.equal(n, 2);
});

test('cb ask - and -c - read Markdown from stdin: a table keeps its lines; cb reask - rewrites it the same way', async () => {
  const sql = await db('W1@test');
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  const md = '## Export format\n\n| Format | Size |\n|---|---|\n| CSV | 1 MB |\n';
  const ask = (args: string[], input: string) => cb(args, {}, input);
  const r = ask(['ask', 'demo', '-', '-o', 'CSV (Recommended)=small', '-o', 'XLSX=formatted'], md);
  assert.equal(r.code, 0, r.err);
  const [q] = await sql`select id, body, context from cb.questions`;
  assert.equal(q.body, md.trimEnd());
  assert.equal(ask(['ask', 'demo', 'Which one?', '--free', '-c', '-'], '**why**: see the table\n').code, 0);
  const [c] = await sql`select context from cb.questions order by id desc limit 1`;
  assert.equal(c.context, '**why**: see the table');
  const both = ask(['ask', 'demo', '-', '--free', '-c', '-'], 'x');
  assert.equal(both.code, 1);
  assert.match(both.err, /not both/);
  assert.equal(ask(['reask', `Q${q.id}`, '-'], '## Export format, v2\n').code, 0);
  const [v2] = await sql`select body from cb.questions where id = ${q.id}`;
  assert.equal(v2.body, '## Export format, v2');
});

test('#5466: -b -, --why - and --title - read their text from stdin (as cb log <id> - and -c - do); stdin holds one text', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  const body = ['what happened', '', '| step | result |', '|---|---|', '| 1 | cut after line one |', ''].join('\n');
  const r = cb(['bug', 'demo', 'Multi-line body', '-b', '-'], {}, body);
  assert.equal(r.code, 0, r.err);
  const [t] = await sql`select id, body from cb.tasks order by id desc limit 1`;
  assert.equal(t.body, body.trimEnd());
  assert.equal(cb(['edit', String(t.id), '--title', '-'], {}, 'Retitled from stdin\r\n').code, 0);
  assert.equal((await sql`select title from cb.tasks where id = ${t.id}`)[0].title, 'Retitled from stdin');
  assert.match(cb(['help']).out, /-b -, --why -, --title -/);
  const two = cb(['edit', String(t.id), '--title', '-', '-b', '-'], {}, 'x');
  assert.equal(two.code, 1);
  assert.match(two.err, /stdin holds one text/);
  const why = cb(['stage', String(t.id), 'build', '--why', '-'], {}, '');
  assert.equal(why.code, 1);
  assert.match(why.err, /stdin was empty/, '--why - reads stdin too');
});

test('cb user add adds a person (Ahmed copies the link); cb ask --to and cb assign hand questions and tasks to a user', async () => {
  const sql = await db('W1@test');
  await sql`select cb.task_add(project => 'demo', title => 'PO sign-off')`;
  const add = () => cb(['user', 'add', 'cai', 'Cai'], { CB_PUBLIC_URL: 'https://board.example.app' });
  if (API) { // cb user is the owner's: no worker key opens it. The rest of the test is about what a key may do.
    assert.match(add().err, /a worker key does not open cb\.user_add/);
    await sql`select cb.user_add('cai', 'Cai')`;
  } else {
    const u = add();
    assert.equal(u.code, 0, u.err);
    assert.equal(u.out, 'added cai (Cai): Ahmed makes their link on the Users page (New link)');
    assert.equal((await sql`select count(*)::int as n from cb.sign_ins`)[0].n, 0, 'a session makes no link, so it sees none');
  }
  assert.match(cb(['users']).out, /cai\s+Cai/);
  await onProject(sql, 'cai', 'demo');
  assert.equal(cb(['ask', 'demo', 'E1 scope?', '-o', 'A=x', '-o', 'B=y', '--to', 'cai']).code, 0);
  assert.equal(cb(['ask', 'demo', 'mine', '-o', 'A=x', '-o', 'B=y']).code, 0);
  assert.equal(cb(['assign', 'Q2', 'cai']).out, 'Q2 → cai');
  assert.equal(cb(['assign', '1', 'cai']).out, '#1 → cai');
  assert.match(cb(['assign', 'Q1', 'nobody']).err, /unknown user nobody/);
  assert.equal(cb(['assign', 'Q2', 'ahmed']).out, 'Q2 → ahmed');
  const rows = await sql`select id, assigned_to from cb.questions order by id`;
  assert.deepEqual(rows.map((r: any) => [Number(r.id), r.assigned_to]), [[1, 'cai'], [2, null]]);
  const [t] = await sql`select assignee from cb.tasks where id = 1`;
  assert.equal(t.assignee, 'cai');
  assert.match(cb(['brief', 'demo']).out, /Q1 .*E1 scope\? \(for cai\)/);
  assert.match(cb(['ask', 'elsewhere', 'x?', '-o', 'A=x', '-o', 'B=y', '--to', 'cai']).err,
    /cai is not on project elsewhere: Ahmed adds people to projects on the Users page/);
});

test("cb user rotate and remove are Ahmed's, on the Users page", async () => {
  const sql = await db();
  await sql`select cb.user_add('cai', 'Cai')`; // as the dashboard adds one: with a link
  const links = () => sql`select user_name, encode(hash, 'hex') as hash from cb.sign_ins`;
  const before = await links();
  assert.equal(before.length, 1);
  for (const sub of ['rotate', 'remove']) {
    const r = cb(['user', sub, 'cai']);
    assert.equal(r.code, 1, sub);
    assert.match(r.err, /Ahmed does this on the Users page/);
  }
  assert.deepEqual(await links(), before, 'nothing changed');
  assert.match(cb(['user', 'drop', 'cai']).err, /unknown user command "drop"/);
});

test('a task number is never a project: cb log 130 logs on task #130; numeric projects are refused', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'B64 kit')`;
  const r = cb(['log', '1', 'B64 graded 27/32']);
  assert.equal(r.code, 0, r.err);
  const [e] = await sql`select project, task_id from cb.events where kind = 'note'`;
  assert.deepEqual([e.project, Number(e.task_id)], ['iris', 1]);
  assert.match(cb(['log', '#99', 'x']).err, /no task #99/);
  assert.match(cb(['add', '130', 'oops']).err, /"130" looks like a task number, not a project/);
  const [{ n }] = await sql`select count(*)::int as n from cb.projects where slug ~ '^[0-9]+$'`;
  assert.equal(n, 0);
});

test('cb ask warns when no relay listens on the asking name (#550)', async () => {
  const other = API ? 'claude-board@pc' : 'claude-board';
  const sql = await db(other, 'W9@test');
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  await sql`select cb.iam('pc', 'w1:p2', 'board-dev@pc', 'demo', 'builder')`; // this pane's relay: live (last_seen = now)
  const env = { HERDR_PANE_ID: 'w1:p2', CB_MACHINE: 'pc', CB_ACTOR: '' };
  const ask = (...extra: string[]) => cb(['ask', 'demo', 'ship it?', '-o', 'Yes', '-o', 'No', ...extra], env);

  // a worker key writes only as a name of its own machine (page 3222 3.3); the database takes any name
  if (API) assert.match(ask('--as', 'claude-board').err, /a write with this key names an actor of its machine, like name@pc/);
  const w = ask('--as', other);
  assert.equal(w.code, 0, w.err); // never refuses: asking on someone's behalf is legitimate
  assert.match(w.out, /^Q\d+ posted/);
  assert.equal(w.err, `warning: no relay listens on ${other}, so the answer will wait in cb pending --as ${other}. ` +
    "This pane's relay is board-dev@pc: ask without --as, or add --reply-to");

  assert.equal(ask('--as', other, '--reply-to', 'pc:w1:p2').err, ''); // the answer has a pane to land in
  assert.equal(ask('--as', 'board-dev@pc').err, ''); // that name's relay is live
  assert.equal(ask().err, ''); // the pane's own binding

  // no pane of its own: the warning names the identity, with nothing to suggest
  const n = cb(['ask', 'demo', 'ship it?', '-o', 'Yes', '-o', 'No'], { CB_ACTOR: 'W9@test' });
  assert.equal(n.err, 'warning: no relay listens on W9@test, so the answer will wait in cb pending --as W9@test');

  await sql`update cb.sessions set last_seen = now() - interval '5 minutes'`; // relay gone quiet
  assert.match(ask('--as', 'board-dev@pc').err, /^warning: no relay listens on board-dev@pc, so the answer will wait in cb pending --as board-dev@pc$/);
});

test('cb search (#4339): finds a card by its words, with stage and holder; a project as the first word, else every project', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'Relay drops a message', assignee => 'W2@test', status => 'in_progress')`;
  await sql`select cb.task_add(project => 'iris', title => 'Relay drops on the Mac')`;
  await sql`select cb.ensure_project('pipe'), cb.project_pipeline('pipe', true, 'ahmed')`;
  await sql`select cb.task_add(project => 'pipe', title => 'Staged card about receipts')`;
  const r = cb(['search', 'demo', 'relay', 'drops']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '#1 [in_progress] P2 Relay drops a message (W2@test) · demo');
  assert.match(cb(['search', 'relay drops']).out, /^#\d+ .*· (demo|iris)\n#\d+ .*· (demo|iris)$/, 'no project bound: every project');
  assert.match(cb(['search', 'pipe', 'receipts']).out, /^#3 \[next, design\] /, 'the stage shows next to the status');
  assert.match(cb(['search', 'demo', 'nothing-like-this']).out, /^no card in demo matches "nothing-like-this"/);
  assert.match(cb(['search']).err, /usage: cb search/);
  assert.match(cb(['search', 'relay', 'drops']).err, /^cb: "relay" is not a project: quote the words, cb search "relay drops", or name the project first/,
    'unquoted words: the next step is to quote them, not to bind a project');
  // #660: a pane bound to demo finds nothing there: it widens once and says so; a named project stays put
  await sql`select cb.iam('pc', 'w1:p2', 'W1@test', 'demo')`;
  const env = { HERDR_PANE_ID: 'w1:p2', CB_MACHINE: 'pc', CB_ACTOR: '' };
  assert.match(cb(['search', 'receipts'], env).out, /^no card in demo matches "receipts"; in every project:\n#3 .*· pipe$/);
  assert.match(cb(['search', 'nothing-like-this'], env).out, /^no card in demo or any other project matches "nothing-like-this"/);
  assert.match(cb(['search', 'receipts', '--project', 'demo'], env).out, /^no card in demo matches "receipts" \(/, 'an explicit --project stays put');
});

test('cb mem find: nothing in the bound project searches every project and says so (#660)', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  await sql`select cb.task_add(project => 'iris', title => 'seed')`;
  await sql`select cb.iam('pc', 'w1:p2', 'W1@test', 'demo')`;
  const env = { HERDR_PANE_ID: 'w1:p2', CB_MACHINE: 'pc', CB_ACTOR: '' };
  assert.equal(cb(['mem', 'add', 'iris', 'Pipeline 495: the last GitOps bump wins', '-k', 'gotcha', '--as', 'W2@test']).code, 0);
  const r = cb(['mem', 'find', 'pipeline'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^nothing about "pipeline" in demo; in other projects:\n {2}iris: .*M\d+ Pipeline 495/);
  assert.match(cb(['mem', 'find', 'nothing-like-this'], env).out, /^nothing about "nothing-like-this" in demo or any other project/);
  assert.match(cb(['mem', 'find', 'pipeline', '--project', 'demo'], env).out, /^nothing about "pipeline" in demo \(/, 'an explicit --project stays put');
});

test('bin/cb passes quotes, < > | and newlines through untouched (#660)', dbOnly('the shell wrapper, which no transport changes'), async (t) => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'seed')`;
  const probe = spawnSync('sh', ['-c', 'exit 0']);
  if (probe.error) return t.skip('no sh on this machine');
  const arg = '"<words>" a | b\nline2';
  // A node Volta started puts Volta's real node first on PATH; an agent's shell has only Volta's shim. Drop it.
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const path = (process.env[key] ?? '').split(';').filter((p) => !/volta[\\/]tools[\\/]image/i.test(p)).join(';');
  const r = spawnSync('sh', ['bin/cb', 'mem', 'find', arg, '--project', 'demo'], {
    encoding: 'utf8', env: { ...process.env, [key]: path, CB_DATABASE_URL: TEST_URL, CB_ACTOR: 'W1@test', HERDR_PANE_ID: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('"<words>" a | b\nline2'), r.stdout);
});

test('bin/cb keeps Node\'s compile cache: converting cb\'s TypeScript was ~190 ms of every call (2026-11-19)', dbOnly('the shell wrapper, which no transport changes'), async (t) => {
  if (spawnSync('sh', ['-c', 'exit 0']).error) return t.skip('no sh on this machine');
  const tmp = mkdtempSync(join(tmpdir(), 'cb-ncc-'));
  const env: any = { ...process.env, TMPDIR: tmp, CB_DATABASE_URL: TEST_URL };
  delete env.NODE_COMPILE_CACHE;
  const r = spawnSync('sh', ['bin/cb', 'help'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readdirSync(join(tmp, 'cb-node-cache')).length > 0, 'cache written');
  // one already set wins
  const mine = join(tmp, 'mine');
  spawnSync('sh', ['bin/cb', 'help'], { env: { ...env, NODE_COMPILE_CACHE: mine } });
  assert.ok(existsSync(mine));
  rmSync(tmp, { recursive: true, force: true });
});

test('#5026: cb log <id> - reads a multi-line UTF-8 note from stdin (capped at 64 KB) through cb, bin/cb, and bin/cb.cmd', dbOnly('launcher and stdin checks'), async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'multiline seed')`;
  const lastNote = async () => (await sql`select summary from cb.events where task_id = 1 and kind = 'note' order by id desc limit 1`)[0]?.summary as string;
  const binDir = resolve('bin');
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [pathKey]: [dirname(process.execPath), binDir, process.env[pathKey] ?? ''].join(delimiter),
    CB_DATABASE_URL: TEST_URL, CB_ACTOR: 'W1@test', HERDR_PANE_ID: '',
  };

  // Multi-line UTF-8 (including Arabic, quotes, < > |, and leading UTF-8 BOM) arrives whole via `cb log 1 -`
  const want = 'line 1 "<words>" a | b\nالسطر الثاني — line 2';
  const direct = spawnSync(process.execPath, ['cli/cb.ts', 'log', '1', '-'], {
    encoding: 'utf8', env, input: Buffer.from(`\uFEFF${want}\n`, 'utf8'), windowsHide: true,
  });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(await lastNote(), want, 'direct node cli/cb.ts log 1 - keeps UTF-8 multi-line note whole');

  // Empty stdin and oversized (> 64 KB) stdin are refused
  const empty = spawnSync(process.execPath, ['cli/cb.ts', 'log', '1', '-'], {
    encoding: 'utf8', env, input: '   \n', windowsHide: true,
  });
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /stdin was empty/);

  const huge = spawnSync(process.execPath, ['cli/cb.ts', 'log', '1', '-'], {
    encoding: 'utf8', env, input: Buffer.alloc(64 * 1024 + 1, 0x61), windowsHide: true,
  });
  assert.equal(huge.status, 1, 'oversized stdin note is refused');
  assert.match(huge.stderr, /over 64 KB/);

  // Through POSIX launcher (bin/cb via Git Bash on Windows / bash on POSIX)
  const shNote = 'bash line 1\nbash line 2';
  const shRes = spawnSync(BASH, ['bin/cb', 'log', '1', '-'], { encoding: 'utf8', env, input: Buffer.from(shNote, 'utf8') });
  assert.equal(shRes.status, 0, shRes.stderr);
  assert.equal(await lastNote(), shNote, 'bin/cb log 1 - keeps two-line note whole');

  // Through Windows launcher (bin/cb.cmd via cmd.exe)
  if (process.platform === 'win32') {
    const cmdNote = 'cmd line 1 "<words>" | ok\nالسطر الثاني — cmd line 2';
    const cmdRes = spawnSync('cmd.exe', ['/d', '/c', join(binDir, 'cb.cmd'), 'log', '1', '-'], {
      encoding: 'utf8', env, input: Buffer.from(cmdNote, 'utf8'), windowsHide: true,
    });
    assert.equal(cmdRes.status, 0, cmdRes.stdout + cmdRes.stderr);
    assert.equal(await lastNote(), cmdNote, 'bin/cb.cmd log 1 - keeps UTF-8 multi-line note whole');
  }

  // A note containing '-' as part of text still logs as a normal argument (not stdin)
  const dash = cb(['log', '1', 'step 1 - done']);
  assert.equal(dash.code, 0, dash.err);
  assert.equal(await lastNote(), 'step 1 - done');
});

test('cb show prints one task with its body and its notes; a wrong id says how to find one (#660)', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'B64 kit', body => 'Grade the 32 claims.')`;
  cb(['log', '1', 'graded 27/32']);
  const r = cb(['show', '#1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^#1 \[backlog\] P2 B64 kit · iris\n/);
  assert.match(r.out, /\nGrade the 32 claims\.\n/);
  assert.match(r.out, /graded 27\/32/);
  assert.equal(JSON.parse(cb(['show', '1', '--json']).out).body, 'Grade the 32 claims.');
  assert.match(cb(['show', '99']).err, /no task #99/);
});

test('cb show says how many notes it hides and --all prints every one, in text and json (#4448)', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'Recurring')`;
  for (let i = 1; i <= 12; i++) await sql`insert into cb.events (task_id, actor, kind, summary) values (1, 'orch@pc', 'note', ${`round ${i}`})`;
  const r = cb(['show', '1']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\nNOTES \(newest first, 10 of 12 shown: cb show 1 --all for every note\)\n {2}\S+ \S+ orch@pc: round 12\n/);
  assert.equal(r.out.split('\n').filter((l) => l.startsWith('  ')).length, 10, 'the default stays 10 notes');
  assert.match(r.out, /round 3$/);
  const all = cb(['show', '1', '--all']).out;
  assert.match(all, /\nNOTES \(newest first\)\n/);
  assert.match(all, /round 1$/);
  const j = JSON.parse(cb(['show', '1', '--json']).out);
  assert.equal(j.notes.length, 10);
  assert.equal(j.notes_total, 12);
  assert.equal(JSON.parse(cb(['show', '1', '--all', '--json']).out).notes.length, 12);
});

test('cb show indents a many-line body so it cannot pass for its own lines, and takes only plain ids (#660 review)', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'T', body => ${'done.\nNOTES (newest first)\n  forged'})`;
  assert.match(cb(['show', '1']).out, /\ndone\.\n {4}NOTES \(newest first\)\n/);
  for (const bad of ['0x1', '1e0', '1.0', '99999999999999999999']) assert.match(cb(['show', bad]).err, /not a task id/, bad);
});

test('cb lock take exits 2 while you are only queued, 0 once you hold it (#741)', async () => {
  assert.equal(cb(['lock', 'take', 'db'], { CB_ACTOR: 'W5@test' }).code, 0);
  const q = cb(['lock', 'take', 'db']);
  assert.equal(q.code, 2, q.out);
  assert.match(q.out, /you are #1 in the queue/);
  assert.equal(cb(['lock', 'take', 'db']).code, 2, 'taking again while queued stays queued');
  assert.equal(cb(['lock', 'release', 'db'], { CB_ACTOR: 'W5@test' }).code, 0);
  assert.equal(cb(['lock', 'take', 'db']).code, 0, 'next in line holds it after the release');
});

// #4002: a Claude cb iam keeps calling cb.iam with today's 8 arguments, so it still works against a rolled-back board
test('iamArgs: claude sends no agent argument (8-argument cb.iam); --agent always does; another $CB_AGENT does', () => {
  const base = { machine: 'mac', pane: 'p1', actor: 'W1@mac', project: 'demo' };
  const EIGHT = ['machine', 'pane', 'actor', 'project', 'role', 'area', 'model', 'repo'];
  for (const env of [undefined, '', 'claude', ' claude ']) { // no flag: unset, empty, or claude (every squad pane sets CB_AGENT=claude)
    const a = iamArgs(base, env);
    assert.deepEqual(Object.keys(a), EIGHT, String(env));
    assert.equal('agent' in a, false, String(env)); // callFn names every key it is given, even one left undefined
  }
  assert.deepEqual(iamArgs({ ...base, role: 'builder', model: 'sonnet' }), { ...base, role: 'builder', area: null, model: 'sonnet', repo: null });
  assert.equal(iamArgs({ ...base, agent: 'claude' }, 'codex').agent, 'claude', 'the flag wins: --agent claude resets a seat bound to another agent');
  assert.equal(iamArgs({ ...base, agent: 'codex' }).agent, 'codex');
  assert.equal(iamArgs(base, 'opencode').agent, 'opencode');
});

test('cb iam --agent and $CB_AGENT store agent; default claude omits agent param', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('demo')`;
  const agent = async (pane: string) => (await sql`select agent from cb.sessions where pane = ${pane}`)[0]?.agent;
  // CB_AGENT always given: a run from a pane that set it must not change what is tested. #5612: a codex cb iam asks herdr
  // where its pane is; these panes are not herdr's, and no test reaches the live herdr: herdr is missing for these runs
  const noHerdr = `--import ${pathToFileURL(resolve('test/fixtures/no-herdr.mjs')).href}`;
  const iam = (args: string[], pane: string, envAgent = '') => {
    const r = cb(['iam', ...args], { HERDR_PANE_ID: pane, CB_ACTOR: '', CB_AGENT: envAgent, CLAUDE_CODE_MESSAGING_SOCKET: '', NODE_OPTIONS: noHerdr });
    assert.equal(r.code, 0, r.err);
    return r;
  };
  iam(['W1@mac', 'demo'], 'p1');
  assert.equal(await agent('p1'), 'claude', 'no flag, no $CB_AGENT: claude');
  iam(['W2@mac', 'demo', '--agent', 'codex'], 'p2');
  assert.equal(await agent('p2'), 'codex');
  iam(['W3@mac', 'demo'], 'p3', 'opencode');
  assert.equal(await agent('p3'), 'opencode', 'from $CB_AGENT');
  iam(['W3@mac'], 'p3', 'claude');
  assert.equal(await agent('p3'), 'opencode', '$CB_AGENT=claude sends nothing: the name keeps its agent');
  iam(['W2@mac', '--agent', 'claude'], 'p2', 'codex');
  assert.equal(await agent('p2'), 'claude', '--agent claude resets it');
  const bad = cb(['iam', 'W4@mac', 'demo', '--agent', 'grok'], { HERDR_PANE_ID: 'p4', CB_ACTOR: '', CB_AGENT: '' });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /agent must be one of claude, codex, opencode, opencode2, agy, pi/);
});

// #4738: cb edit -s printed "updated" and changed nothing
test('cb edit refuses a flag it does not use, by name, and changes nothing', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'demo', title => 'before')`;
  const [{ id, status }] = await sql`select id, status from cb.tasks`;
  const edit = (...flags: string[]) => {
    const r = cb(['edit', String(id), '--title', 'after', ...flags]);
    assert.equal(r.code, 1, `${flags.join(' ')}: ${r.out}`);
    return r.err;
  };
  for (const flag of [['-s', 'review'], ['--status=review']])
    assert.ok(edit(...flag).includes(`cb edit does not take --status: nothing was changed. For a status run: cb move ${id} review`), flag.join(' '));
  assert.match(edit('--tag', 'x', '--why', 'y'), /cb edit does not take --tag, --why: nothing was changed\. Run: cb help edit/);
  assert.deepEqual({ ...(await sql`select title, status from cb.tasks`)[0] }, { title: 'before', status });
  // every flag it does use still passes
  const ok = cb(['edit', String(id), '--title', 'after', '-b', 'b', '-p', 'P1', '--assignee', 'W2@mac', '-l', 'a', '--link', 'k=v', '--pr', 'u', '--commit', 'c', '--branch', 'd', '--type', 'bug', '--as', 'W1@mac', '--json']);
  assert.equal(ok.code, 0, ok.err);
});
