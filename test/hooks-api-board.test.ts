// #4925: the hooks in API mode against the board itself: the app served on this machine, the test database behind it,
// and a key the board issued. What they hand the session and what they store is what the database path gives.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type net from 'node:net';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { freshDb, TEST_URL } from './helpers.ts'; // sets CB_DATABASE_URL before the server's db client loads
import { hookInstall } from './fixtures/hook-install.ts';

const { app } = await import('../server/main.ts');
const { sql: serverSql } = await import('../server/db.ts');
const { closeWorker } = await import('../server/worker.ts');

const clients: any[] = [];
const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as any;
await new Promise<void>((ok) => (server.listening ? ok() : server.once('listening', () => ok())));
after(async () => {
  server.closeAllConnections();
  server.close();
  await Promise.all([...clients.map((c) => c.end()), closeWorker(), serverSql.end()]);
});
const install = await hookInstall(after);

const MACHINE = 'testbox';
const paneOf = (n: string) => `p-hooks-board-${n}-${process.pid}`;

async function board() {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  const [{ key }] = await sql`select cb.key_issue(${MACHINE}, 'machine', null) as key`;
  const env = { CB_MACHINE: MACHINE, CB_BOARD_URL: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
  install.writeKey(env.CB_BOARD_URL, key);
  return { sql, key: key as string, env };
}

/** cb on the database, as the session itself would run it */
function cb(pane: string, args: string[]) {
  const r = spawnSync(process.execPath, ['cli/cb.ts', ...args], { encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CB_DATABASE_URL: TEST_URL, CB_MACHINE: MACHINE, HERDR_PANE_ID: pane, PGAPPNAME: '',
      CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_ROLE: '' } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.replace(/\n$/, '');
}

test('API mode: after a compaction a bound pane gets what cb resume and cb role print', { timeout: 120_000 }, async () => {
  const { sql, key, env } = await board();
  const pane = paneOf('resume');
  await sql`select cb.task_add(project => 'demo', title => 'Fix the widget', status => 'in_progress', assignee => ${`W5@${MACHINE}`})`;
  await sql`select cb.iam(${MACHINE}, ${pane}, ${`W5@${MACHINE}`}, 'demo', 'builder')`;
  const resume = cb(pane, ['resume']), role = cb(pane, ['role', 'builder']);
  assert.match(resume, /#1 \[in_progress\] Fix the widget/);

  const r = await install.run('session-start.mjs', { hook_event_name: 'SessionStart', source: 'compact' }, { ...env, HERDR_PANE_ID: pane });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.err, '');
  const context: string = JSON.parse(r.out).hookSpecificOutput.additionalContext;
  assert.ok(context.endsWith(`Agents Board, after this compact: what \`cb resume\` and \`cb role builder\` print now.\n\n${resume}\n\n${role}`), context);
  assert.ok(!context.includes(key), 'the key was printed');
  assert.equal(install.fallbacks(), 0);
});

test('API mode: the Stop hook stores the session\'s numbers under the key\'s machine and the pane\'s seat', { timeout: 120_000 }, async () => {
  const { sql, key, env } = await board();
  const pane = paneOf('usage');
  await sql`select cb.iam(${MACHINE}, ${pane}, ${`W6@${MACHINE}`}, 'demo', 'builder')`;
  const file = join(install.root, 'syn-board-1.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'assistant', message: { id: 'msg_syn_board', model: 'claude-test-1', role: 'assistant', content: [],
    usage: { input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 6 } } }) + '\n');

  const r = await install.run('usage-stop.mjs', { hook_event_name: 'Stop', session_id: 'syn-board-1', transcript_path: file }, { ...env, HERDR_PANE_ID: pane });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, '');
  assert.equal(r.err, '');
  const [row] = await sql`select * from cb.session_usage where session_id = 'syn-board-1'`;
  assert.ok(row, 'nothing was stored');
  assert.deepEqual([row.machine, row.actor, row.project, row.model], [MACHINE, `W6@${MACHINE}`, 'demo', 'claude-test-1']);
  assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens].map(Number), [3, 40, 500, 6]);
  assert.ok(!`${r.out}${r.err}`.includes(key), 'the key was printed');
  assert.equal(install.fallbacks(), 0);
});
