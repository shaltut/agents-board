// #4873: cb.task_find parsed every card's title and body (and, with notes, every note) on each search: 0.6-2.2 s on the
// live board, one such statement after another from the relays. These tests count what Postgres reads, the statements
// inside the function included, so a busy PC cannot fail them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { freshDb } from './helpers.ts';
import { applySchema } from '../db/apply.ts';

const INDEXES = ['tasks_find_words', 'tasks_find_text', 'events_find_words', 'events_find_text'];
// the live board's size when the card was filed: 4,850 cards, 142k events
const CARDS = 5000, EVENTS = 140_000, NOTES_EVERY = 4;

let sql: any;
let seeded = false;
before(async () => { sql = await freshDb(); });
after(() => sql.end());

// the WHERE task_find had before this card, as a plain query: what it finds is what the new one must find
async function asBefore(q: string, project: string | null, notes: boolean) {
  const pat = '%' + q.trim().replace(/[\\%_]/g, '\\$&') + '%';
  const rows = await sql`
    select t.id from cb.tasks t
     where (${project}::text is null or t.project = ${project})
       and (to_tsvector('english', t.title || ' ' || t.body) @@ websearch_to_tsquery('english', ${q.trim()})
            or t.title ilike ${pat} or t.body ilike ${pat}
            or (${notes}::boolean and exists (select 1 from cb.events e where e.task_id = t.id and e.kind in ('note', 'done')
                  and (e.summary ilike ${pat} or to_tsvector('english', e.summary) @@ websearch_to_tsquery('english', ${q.trim()})))))
     order by t.status in ('done', 'cancelled'), t.id desc`;
  return rows.map((r: any) => Number(r.id));
}

test('#4873: task_find finds the same cards, in the same order, as the search it replaces', async () => {
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  const texts = [
    'Relay drops a message after a restart', 'the relay dropped messages while dropping others', 'drops relay', 'a pane is busy',
    '100% CPU in the relay', 'under_score and under score', 'a back\\slash path', 'db up', 'UI', 'see #4339 for why',
    'cb.task_find scans every card', 'the and of', 'RELAY IN CAPITALS', 'إعادة تشغيل الخادم', 'unrelated words entirely', '',
  ];
  const statuses = ['backlog', 'done', 'cancelled', 'in_progress'];
  const ids: number[] = [];
  for (const [i, text] of texts.entries()) {
    // each text once as a title, once as a body, once only in a note of a card that says nothing about it
    for (const where of ['title', 'body', 'note']) {
      const [{ id }] = await sql`insert into cb.tasks (project, title, body, status) values (
        ${i % 3 ? 'demo' : 'other'}, ${where === 'title' ? text : 'card'}, ${where === 'body' ? text : ''},
        ${statuses[(i + where.length) % 4]}) returning id`;
      ids.push(Number(id));
      if (where === 'note') for (const kind of ['note', i % 2 ? 'done' : 'note']) {
        await sql`insert into cb.events (actor, task_id, kind, summary) values ('W1@pc', ${id}, ${kind}, ${text})`;
      }
    }
  }
  // not notes: never searched. And a note on no card
  await sql`insert into cb.events (actor, task_id, kind, summary) values ('W1@pc', ${ids[0]}, 'moved', 'zebra moved')`;
  await sql`insert into cb.events (actor, task_id, kind, summary) values ('W1@pc', null, 'note', 'zebra with no card')`;

  const words = ['relay', 'relay drops', 'dropping', 'elay dro', '"relay drops"', 'relay -drops', '-relay', 'relay or pane',
    'the', 'db', 'UI', 'a', '%', '100%', '_', 'under_score', '\\', 'back\\slash', '#4339', 'task_find', 'cb.task_find', 'تشغيل',
    'zebra', 'nothing has this', '  relay  ', 'card'];
  let found = 0;
  for (const q of words) for (const project of ['demo', null]) for (const notes of [false, true]) {
    const want = await asBefore(q, project, notes);
    const [{ f }] = await sql`select cb.task_find(${q}, ${project}, ${notes}, null) as f`;
    const what = `"${q}" project ${project} notes ${notes}`;
    assert.deepEqual(f.cards.map((c: any) => Number(c.id)), want, what);
    assert.equal(f.total, want.length, what);
    found += want.length;
  }
  assert.ok(found > 500, `the words find cards, so equal lists mean something: ${found}`);
  const [{ f }] = await sql`select cb.task_find('card', null, null, 2) as f`;
  assert.equal(f.cards.length, 2, 'notes null is notes off');
});

