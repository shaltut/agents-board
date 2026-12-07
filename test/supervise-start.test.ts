// #6949: a bare `cb supervise`, or a word cb does not know (`cb supervise status`), started the daemon in the foreground of
// whatever seat typed it, took the board's lease and printed nothing. Only `start`, or a flag that reads or acts once, runs it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

// R1 on PR 555: the refusal must not have closed the way in: start and the one-shot flags still reach cli/supervise.ts through cb.ts
test('cb supervise start --dry-run, and --dry-run alone, still run the supervisor (one dry tick: no lease, exit 0)', async () => {
  const sql = await freshDb(); clients.push(sql);
  const home = mkdtempSync(join(tmpdir(), 'cb-sup-home-'));
  const env = { CB_ACTOR: 'B1@test', CB_SUPERVISOR_HOME: home, CB_RUNNER_CONFIG: join(home, 'no-runner.json'), CB_MACHINE: 'testbox' };
  for (const args of [['supervise', 'start', '--dry-run'], ['supervise', '--dry-run']]) {
    const r = runCb(args, env);
    assert.equal(r.code, 0, `cb ${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.out, /acts on: no project/, args.join(' ')); // the supervisor's own first line, so cli/supervise.ts ran
  }
  assert.equal((await sql`select holder from cb.leases where expires_at > now()`).length, 0, 'a dry run takes no lease');
});
