// #3222 S1: every board function cb names is listed in server/ops.ts, exists in db/schema.sql, is not one of the
// schema's own helpers (_name), and is read the way it returns (rows or one value). Pure: it reads source files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OPS } from '../server/ops.ts';

const read = (f: string) => readFileSync(f, 'utf8');
const schema = read('db/schema.sql');

/** The function names in the first argument of each `<caller>(` call: a literal, or a choice between literals. */
const named = (src: string, caller: RegExp) => [...src.matchAll(caller)].flatMap((m) => {
  const first = /^[^,)]*/.exec(src.slice(m.index + m[0].length))![0];
  return [...first.matchAll(/(?<![=!]== )'([a-z_]+)'/g)].map((x) => x[1]!);
});

// these call call() by that name; cb.ts hands the same call() to squad-up and squad-trust, which know it as callFn
const CALL_FILES = ['cli/cb.ts', 'cli/relay.ts', 'cli/relay-refusal.ts', 'cli/jobs.ts', 'cli/usage.ts', 'cli/update-install.ts',
  'cli/stage-words.ts', 'cli/tick.ts', 'cli/verdict.ts', 'cli/merge-green.ts', 'hooks/session-start.mjs', 'hooks/usage-stop.mjs'];
const CALLED = [...new Set([
  ...CALL_FILES.flatMap((f) => named(read(f), /(?<![\w.])call\(/g)),
  // #4942: the relay's mark() is call() behind its ownership fence for pushes and their bookkeeping
  ...named(read('cli/relay.ts'), /(?<![\w.])mark\(/g),
  // #5276: and the receipt marks it pushes ({ fn: 'ask_delivered', ... }), which cli/relay-receipt.ts applies; read from the pushes in
  // relay.ts, not from the ReceiptMark type
  ...[...read('cli/relay.ts').matchAll(/marks\.push\(\{ fn: '([a-z_]+)'/g)].map((m) => m[1]!),
  ...named(read('cli/squad-up.ts'), /\bcallFn\(/g),
  ...named(read('cli/squad-trust.ts'), /\bcallFn\(/g),
  // the runner's three files name theirs through board(), which is call() on the runner's own connection
  ...['cli/runner.ts', 'cli/runner-board.ts', 'cli/runner-job.ts'].flatMap((f) => named(read(f), /(?<![\w.])board\(/g)),
  ...['cli/triage.ts', 'cli/supervise.ts', 'cli/lease.ts'].flatMap((f) => named(read(f), /(?<![\w.])call\(/g)),
])].sort();

const returnsRows = (fn: string) => {
  const m = new RegExp(String.raw`^create (?:or replace )?function cb\.${fn}\([\s\S]*?\)\s*returns\s+(setof\b|table\b)?`, 'm').exec(schema);
  assert.ok(m, `cb.${fn} is not in db/schema.sql`);
  return !!m[1];
};

test('every function cb names is listed in OPS', () => {
  assert.ok(CALLED.length > 80, `found only ${CALLED.length} names`);
  assert.deepEqual(CALLED.filter((fn) => !Object.hasOwn(OPS, fn)), [], 'add it to server/ops.ts');
});

test('OPS names no helper of the schema, only functions it has, each read as it returns', () => {
  for (const [fn, op] of Object.entries(OPS)) {
    assert.ok(!fn.startsWith('_'), `${fn}: a _name is the schema's own helper, never a board operation`);
    assert.equal(!!op.setof, returnsRows(fn), `${fn}: setof in server/ops.ts must say whether cb.${fn} returns rows`);
  }
});

// two branches can each add a name, and the object keeps only the later entry: a seat's operation would silently stop
// being served
test('no name is listed twice', () => {
  const names = [...read('server/ops.ts').matchAll(/\.\.\.list\((?:\{[^}]*\}|\w+), (?:`([^`]*)`|'([^']*)')\)/g)]
    .flatMap((m) => (m[1] ?? m[2])!.trim().split(/\s+/));
  assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
  assert.deepEqual([...new Set(names)].sort(), Object.keys(OPS).sort(), 'the check reads every list');
});

// these two loosen how the worker API binds a write to its key (server/worker.ts bind): a new one is a decision
test('only the relay\'s two delivery writes are bound by the seat they name, and one of them takes "relay" as its actor', () => {
  const flagged = (flag: 'toOwnSeat' | 'relayActor') => Object.keys(OPS).filter((fn) => OPS[fn]![flag]).sort();
  assert.deepEqual(flagged('toOwnSeat'), ['answer_delivered', 'ask_delivered']);
  assert.deepEqual(flagged('relayActor'), ['answer_delivered']);
});

// #4958: the supervisor's key opens exactly what the supervisor calls, no more
test('a supervisor key is served exactly what the supervisor calls', () => {
  const called = [...new Set(['cli/supervise.ts', 'cli/lease.ts'].flatMap((f) => named(read(f), /(?<![\w.])call\(/g)))].sort();
  assert.ok(called.length >= 13, `found only ${called.length} names`);
  assert.deepEqual(Object.keys(OPS).filter((fn) => OPS[fn]!.kinds.includes('supervisor')).sort(), called);
});

// a write's actor is who is writing, except in these two, where it names the session acted on: a new one is a decision
test('only the supervisor\'s two writes about another session take any actor, and only its key calls them', () => {
  const flagged = Object.keys(OPS).filter((fn) => OPS[fn]!.actorTarget).sort();
  assert.deepEqual(flagged, ['seat_return', 'seat_switch', 'supervise_mark']);
  for (const fn of flagged) assert.deepEqual(OPS[fn]!.kinds, ['supervisor'], fn);
});

// kept for cb older than #6178: it calls session_project_of before every bound tell, and a missing operation would fail those
// tells (no 42883 fallback); the project fence itself is cb.tell's now. Remove it when no such cb is left.
const KEPT_FOR_OLDER_CB = ['session_project_of'];
test('OPS holds nothing cb does not call', () => {
  assert.deepEqual(Object.keys(OPS).filter((fn) => !CALLED.includes(fn) && !KEPT_FOR_OLDER_CB.includes(fn)), []);
  for (const fn of KEPT_FOR_OLDER_CB) assert.ok(Object.hasOwn(OPS, fn), `${fn} is kept for older cb: do not drop it before they are gone`);
});
