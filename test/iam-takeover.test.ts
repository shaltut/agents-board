// #5858: cb iam silently re-bound a pane another live seat held (six hand-started Codex seats sharing one daemon, so one
// HERDR_PANE_ID: every cb iam renamed the first seat, and every write went out under the last name). cb.iam_check refuses
// a pane whose current name is in use (a relay or a bind seen in the last 90 s, or a board write in the last 10 minutes
// while this pane is that name's latest binding), unless it is the same name, the relay's own unnamed row, or cb iam
// --takeover. The CLI asks it before cb.iam.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// freshDb from cb-run.ts: in API mode (iam-takeover-api-mode.test.ts) it also installs the machine keys
import { freshDb, runCb as cb } from './cb-run.ts';

let sql: Awaited<ReturnType<typeof freshDb>>;
after(async () => { await sql?.end(); });
const check = (pane: string, actor: string) => sql`select cb.iam_check('testbox', ${pane}, ${actor})`;
const iam = (pane: string, actor: string) => sql`select cb.iam('testbox', ${pane}, ${actor}, 'demo', 'builder', null, null, null, 'codex')`;
const quiet = (pane: string, mins: number) => sql`update cb.sessions set last_seen = now() - make_interval(mins => ${mins}) where pane = ${pane}`;
const wrote = (actor: string, mins: number) =>
  sql`insert into cb.events (kind, actor, data, at) values ('message', ${actor}, '{}'::jsonb, now() - make_interval(mins => ${mins}))`;

test('iam_check: another name on a pane bound or relayed in the last 90 s is refused, saying what to do', async () => {
  sql = await freshDb();
  await sql`select cb.ensure_project('demo')`;
  await iam('wT:pE', 'PCB1@testbox');
  await assert.rejects(check('wT:pE', 'PCB2@testbox'), (e: any) => {
    assert.match(e.message, /pane wT:pE@testbox is in use by PCB1@testbox/);
    assert.match(e.message, /--no-daemon/, 'names the shared Codex daemon cause');
    assert.match(e.message, /cb iam PCB2@testbox --takeover/, 'names the way to take it over on purpose');
    return true;
  });
});

test('iam_check: the same name, a new pane, and the relay\'s own unnamed row pass', async () => {
  await check('wT:pE', 'PCB1@testbox');
  await check('wT:pZ', 'PCB2@testbox');
  await sql`select cb.inbox('testbox', 'wT:pR')`; // the relay's own row: <pane>@<machine>
  await check('wT:pR', 'PCB3@testbox');
});

test('iam_check: a name quiet for 10 minutes passes; one that wrote to the board in that time is still in use', async () => {
  await iam('wT:pQ', 'PCB4@testbox');
  await quiet('wT:pQ', 15);
  await check('wT:pQ', 'PCB5@testbox');
  await wrote('PCB4@testbox', 3);
  await assert.rejects(check('wT:pQ', 'PCB5@testbox'), /in use by PCB4@testbox \(wrote to the board 3 min ago\)/, 'whole minutes, rounded down');
});

test('iam_check: a name that wrote lately but whose latest binding is another pane does not hold this one', async () => {
  await iam('wT:pS', 'PCB6@testbox');
  await quiet('wT:pS', 30);
  await iam('wT:pN', 'PCB6@testbox'); // PCB6 bound again elsewhere; its old row stays
  await wrote('PCB6@testbox', 1);
  await check('wT:pS', 'PCB7@testbox');
});

test('cb iam: refuses a pane another live seat holds and leaves it bound; --takeover binds it', async () => {
  const noHerdr = `--import ${pathToFileURL(resolve('test/fixtures/no-herdr.mjs')).href}`;
  const env = { HERDR_PANE_ID: 'wT:pC', CB_MACHINE: 'testbox', CB_ACTOR: '', CB_AGENT: '', CLAUDE_CODE_MESSAGING_SOCKET: '', NODE_OPTIONS: noHerdr };
  const first = cb(['iam', 'PCB8@testbox', 'demo'], env);
  assert.equal(first.code, 0, first.err);
  const second = cb(['iam', 'PCB9@testbox', 'demo'], env);
  assert.equal(second.code, 1, second.out);
  assert.match(second.err, /in use by PCB8@testbox/);
  assert.equal((await sql`select actor from cb.sessions where pane = 'wT:pC'`)[0].actor, 'PCB8@testbox', 'the pane keeps its seat');
  const take = cb(['iam', 'PCB9@testbox', 'demo', '--takeover'], env);
  assert.equal(take.code, 0, take.err);
  assert.equal((await sql`select actor from cb.sessions where pane = 'wT:pC'`)[0].actor, 'PCB9@testbox');
});
