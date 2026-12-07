// #6949: a bare `cb supervise`, or a word cb does not know (`cb supervise status`), started the daemon in the foreground of
// whatever seat typed it, took the board's lease and printed nothing. Only `start`, or a flag that reads or acts once, runs it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, runCb } from './cb-run.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

test('cb supervise with no word or an unknown one prints the usage and exits 1, and takes no lease', async () => {
  const sql = await freshDb(); clients.push(sql);
  for (const args of [['supervise'], ['supervise', 'status'], ['supervise', 'start', 'now'], ['supervise', 'stop', '--once']]) {
    const r = runCb(args, { CB_ACTOR: 'B1@test' });
    assert.equal(r.code, 1, `cb ${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.err, /usage: cb supervise start \[--dry-run\|--once\]/, args.join(' '));
    assert.match(r.err, /cb help supervise/);
  }
  assert.equal((await sql`select holder from cb.leases where expires_at > now()`).length, 0, 'a refused word never took the supervisor lease');
});
