// #4940: cb._unreachable counts the messages that wait for a seat, once per actor in cb.sessions_overview. With no
// index on the recipient each call read the whole last day of events: the overview went from about 0.12 s to 0.9 s.
// The tests count the buffers Postgres touches, the ones inside the functions included, so a busy PC cannot fail them.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

const SEAT = 'demo-R1@pc';
const UNREACHABLE = `select cb._unreachable('${SEAT}')`;
const OVERVIEW = `select cb.sessions_overview('demo')`;
const INDEX = 'cb.events_message_to';

async function setup() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  // a seat nothing is pushed to: its relay checked in 4 days ago
  await sql`insert into cb.sessions (machine, pane, actor, project, role, last_seen, broadcast_seen)
            values ('pc', 'p1', ${SEAT}, 'demo', 'reviewer', now() - interval '4 days', 0)`;
  return sql;
}
const message = async (sql: any, to: string, ago: string) => (await sql`
  insert into cb.events (actor, project, kind, summary, data, at)
  values ('orch@pc', 'demo', 'message', 'please review', ${sql.json({ to })}, now() - ${ago}::interval) returning id`)[0].id;

// a day as the live board had it: many actors, about as many messages as other events, most to other seats
async function busyDay(sql: any, messages: number, others: number, actors: number) {
  await sql`insert into cb.events (actor, project, kind, summary, data, at)
    select 'orch@pc', 'demo', 'message', repeat('m', 300), jsonb_build_object('to', 'seat-' || (g % 40) || '@pc'),
           now() - (g % 1380) * interval '1 minute' from generate_series(1, ${messages}::int) g`;
  await sql`insert into cb.events (actor, project, kind, summary, at)
    select 'seat-' || (g % ${actors}::int) || '@pc', 'demo', 'note', repeat('n', 300),
           now() - (g % 1380) * interval '1 minute' from generate_series(1, ${others}::int) g`;
}

/** Buffers and time of a query, after enough calls that a function's cached plan has settled. */
async function cost(tx: any, query: string) {
  for (let i = 0; i < 7; i++) await tx.unsafe(query);
  const [row] = await tx.unsafe(`explain (analyze, buffers, format json) ${query}`);
  const [{ Plan: plan, 'Execution Time': ms }] = row['QUERY PLAN'];
  return { buffers: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] as number, ms: Math.round(ms) };
}

/** Runs fn in a transaction that is always rolled back: for measuring with the index dropped or just created. */
async function undone<T>(sql: any, fn: (tx: any) => Promise<T>): Promise<T> {
  const undo = new Error('undo');
  let out!: T;
  await sql.begin(async (tx: any) => { out = await fn(tx); throw undo; }).catch((e: unknown) => { if (e !== undo) throw e; });
  return out;
}

test('#4940: the messages that wait for a seat are still counted as before: unseen, of the last 24 h, its own', async () => {
  const sql = await setup();
  const seen = await message(sql, SEAT, '1 hour');
  await sql`update cb.sessions set broadcast_seen = ${seen} where actor = ${SEAT}`;
  await message(sql, SEAT, '25 hours');
  await message(sql, 'demo-R2@pc', '1 minute');
  for (const ago of ['23 hours', '1 hour', '0 seconds']) await message(sql, SEAT, ago);
  const [{ u }] = await sql`select cb._unreachable(${SEAT}) as u`;
  assert.equal(u.waiting, 3);
});

test('#4940: one seat costs the same however many messages the day holds for others', async () => {
  const sql = await setup();
  await message(sql, SEAT, '1 hour');
  await sql`analyze cb.events`;
  const quiet = await sql.begin((tx: any) => cost(tx, UNREACHABLE));
  await busyDay(sql, 4000, 0, 1);
  await sql`analyze cb.events`;
  const busy = await sql.begin((tx: any) => cost(tx, UNREACHABLE));
  console.log(`SPEED _unreachable: ${quiet.buffers} buffers with 1 message in the day, ${busy.buffers} with 4001 (${busy.ms} ms)`);
  assert.ok(busy.buffers - quiet.buffers < 30, `4000 messages to others added ${busy.buffers - quiet.buffers} buffers to one seat's count`);
});

// The live board gets the index on a table that is already full, and has no statistics on the expression until the next
// analyze: the plan must use it from the first call.
test('#4940: the overview of a day with 240 actors uses the recipient index, from the moment it is created', async () => {
  const sql = await setup();
  await busyDay(sql, 3800, 3500, 240);
  const create = /^create index if not exists events_message_to on cb\.events [^;]*;/m.exec(readFileSync('db/schema.sql', 'utf8'))?.[0];
  assert.ok(create, 'db/schema.sql creates events_message_to');
  const without = await undone(sql, async (tx) => {
    await tx.unsafe(`drop index if exists ${INDEX}`);
    await tx`analyze cb.events`;
    return cost(tx, OVERVIEW);
  });
  const fresh = await undone(sql, async (tx) => {
    await tx.unsafe(`drop index if exists ${INDEX}`);
    await tx`analyze cb.events`;
    await tx.unsafe(create);
    return cost(tx, OVERVIEW);
  });
  await sql`analyze cb.events`;
  const analyzed = await sql.begin((tx: any) => cost(tx, OVERVIEW));
  const [{ n }] = await sql`select jsonb_array_length(cb.sessions_overview('demo')) as n`;
  console.log(`SPEED sessions_overview, ${n} actors: without the index ${without.buffers} buffers ${without.ms} ms; `
    + `just created ${fresh.buffers} buffers ${fresh.ms} ms; analyzed ${analyzed.buffers} buffers ${analyzed.ms} ms`);
  assert.ok(n >= 240, `${n} actors`);
  for (const [name, c] of [['just created', fresh], ['analyzed', analyzed]] as const) {
    assert.ok(c.buffers * 4 < without.buffers, `${name}: ${c.buffers} buffers against ${without.buffers} without the index`);
  }
});