// Review of PR 242: a full-text index parses a text when it is WRITTEN, and Postgres refuses a search vector over 1 MB.
// Nothing caps a card's body or a note, so a plain to_tsvector in the index fails the write of a long one, and one
// already on the board fails the index build, which stops the deploy's start. Two kinds of long text, below.
const longBoard = async () => {
  await sql`select cb.ensure_project('long')`;
  const add = async (title: string, body = '') =>
    Number((await sql`select cb.task_add(project => 'long', title => ${title}, body => ${body}) as id`)[0].id);
  const note = (id: number, text: string) => sql`select cb.log('long', ${text}, ${String(id)}, '{}', 'W1@pc')`;
  const found = async (q: string) =>
    (await sql`select cb.task_find(${q}, 'long', true, null) as f`)[0].f.cards.map((c: any) => Number(c.id)).sort((a: number, b: number) => a - b);
  // the deploy: the rows are there first, the indexes are built over them
  const rebuild = async () => {
    for (const name of INDEXES) await sql.unsafe(`drop index if exists cb.${name}`);
    for (const create of indexSql()) await sql.unsafe(create);
  };
  return { add, note, found, rebuild };
};

test('#4873: a long text that fits one search vector is searched whole, to its last word, as before', async () => {
  await sql`truncate cb.tasks, cb.events restart identity cascade`;
  const { add, note, found, rebuild } = await longBoard();
  // far past 100,000 characters, few different words: the old search parsed all of it
  const filler = 'the relay waits for a pane '.repeat(20_000);
  const card = await add('a long report', `${filler} then the walruses were swimming home`);
  const noted = await add('a card with a long note');
  await note(noted, `${filler} then the penguins were diving deep`);
  const check = async () => {
    for (const [q, want] of [['walrus swim', [card]], ['penguin dive', [noted]], ['walrus penguin', []]] as const) {
      assert.deepEqual(await found(q), want, q);
    }
    // and whatever the old search says, phrases too: Postgres keeps no word's place past 16,383, then as now
    for (const q of ['walrus swim', 'penguin dive', '"relay waits"', '"walrus were swimming"', '"penguins were diving"', 'relay -walrus']) {
      assert.deepEqual(await found(q), (await asBefore(q, 'long', true)).sort((a: number, b: number) => a - b), `as before: ${q}`);
    }
  };
  await check();
  await rebuild();
  await check();
});

test('#4873: a text with more words than one search vector holds is still written, updated, indexed and found', async () => {
  await sql`truncate cb.tasks, cb.events restart identity cascade`;
  const { add, note, found, rebuild } = await longBoard();
  // the reviewer's text: 90,000 different words in 719,999 bytes, under the API's 1 MB; then words to find at its end
  const many = (tag: string) => Array.from({ length: 90_000 }, (_, i) => tag + i.toString(16).padStart(6, '0')).join(' ');
  assert.equal(many('w').length, 719_999);
  await assert.rejects(sql`select to_tsvector('english', ${many('w')})`, /too long for tsvector/, 'the text this is about');
  const inserted = await add('inserted long', `${many('w')} the walruses were swimming narwhaltail`);
  const updated = await add('updated long');
  await sql`select cb.task_update(${String(updated)}, ${sql.json({ body: `${many('u')} the otters were floating ottertail` })}, 'W1@pc')`;
  await sql`update cb.tasks set status = 'next' where id = ${updated}`;
  const noted = await add('a card with a note of many words');
  await note(noted, `${many('n')} the penguins were diving puffinbeak`);
  const check = async () => {
    // by stems of words at the very end, and by the substring match
    for (const [q, want] of [['walrus swim', [inserted]], ['otter float', [updated]], ['penguin dive', [noted]],
      ['narwhaltail', [inserted]], ['ottertail', [updated]], ['puffinbeak', [noted]], ['zzqqx', []]] as const) {
      assert.deepEqual(await found(q), want, q);
    }
  };
  await check();
  await rebuild();
  await check();
  // more different words than a vector holds even without their places: only psql could send it. Written all the same
  const huge = Array.from({ length: 200_000 }, (_, i) => 'h' + i.toString(16).padStart(7, '0')).join(' ');
  const most = await add('more words than any vector holds', `the badgers were digging ${huge}`);
  await note(noted, `the ferrets were hiding ${huge}`);
  await rebuild();
  assert.deepEqual(await found('badger dig'), [most], 'the words that fit are still searched');
  assert.deepEqual(await found('ferret hide'), [noted]);
});

