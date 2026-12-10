// schema.sql must apply to an EMPTY database, not only re-apply over the last one (#3703: a sql-language function that
// called a function created further down passed every test, whose databases persist, and would have failed the deploy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { TEST_URL, postgres } from './helpers.ts'; // also the claude_board_test* guard
import { ensureTestPg } from '../db/pg.ts';

test('schema.sql applies to a brand-new database, twice', { timeout: 120_000 }, async () => {
  const db = `claude_board_test_fresh_${process.pid}`;
  ensureTestPg(TEST_URL); // the admin connection below comes before setup.ts would start it (a worktree's stopped cluster, #4413)
  const adminUrl = new URL(TEST_URL); adminUrl.pathname = '/postgres';
  const admin = postgres(adminUrl.toString(), { onnotice: () => {} });
  try {
    await admin.unsafe(`drop database if exists "${db}" with (force)`);
    const env = { ...process.env, CB_TEST_DB: db };
    assert.throws(() => execFileSync('node', ['db/setup.ts', '--test'], {
      env: { ...env, CB_TEST_DB: `${db}?application_name=cb_test` }, encoding: 'utf8',
    }), (e: any) => e.status === 1 && /--test only accepts database names beginning with claude_board_test/.test(e.stderr));
    assert.match(execFileSync('node', ['db/setup.ts', '--test'], { env, encoding: 'utf8' }), new RegExp(`${db} ready`));
    const testUrl = new URL(TEST_URL); testUrl.pathname = `/${db}`;
    const sql = postgres(testUrl.toString());
    try { await sql.unsafe("create function cb.runner_hello(text) returns integer language sql immutable as 'select 1'"); }
    finally { await sql.end(); }
    assert.match(execFileSync('node', ['db/setup.ts', '--test'], { env, encoding: 'utf8' }), new RegExp(`${db} ready`));
    const check = postgres(testUrl.toString());
    try {
      const [{ count }] = await check`select count(*)::int as count from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'cb' and p.proname = 'runner_hello'`;
      assert.equal(count, 1);
    } finally { await check.end(); }
  } finally {
    await admin.unsafe(`drop database if exists "${db}" with (force)`);
    await admin.end();
  }
});
