// #5190: relay-owned query deadlines against the test database, never the live board.
import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRelayBoard } from '../cli/relay-board.ts';

for (const clientFirst of [false, true]) test(`#5190: ${clientFirst ? 'a lost query reply is bounded and the next call uses a fresh connection'
  : 'relay statements have a server timeout'}`, { timeout: 30_000 }, async () => {
  const sql = await freshDb();
  const own = openRelayBoard({ mode: 'db' }, { app: 'cb-relay/query-test', code: 'test',
    queryTimeoutMs: 500, statementTimeoutMs: clientFirst ? 5000 : 250 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await own.board.unsafe('select 1'); // connection/auth/type setup is outside the measured statement
    const result = await Promise.race([
      own.board.unsafe('select pg_sleep(2)').then(() => 'unexpected success', (e: any) => e.code),
      new Promise<string>((resolve) => { timer = setTimeout(resolve, 1000, 'deadline missed'); }),
    ]);
    assert.equal(result, clientFirst ? 'CB_NO_ANSWER' : '57014');
    const [row] = await own.board.unsafe('select 42 as value');
    assert.equal(row.value, 42, 'a timeout does not strand every later relay query');
  } finally {
    clearTimeout(timer);
    await own.db?.end({ timeout: 0 });
    await sql.end();
  }
});
