// #5190: relay-owned query deadlines against the test database, never the live board.
import { freshDb } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRelayBoard } from '../cli/relay-board.ts';

for (const clientFirst of [false, true]) test(`#5190: ${clientFirst ? 'a lost query reply is bounded and the next call uses a fresh connection'
  : 'relay statements have a server timeout'}`, { timeout: 30_000 }, async () => {
  const sql = await freshDb();
  const limits = { app: 'cb-relay/query-test', code: 'test',
    queryTimeoutMs: 5000, statementTimeoutMs: clientFirst ? 5000 : 250 };
  const own = openRelayBoard({ mode: 'db' }, limits);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await own.board.unsafe('select 1'); // connection/auth/type setup is outside the measured statement
    limits.queryTimeoutMs = 500;
    const result = await Promise.race([
      own.board.unsafe('select pg_sleep(2)').then(() => 'unexpected success', (e: any) => e.code),
      new Promise<string>((resolve) => { timer = setTimeout(resolve, 1000, 'deadline missed'); }),
    ]);
    assert.equal(result, clientFirst ? 'CB_NO_ANSWER' : '57014');
    // A retired connection must authenticate again. Keep the measured 500 ms deadline above; a busy PC's cold
    // connection setup can take longer than that even when the fresh query is just select 42 (#5190, job 18223).
    limits.queryTimeoutMs = 5000;
    const [row] = await own.board.unsafe('select 42 as value');
    assert.equal(row.value, 42, 'a timeout does not strand every later relay query');
  } finally {
    clearTimeout(timer);
    await own.db?.end({ timeout: 0 });
    await sql.end();
  }
});
