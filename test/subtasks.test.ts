// Subtasks (#6848): a card holds child cards (cb.tasks.parent_id). One level, one project (Q4104); cb add files under the
// one card the seat holds (Q4102); a child starts at design like any card (Q4101); closing a parent with open subtasks
// closes it and writes one warning note naming them (Q4103).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb as cb, dbOnly } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db(...seats: string[]) { const s = await freshDb(...seats); clients.push(s); return s; }

const add = async (sql: any, title: string, o: Record<string, string | null> = {}) =>
  Number((await sql`select cb.task_add(project => ${o.project ?? 'demo'}, title => ${title}, status => ${o.status ?? 'next'},
    assignee => ${o.assignee ?? null}, actor => ${o.actor ?? 'W1@test'}, parent => ${o.parent ?? null}) as id`)[0].id);
const task = async (sql: any, id: number) => (await sql`select * from cb.tasks where id = ${id}`)[0];
const notes = async (sql: any, id: number) =>
  (await sql`select summary from cb.events where task_id = ${id} and kind = 'note' order by id`).map((e: any) => e.summary);
const setParent = (sql: any, id: number, parent: string) =>
  sql`select cb.task_update(${String(id)}, ${sql.json({ parent })}, 'W1@test')`;

test('subtasks: a child is linked at add and by edit; the parent notes it', dbOnly('reads cb.tasks and cb.events'), async () => {
  const sql = await db();
  const p = await add(sql, 'parent');
  const c = await add(sql, 'child one', { parent: String(p) });
  assert.equal(Number((await task(sql, c)).parent_id), p);
  assert.ok((await notes(sql, p)).includes(`subtask #${c} filed: child one`));

  const d = await add(sql, 'child two');
  await setParent(sql, d, `#${p}`);
  assert.equal(Number((await task(sql, d)).parent_id), p);
  assert.ok((await notes(sql, p)).includes(`subtask #${d} added: child two`));
  const [ev] = await sql`select summary from cb.events where task_id = ${d} and kind = 'updated' order by id desc limit 1`;
  assert.equal(ev.summary, `now a subtask of #${p}`);

  await setParent(sql, d, 'none');
  assert.equal((await task(sql, d)).parent_id, null);
  assert.ok((await notes(sql, p)).includes(`subtask #${d} removed`));
  const [ev2] = await sql`select summary from cb.events where task_id = ${d} and kind = 'updated' order by id desc limit 1`;
  assert.equal(ev2.summary, `no longer a subtask of #${p}`);

  const kids = await sql`select * from cb.task_children(${p})`;
  assert.deepEqual(kids.map((k: any) => Number(k.id)), [c]);
});

