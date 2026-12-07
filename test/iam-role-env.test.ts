// #6817: the command guard reads a pane's role from CB_ROLE (env, set when the seat starts); cb iam --role set the board's
// role. A builder seat re-bound as reviewer then passed cb verdict GO's reviewer check and still had builder rights. cb iam
// refuses a --role that differs from a set CB_ROLE, and cb verdict refuses a kind the pane's CB_ROLE may not record.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { freshDb, runCb as cb } from './cb-run.ts';

let sql: Awaited<ReturnType<typeof freshDb>>;
after(async () => { await sql?.end(); });

const noHerdr = `--import ${pathToFileURL(resolve('test/fixtures/no-herdr.mjs')).href}`;
const pane = (p: string, extra: Record<string, string> = {}) =>
  ({ HERDR_PANE_ID: p, CB_MACHINE: 'testbox', CB_ACTOR: '', CB_AGENT: '', CLAUDE_CODE_MESSAGING_SOCKET: '', NODE_OPTIONS: noHerdr, ...extra });
const role = async (p: string) => (await sql`select role from cb.sessions where pane = ${p}`)[0]?.role ?? null;

test('cb iam: --role other than CB_ROLE is refused, saying to restart the seat; the pane stays unbound', async () => {
  sql = await freshDb();
  await sql`select cb.ensure_project('demo')`;
  const r = cb(['iam', 'PR1@testbox', 'demo', '--role', 'reviewer'], pane('wR:p1', { CB_ROLE: 'builder' }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /CB_ROLE is builder/);
  assert.match(r.err, /reviewer/);
  assert.match(r.err, /restart the seat with that role/i);
  assert.equal(await role('wR:p1'), null);
});

test('cb iam: the same role, no --role, an unset or empty CB_ROLE bind as before', async () => {
  for (const [p, name, args, env] of [
    ['wR:p2', 'PR2', ['--role', 'builder'], { CB_ROLE: 'builder' }],
    ['wR:p3', 'PR3', ['--role', 'reviewer'], { CB_ROLE: ' Reviewer ' }],
    ['wR:p4', 'PR4', [], { CB_ROLE: 'builder' }],
    ['wR:p5', 'PR5', ['--role', 'reviewer'], { CB_ROLE: '' }],
  ] as const) {
    const r = cb(['iam', `${name}@testbox`, 'demo', ...args], pane(p, env));
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(await role('wR:p2'), 'builder');
  assert.equal(await role('wR:p3'), 'reviewer');
  assert.equal(await role('wR:p5'), 'reviewer');
});

const dir = mkdtempSync(join(tmpdir(), 'cb-iam-role-'));
const gh = join(dir, 'gh.mjs'); // gh that cannot be read: a verdict is then recorded with a note, which is all the control needs
writeFileSync(gh, `process.stderr.write('gh auth login\\n'); process.exit(4);`);
const A = 'a'.repeat(40);

test('cb verdict: a pane whose CB_ROLE may not record the kind is refused before anything is read or written', async () => {
  await sql`select cb.iam('m', 'r1', 'R1@m', 'demo', role => 'reviewer')`;
  await sql`select cb.iam('m', 'q1', 'Q1@m', 'demo', role => 'qa')`;
  const [{ id }] = await sql`select cb.task_add(project => 'demo', title => 'fix totals', status => 'review', actor => 'R1@m') as id`;
  const run = (kind: string, actor: string, envRole: string) =>
    cb(['verdict', kind, '12', '--sha', A, '--repo', 'acme/app', '-t', String(id)], { CB_ACTOR: actor, CB_ROLE: envRole, CB_GH: gh, CB_GH_CACHE: join(dir, 'c.json') });
  // R1 is a reviewer on the board, but its pane's guard role is builder (it was re-bound)
  for (const kind of ['GO', 'NO-GO']) {
    const r = run(kind, 'R1@m', 'builder');
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /CB_ROLE is builder/);
    assert.match(r.err, /reviewer seat/);
  }
  const pass = run('PASS', 'Q1@m', 'builder');
  assert.equal(pass.code, 1);
  assert.match(pass.err, /qa or architect seat/);
  assert.equal((await sql`select id from cb.verdicts`).length, 0);
  // the right role, and none set (the owner's terminal), are not stopped here
  assert.equal(run('GO', 'R1@m', 'reviewer').code, 0);
  assert.equal(run('PASS', 'Q1@m', 'qa').code, 0);
  assert.equal(run('NO-GO', 'R1@m', '').code, 0);
  assert.equal((await sql`select id from cb.verdicts`).length, 3);
});

// #6854: a library role records the kinds its capabilities allow: the pane's CB_CAPS is what the guard gave it
test('cb verdict: a pane of a custom role records by its CB_CAPS, not by the role name', async () => {
  await sql`insert into cb.roles (name, caps, scope, letter) values ('checker', '{review}', 'repo', 'C') on conflict do nothing`;
  await sql`select cb.iam('m', 'c1', 'C1@m', 'demo', role => 'checker')`;
  const [{ id }] = await sql`select cb.task_add(project => 'demo', title => 'fix rounding', status => 'review', actor => 'C1@m') as id`;
  const run = (kind: string, env: Record<string, string>) =>
    cb(['verdict', kind, '13', '--sha', A, '--repo', 'acme/app', '-t', String(id)], { CB_ACTOR: 'C1@m', CB_GH: gh, CB_GH_CACHE: join(dir, 'c2.json'), ...env });
  const pass = run('PASS', { CB_ROLE: 'checker', CB_CAPS: 'review' });
  assert.equal(pass.code, 1, pass.out);
  assert.match(pass.err, /CB_CAPS is review/);
  assert.equal(run('GO', { CB_ROLE: 'checker', CB_CAPS: 'review' }).code, 0);
});

// #6777: a name with a recent row keeps its old role when cb iam names none; with CB_ROLE set that would be another role's
test('cb iam: no --role binds the pane\'s CB_ROLE, not the role a recent row of that name had', async () => {
  await sql`select cb.iam('testbox', 'wR:pOld', 'PR9@testbox', 'demo', role => 'reviewer')`;
  const r = cb(['iam', 'PR9@testbox', 'demo'], pane('wR:p9', { CB_ROLE: 'builder' }));
  assert.equal(r.code, 0, r.err);
  assert.equal(await role('wR:p9'), 'builder');
  // no CB_ROLE (the owner's terminal, a hand-started pane): the old behaviour, the recent row's role comes back
  await sql`select cb.iam('testbox', 'wR:pOld2', 'PR10@testbox', 'demo', role => 'reviewer')`;
  assert.equal(cb(['iam', 'PR10@testbox', 'demo'], pane('wR:p10')).code, 0);
  assert.equal(await role('wR:p10'), 'reviewer');
});