// A function in an index must outlive the next start: "drop function ... cascade", the rule for every other function of
// the schema, would take the indexes with it and build them again each time, while the apply holds every table.
test('#4873: applying the schema again keeps the search indexes as they are', async () => {
  const built = () => sql`select relname as name, oid::int as oid from pg_class where relname = any(${INDEXES})
    union all select proname, oid::int from pg_proc where proname = '_find_words' order by name`;
  const was = await built();
  assert.equal(was.length, INDEXES.length + 1);
  await applySchema(sql, 'db/schema.sql');
  assert.deepEqual([...await built()], [...was]);
});

// The two full-text indexes hold what cb._find_words returned when each row was written, and "if not exists" never
// builds them again. So its body is pinned: changing what it returns means new names for tasks_find_words and
// events_find_words (and dropping the old ones), in db/schema.sql and here, before the hash below is updated.
test('#4873: cb._find_words is immutable and its body is the one its indexes were built from', async () => {
  const [f] = await sql`select provolatile as volatility, prosrc as body from pg_proc where oid = 'cb._find_words(text)'::regprocedure`;
  assert.equal(f.volatility, 'i', 'an index takes an immutable function only');
  assert.equal(createHash('sha256').update(f.body.replaceAll(String.fromCharCode(13), '')).digest('hex'), '7192081b9b20f1918267d768bfb7eb3c901956ee3601e97185ebb7b78999d7be',
    'cb._find_words changed: give tasks_find_words and events_find_words new names (see the comment above this test)');
});

/** The search indexes as db/schema.sql creates them. */
function indexSql() {
  const schema = readFileSync('db/schema.sql', 'utf8');
  return INDEXES.map((name) => {
    const create = new RegExp(`^create index if not exists ${name} on cb\\.[^;]*;`, 'm').exec(schema)?.[0];
    assert.ok(create, `db/schema.sql creates ${name}`);
    return create;
  });
}

/** A board of the live one's size. Words are made from numbers, so each is in a share of the rows, as real words are. */
async function bigBoard() {
  if (seeded) return;
  await sql`truncate cb.tasks, cb.events restart identity cascade`;
  // seeded without the indexes, then built as the deploy builds them: entry by entry the seed takes minutes
  for (const name of INDEXES) await sql.unsafe(`drop index if exists cb.${name}`);
  await sql`select cb.ensure_project('demo'), cb.ensure_project('other')`;
  const words = (n: number, salt: string) =>
    `(select string_agg(substr(md5(((g * 31 + w * 7) % 4000)::text || '${salt}'), 1, 4 + (g + w) % 6), ' ') from generate_series(1, ${n}) w)`;
  await sql.unsafe(`insert into cb.tasks (project, title, body, status)
    select case when g % 3 = 0 then 'other' else 'demo' end, 'card ' || ${words(8, 't')}, ${words(150, 'b')},
           case when g % 2 = 0 then 'done' else 'backlog' end from generate_series(1, ${CARDS}) g`);
  await sql.unsafe(`insert into cb.events (actor, project, task_id, kind, summary)
    select 'W1@pc', 'demo', 1 + g % ${CARDS}, case when g % ${NOTES_EVERY} = 0 then 'note' else 'updated' end, ${words(40, 'n')}
      from generate_series(1, ${EVENTS}) g`);
  // the rare words a duplicate check looks for: in a title, a body and a note
  await sql`update cb.tasks set title = 'the heartbeat quokka stalls' where id = 11`;
  await sql`update cb.tasks set body = body || ' a quokka again' where id = 12`;
  await sql`insert into cb.events (actor, project, task_id, kind, summary) values ('W1@pc', 'demo', 13, 'note', 'the quokka was seen')`;
  for (const create of indexSql()) await sql.unsafe(create);
  // as the board writes after the deploy: into indexes that exist
  await sql`update cb.tasks set updated_at = now(), status = 'next' where id <= 300`;
  await sql`analyze cb.tasks, cb.events`;
  seeded = true;
}

/** Runs fn in a transaction that is always rolled back: for measuring with an index dropped or just created. */
async function undone<T>(fn: (tx: any) => Promise<T>): Promise<T> {
  const undo = new Error('undo');
  let out!: T;
  await sql.begin(async (tx: any) => { out = await fn(tx); throw undo; }).catch((e: unknown) => { if (e !== undo) throw e; });
  return out;
}

