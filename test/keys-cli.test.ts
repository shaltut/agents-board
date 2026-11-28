// #3222 S3: cb keys lists the board's worker keys: which there are, whose they are, and whether each is used or revoked.
// Never a key's secret or its hash. Every key here is made by the test database and thrown away with it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { freshDb, TEST_URL } from './helpers.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));

function cb(...args: string[]) {
  const r = spawnSync('node', ['cli/cb.ts', ...args], {
    encoding: 'utf8', env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_ACTOR: 'W1@test', HERDR_PANE_ID: '' },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

test('cb keys: every key with its kind, machine, last use and revocation, and never the secret or its hash', async () => {
  const sql = await freshDb(); clients.push(sql);
  const none = cb('keys');
  assert.deepEqual([none.code, none.out], [0, 'no board keys'], none.err);

  const issue = async (machine: string, kind: string, runner: string | null, note: string | null) =>
    (await sql`select cb.key_issue(${machine}, ${kind}, ${runner}, ${note}) as key`)[0].key as string;
  const keys = [await issue('boxa', 'machine', null, null), await issue('boxb', 'runner', 'run1', 'the old runner'),
    await issue('boxa', 'supervisor', null, null)];
  const [used, old, idle] = keys.map((k) => k.split('_')[1]!);
  await sql`update cb.worker_keys set last_used_at = now() - interval '3 hours', last_used_from = '192.0.2.7' where id = ${used!}`;
  await sql`select cb.key_revoke(${old!})`;

  const r = cb('keys');
  assert.equal(r.code, 0, r.err);
  const line = (id: string) => r.out.split('\n').find((l) => l.startsWith(id)) ?? `no line for ${id}`;
  assert.match(line(used!), /^\w+ +machine +boxa · issued \d+m ago by ahmed · last used 3h ago from 192\.0\.2\.7$/);
  assert.match(line(old!), /^\w+ +runner +boxb \(runner run1\) · issued \d+m ago by ahmed · never used · REVOKED \d+m ago by ahmed · the old runner$/);
  assert.match(line(idle!), /^\w+ +supervisor +boxa · issued \d+m ago by ahmed · never used$/);
  assert.equal(r.out.split('\n').length, 3);

  const json = cb('keys', '--json');
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out).map((k: any) => k.id), [used, old, idle]);
  const hashes = await sql`select encode(hash, 'hex') as hex from cb.worker_keys`;
  for (const out of [r.out, json.out]) {
    for (const key of keys) assert.ok(!out.includes(key.slice(-43)), 'a key\'s secret is never printed');
    for (const { hex } of hashes) assert.ok(!out.includes(hex), 'nor its hash');
    assert.doesNotMatch(out, /hash/);
  }
});
