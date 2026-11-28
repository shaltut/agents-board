// #4913, S3's done-when: the time of 20 `cb mine` on the database and over the worker API. A measurement, not a test to
// merge (a time limit on a shared runner would fail at random): it fails only if a cb run fails, and prints the numbers.
// Both modes run the same copy of the code (fixtures/hook-install.ts), turn about, against the test database; the board
// is this process's, so the network is this machine's own. Every key here is made by the test database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { freshDb, TEST_URL } from './helpers.ts'; // sets CB_DATABASE_URL before the server's db client loads
import { hookInstall } from './fixtures/hook-install.ts';

const { app } = await import('../server/main.ts');
const { sql: serverSql } = await import('../server/db.ts');
const { closeWorker } = await import('../server/worker.ts');
const { serve } = await import('@hono/node-server');

let server: any;
const url = await new Promise<string>((ok) => {
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (at: AddressInfo) => ok(`http://127.0.0.1:${at.port}`));
});
const clients: any[] = [];
const install = await hookInstall(after);
after(async () => {
  server.closeAllConnections?.();
  server.close();
  await closeWorker();
  await Promise.all([...clients.map((c) => c.end()), serverSql.end()]);
});

const ME = 'W1@testbox';
const RUNS = 20;
const median = (all: number[]) => { const s = [...all].sort((a, b) => a - b); return (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; };

test(`p50 of ${RUNS} cb mine: the database, and the worker API`, { timeout: 600_000 }, async () => {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  for (let i = 1; i <= 5; i++) await sql`select cb.task_add(project => 'demo', title => ${`synthetic card ${i}`}, status => 'in_progress', actor => ${ME})`;
  const [{ key }] = await sql`select cb.key_issue('testbox', 'machine', null) as key`;
  install.writeKey(key);
  const modes: [string, Record<string, string>][] = [
    ['database', { CB_DATABASE_URL: TEST_URL, CB_MACHINE: 'testbox', CB_ACTOR: ME }],
    ['worker API', { CB_BOARD_URL: url, CB_MACHINE: 'testbox', CB_ACTOR: ME }],
  ];
  const took: Record<string, number[]> = { database: [], 'worker API': [] }, said: Record<string, string> = {};
  const before = install.fallbacks();
  for (let i = -2; i < RUNS; i++) { // two rounds first that do not count
    for (const [name, env] of i % 2 ? [...modes].reverse() : modes) {
      const t0 = performance.now();
      const r = await install.cb(['mine'], env);
      const ms = performance.now() - t0;
      assert.equal(r.status, 0, `${name}: ${r.err}`);
      said[name] = r.out;
      if (i >= 0) took[name]!.push(ms);
    }
  }
  assert.equal(said['worker API'], said.database, 'the two modes do not show the same cards');
  assert.equal(install.fallbacks(), before);
  const db = median(took.database!), api = median(took['worker API']!);
  const range = (all: number[]) => `${Math.round(Math.min(...all))}-${Math.round(Math.max(...all))}`;
  console.log(`# MEASURED cb mine p50 of ${RUNS}, loopback: database ${Math.round(db)} ms (${range(took.database!)}), `
    + `worker API ${Math.round(api)} ms (${range(took['worker API']!)}), API/database ${(api / db).toFixed(2)}`);
});