/** What one search read: whole-table scans, index scans of the search indexes, buffers and time. */
async function searched(tx: any, q: string, project: string | null, notes: boolean) {
  const reads = async () => {
    // the transaction's own scan counts, the statements inside the function included (an index has no pg_stat_xact view)
    const rows = await tx`select c.relname, coalesce(pg_stat_get_xact_numscans(c.oid), 0)::int as n from pg_class c
      join pg_namespace s on s.oid = c.relnamespace where s.nspname = 'cb' and c.relname = any(${['tasks', 'events', ...INDEXES]})`;
    return new Map<string, number>(rows.map((r: any) => [r.relname, r.n]));
  };
  const was = await reads();
  const [row] = await tx`explain (analyze, buffers, format json) select cb.task_find(${q}, ${project}, ${notes}, 20)`;
  const now = await reads();
  const [{ Plan: plan, 'Execution Time': ms }] = row['QUERY PLAN'];
  const more = (k: string) => (now.get(k) ?? 0) - (was.get(k) ?? 0);
  return { more, buffers: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] as number, ms: Math.round(ms) };
}

function indexed(r: Awaited<ReturnType<typeof searched>>, notes: boolean, what: string) {
  for (const table of ['tasks', 'events']) assert.equal(r.more(table), 0, `${what}: reads the whole of cb.${table}`);
  for (const name of INDEXES.filter((n) => notes || n.startsWith('tasks_'))) assert.ok(r.more(name) > 0, `${what}: ${name} is not used`);
  if (!notes) for (const name of ['events_find_words', 'events_find_text']) assert.equal(r.more(name), 0, `${what}: ${name} read with notes off`);
}

test('#4873: on a board of the live size a search reads the search indexes, not the tables, call after call', async () => {
  await bigBoard();
  // a GIN pending list made the planner parse every card instead. Autovacuum may empty it before the searches below, so
  // the setting is pinned too
  const options = await sql`select relname, reloptions from pg_class where relname = any(${INDEXES}) order by relname`;
  assert.deepEqual(options.map((r: any) => r.reloptions), INDEXES.map(() => ['fastupdate=off']));
  const [{ f }] = await sql`select cb.task_find('quokka', 'demo', true, 20) as f`;
  assert.deepEqual(f.cards.map((c: any) => Number(c.id)), [13, 11], 'the seeded words are found, other-project card 12 left out');
  // one connection, as a relay or the web server keeps: a function's plan is cached on it, and after five calls Postgres
  // may swap in one made for any words. Common and two-letter words come first so that it has dear plans to compare with.
  await sql.begin(async (tx: any) => {
    for (const q of ['card', 'ab', 'card', 'cd', 'card', 'ef', 'card']) await searched(tx, q, null, true);
    for (const notes of [false, true]) for (const project of [null, 'demo']) {
      const r = await searched(tx, 'quokka', project, notes);
      console.log(`SPEED task_find quokka, project ${project}, notes ${notes}: ${r.buffers} buffers, ${r.ms} ms`);
      indexed(r, notes, `project ${project}, notes ${notes}`);
    }
  });
});

// No trigram index narrows two letters, so such a search reads rows. A small project's search must still read that
// project's cards and their notes only, as it did before: asked only after the match, it parsed every note on the board.
test('#4873: two letters in a small project read its cards and their notes, not every note', async () => {
  await bigBoard();
  await sql`select cb.ensure_project('tiny')`;
  await sql`update cb.tasks set project = 'tiny' where id between 100 and 149`;
  await sql`analyze cb.tasks, cb.events`;
  await sql.begin(async (tx: any) => {
    const r = await searched(tx, 'ab', 'tiny', true);
    console.log(`SPEED task_find two letters, project tiny, notes true: ${r.buffers} buffers, ${r.ms} ms`);
    for (const table of ['tasks', 'events']) assert.equal(r.more(table), 0, `reads the whole of cb.${table}`);
  });
});

// The live board gets the indexes on tables that are already full, and has no statistics on the expressions until the
// next analyze, which on cb.events can be a day away: the first search after the deploy must use them.
test('#4873: the indexes are used from the moment they are created, and read far less than before them', async () => {
  await bigBoard();
  const creates = indexSql();
  const drop = async (tx: any) => {
    for (const name of INDEXES) await tx.unsafe(`drop index if exists cb.${name}`);
    await tx`analyze cb.tasks, cb.events`;
  };
  const without = await undone(async (tx) => { await drop(tx); return searched(tx, 'quokka', null, true); });
  const fresh = await undone(async (tx) => {
    await drop(tx);
    for (const create of creates) await tx.unsafe(create);
    const r = await searched(tx, 'quokka', null, true);
    indexed(r, true, 'just created');
    return r;
  });
  console.log(`SPEED task_find with notes: without the indexes ${without.buffers} buffers ${without.ms} ms; `
    + `just created ${fresh.buffers} buffers ${fresh.ms} ms`);
  assert.ok(fresh.buffers * 4 < without.buffers, `${fresh.buffers} buffers against ${without.buffers} without the indexes`);
});