test('subtasks: one level, one project, an open parent, never itself', dbOnly('reads cb.tasks'), async () => {
  const sql = await db();
  await sql`select cb.ensure_project('other')`;
  const p = await add(sql, 'parent');
  const c = await add(sql, 'child', { parent: String(p) });
  const far = await add(sql, 'elsewhere', { project: 'other' });
  await assert.rejects(add(sql, 'x', { project: 'other', parent: String(p) }), /a subtask stays in its parent's project/);
  await assert.rejects(setParent(sql, far, String(p)), /a subtask stays in its parent's project/);
  await assert.rejects(add(sql, 'grandchild', { parent: String(c) }), new RegExp(`#${c} is itself a subtask of #${p}: subtasks go one level deep`));
  const q = await add(sql, 'another');
  await assert.rejects(setParent(sql, p, String(q)), new RegExp(`#${p} has subtasks of its own: subtasks go one level deep`));
  await assert.rejects(setParent(sql, q, String(q)), new RegExp(`#${q} cannot be its own subtask`));
  await sql`select cb.task_done(${String(q)}, 'shipped', actor => 'ahmed')`;
  await assert.rejects(add(sql, 'late', { parent: String(q) }), new RegExp(`#${q} is done: reopen it, or file the card alone`));

  // one statement that makes a chain two levels deep is judged on its end state, not row by row
  const a = await add(sql, 'a'), b = await add(sql, 'b'), z = await add(sql, 'z');
  await assert.rejects(sql`update cb.tasks set parent_id = case id when ${a} then ${b}::bigint else ${z}::bigint end where id in (${a}, ${b})`,
    /subtasks go one level deep/);

  // valid at the end, invalid half-way: x under y becomes y under x in one statement (row order must not matter)
  const x = await add(sql, 'x'), y = await add(sql, 'y');
  await setParent(sql, x, String(y));
  await sql`update cb.tasks set parent_id = case id when ${y} then ${x}::bigint else null end where id in (${x}, ${y})`;
  assert.equal(Number((await task(sql, y)).parent_id), x);
  assert.equal((await task(sql, x)).parent_id, null);

  // a parent that does not exist is named, not a foreign-key error
  await assert.rejects(add(sql, 'orphan', { parent: '999999' }), /task #999999 not found/);
  await assert.rejects(setParent(sql, q, '999999'), /task #999999 not found/);

  // a project move takes neither a parent nor a child along
  await assert.rejects(sql`select cb.task_update(${String(c)}, ${sql.json({ project: 'other' })}, 'W1@test')`,
    new RegExp(`#${c} is a subtask of #${p}: take it out first \\(cb edit ${c} --parent none\\)`));
  await assert.rejects(sql`select cb.task_update(${String(p)}, ${sql.json({ project: 'other' })}, 'W1@test')`,
    new RegExp(`#${p} has subtasks #${c}: move or detach them first`));

  // a deleted parent leaves its children as cards of their own
  await sql`delete from cb.tasks where id = ${p}`;
  assert.equal((await task(sql, c)).parent_id, null);
});

test('subtasks: a child finishing or reopening notes the parent with its count', dbOnly('reads cb.events'), async () => {
  const sql = await db();
  const p = await add(sql, 'parent');
  const a = await add(sql, 'a', { parent: String(p) }), b = await add(sql, 'b', { parent: String(p) });
  await sql`select cb.task_done(${String(a)}, 'ok', actor => 'ahmed')`;
  assert.ok((await notes(sql, p)).includes(`subtask #${a} done (1 of 2 finished)`));
  await sql`select cb.task_move(${String(b)}, 'cancelled', actor => 'ahmed')`;
  assert.ok((await notes(sql, p)).includes(`subtask #${b} cancelled (2 of 2 finished)`));
  await sql`select cb.task_done(${String(p)}, 'all in', actor => 'ahmed')`;
  assert.equal((await notes(sql, p)).filter((n: string) => n.startsWith('closed with open subtasks')).length, 0, 'no warning: all finished');
  await sql`select cb.task_move(${String(b)}, 'next', actor => 'ahmed')`;
  assert.ok((await notes(sql, p)).includes(`subtask #${b} reopened (the parent is done)`), 'Q4103: reopening is allowed and noted');
});

test('subtasks (Q4103): closing a parent with open subtasks closes it and names them once', dbOnly('reads cb.events'), async () => {
  const sql = await db();
  const p = await add(sql, 'parent');
  const a = await add(sql, 'a', { parent: String(p) }), b = await add(sql, 'b', { parent: String(p) });
  await sql`select cb.task_done(${String(a)}, 'ok', actor => 'ahmed')`;
  await sql`select cb.task_done(${String(p)}, 'closing early', actor => 'ahmed')`;
  assert.equal((await task(sql, p)).status, 'done');
  const warn = (await notes(sql, p)).filter((n: string) => n.startsWith('closed with open subtasks'));
  assert.deepEqual(warn, [`closed with open subtasks #${b}: they stay open under it`]);
  assert.equal((await task(sql, b)).status, 'next', 'the open child stays open');
  assert.equal(Number((await task(sql, b)).parent_id), p);

  // one statement that cancels a parent and all its children warns about nothing; with some left, about exactly those
  const q = await add(sql, 'q');
  const c1 = await add(sql, 'c1', { parent: String(q) }), c2 = await add(sql, 'c2', { parent: String(q) });
  await sql`update cb.tasks set status = 'cancelled' where id in (${q}, ${c1}, ${c2})`;
  assert.equal((await notes(sql, q)).filter((n: string) => n.startsWith('closed with')).length, 0);
  const r = await add(sql, 'r');
  const d1 = await add(sql, 'd1', { parent: String(r) }), d2 = await add(sql, 'd2', { parent: String(r) }), d3 = await add(sql, 'd3', { parent: String(r) });
  await sql`update cb.tasks set status = 'cancelled' where id in (${r}, ${d1})`;
  assert.deepEqual((await notes(sql, r)).filter((n: string) => n.startsWith('closed with')),
    [`closed with open subtasks #${d2}, #${d3}: they stay open under it`]);
});

test('subtasks (Q4102): the parent a seat would file under', dbOnly('calls cb.auto_parent'), async () => {
  const sql = await db();
  await sql`select cb.ensure_project('other')`;
  const ap = async (actor: string, project = 'demo') => (await sql`select cb.auto_parent(${actor}, ${project}) as r`)[0].r;
  assert.deepEqual(await ap('W1@test'), { parent: null, held: [] });
  const p = await add(sql, 'held', { status: 'in_progress', assignee: 'W1@test' });
  assert.deepEqual(await ap('W1@test'), { parent: p, held: [p] });
  assert.deepEqual(await ap('W1@test', 'other'), { parent: null, held: [] }, 'a card in another project is no parent');
  // holding a subtask files a sibling under its parent
  const kid = await add(sql, 'kid', { parent: String(p), status: 'in_progress', assignee: 'W2@test' });
  assert.deepEqual(await ap('W2@test'), { parent: p, held: [kid] });
  // two held cards: none chosen
  const q = await add(sql, 'second', { status: 'in_progress', assignee: 'W1@test' });
  assert.deepEqual(await ap('W1@test'), { parent: null, held: [p, q] });
});

test('cli: cb add files under the held card, --parent none opts out, cb bug never; show and resume list them', async () => {
  const sql = await db('W1@test');
  await sql`select cb.ensure_project('demo')`;
  assert.equal(cb(['add', 'demo', 'mine', '-s', 'in_progress']).out, '#1');
  let r = cb(['add', 'demo', 'follow-up']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '#2 (subtask of #1; --parent none files it alone)');
  r = cb(['add', 'demo', 'unrelated', '--parent', 'none']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, '#3');
  r = cb(['bug', 'demo', 'a fault', '-b', 'what happened']);
  assert.equal(r.code, 0, r.err);
  r = cb(['show', '4', '--json']);
  assert.equal(JSON.parse(r.out).parent_id, null, 'cb bug never takes a parent');
  r = cb(['add', 'demo', 'typo', '--parent', '1a']);
  assert.equal(r.code, 1);
  assert.match(r.err, /--parent takes a card number or none/);
  r = cb(['add', 'demo', 'explicit', '--parent', '1', '-s', 'next']);
  assert.equal(r.out, '#5 (subtask of #1)');
  r = cb(['edit', '3', '--parent', '#1']);
  assert.equal(r.code, 0, r.err);
  r = cb(['edit', '3', '--parent', 'none']);
  assert.equal(r.code, 0, r.err);

  r = cb(['show', '1']);
  assert.match(r.out, /subtasks: 0 of 2 finished\n  #2 \[backlog\] follow-up\n  #5 \[next\] explicit/);
  r = cb(['show', '2']);
  assert.match(r.out, /subtask of #1 \[in_progress\] mine/);
  r = cb(['resume']);
  assert.match(r.out, /#1 \[in_progress\] mine[\s\S]*  subtasks: 0 of 2 finished: #2 \[backlog\], #5 \[next\]/);

  // closing it early: done says which subtasks stay open
  r = cb(['done', '1', 'early']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#1 done\n#1 closed with open subtasks #2, #5: they stay open under it/);

  // two held cards: filed alone, and told why
  assert.equal(cb(['add', 'demo', 'held a', '-s', 'in_progress']).out, '#6');
  assert.equal(cb(['add', 'demo', 'held b', '-s', 'in_progress', '--parent', 'none']).out, '#7');
  r = cb(['add', 'demo', 'which one']);
  assert.equal(r.out, '#8 filed alone: you hold #6, #7 in demo; cb edit 8 --parent <id> files it under one');
});
