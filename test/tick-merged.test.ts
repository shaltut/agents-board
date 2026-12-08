import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDb, runCb } from './cb-run.ts';
import { mergedKeys } from '../cli/tick.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
const dir = mkdtempSync(join(tmpdir(), 'cb-tick-merged-'));
const SHA = 'a'.repeat(40);

// #6872: what the CLI tells cb.tick it can skip
test('mergedKeys: the merged PRs of the cache, lower case, newest first, capped; nothing the CLI would ask again', () => {
  const file = join(dir, 'keys.json'), now = Date.now();
  const pr = (state: string, at: number | undefined) => ({ state, head: SHA, mergeable: 'UNKNOWN', ...(at === undefined ? {} : { at }) });
  writeFileSync(file, JSON.stringify({
    'Acme/App#1': pr('MERGED', now - 3000), 'acme/app#2': pr('MERGED', now - 1000), 'acme/app#3': pr('MERGED', now - 2000),
    'acme/app#4': pr('OPEN', now - 1000), 'acme/app#5': pr('CLOSED', now - 1000),
    'acme/app#6': pr('MERGED', undefined), 'acme/app#7': pr('MERGED', now + 60_000), // never stamped, stamped in the future
    'acme/app#8': { state: 'MERGED', head: 'nothex', mergeable: 'UNKNOWN', at: now }, '!acme/bad': { error: 'gh failed', at: now },
  }));
  assert.deepEqual(mergedKeys(file), ['acme/app#2', 'acme/app#3', 'acme/app#1']);
  assert.deepEqual(mergedKeys(file, 2), ['acme/app#2', 'acme/app#3']);
  assert.deepEqual(mergedKeys(join(dir, 'missing.json')), []);
  writeFileSync(file, 'not json');
  assert.deepEqual(mergedKeys(file), []);
});

// the board answers the same with and without the merged list: what it leaves out, the CLI could do nothing with
test('tick: with merged PRs cached the output is the same as on a cold cache, and gh is not asked again', async () => {
  const sql = await freshDb('W7@m', 'W5@m', 'W2@m'); clients.push(sql);
  const URL = 'https://github.com/acme/app/pull/';
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'in progress, merged', status => 'in_progress', assignee => 'W6@m', links => ${sql.json({ pr: URL + '14' })}, actor => 'W6@m')`;
  await sql`select cb.task_add(project => 'demo', title => 'done, merged', status => 'in_progress', assignee => 'W7@m', actor => 'W7@m')`;
  await sql`select cb.task_done('2', 'done', ${sql.json({ pr: URL + '16' })}, 'W7@m')`;
  await sql`select cb.task_add(project => 'demo', title => 'Cross-review #16', status => 'in_progress', labels => '["review"]', assignee => 'W5@m', actor => 'W5@m')`;
  await sql`select cb.task_done('3', 'GO @ aaa1111', ${sql.json({ pr: URL + '16', commit: 'aaa1111' })}, 'W5@m')`;
  await sql`select cb.task_add(project => 'demo', title => 'done, closed unmerged', status => 'in_progress', assignee => 'W2@m', actor => 'W2@m')`;
  await sql`select cb.task_done('4', 'done', ${sql.json({ pr: URL + '17' })}, 'W2@m')`;
  const merged = (n: number) => ({ state: 'MERGED', headRefOid: String(n).repeat(40).slice(0, 40), mergeable: 'UNKNOWN' });
  const gh = join(dir, 'gh.mjs'), asked = join(dir, 'asked.log'), cache = join(dir, 'cache.json');
  const prs = { 14: merged(1), 16: merged(2), 17: { state: 'CLOSED', headRefOid: '3'.repeat(40), mergeable: 'UNKNOWN' } };
  writeFileSync(gh, `import { appendFileSync } from 'node:fs';
    const q = process.argv.find((a) => a.startsWith('query=')), prs = ${JSON.stringify(prs)}, repo = {};
    for (const [, n] of q.matchAll(/p([0-9]+): *pullRequest/g)) { repo['p' + n] = prs[n] ?? null; appendFileSync(${JSON.stringify(asked)}, n + ','); }
    process.stdout.write(JSON.stringify({ data: { repository: repo } }));`);
  const env = { CB_ACTOR: 'orch@test', CB_GH: gh, CB_GH_CACHE: cache, GITHUB_REPO_DEMO: 'acme/app' };
  const cold = runCb(['tick', 'demo'], env);
  assert.equal(cold.code, 0, cold.err);
  assert.match(cold.out, /#1 in_progress but PR #14 merged/);
  assert.match(cold.out, /#4 done but PR #17 closed unmerged/);
  writeFileSync(asked, '');
  const warm = runCb(['tick', 'demo'], env);
  assert.equal(warm.out, cold.out);
  const got = (await import('node:fs')).readFileSync(asked, 'utf8').split(',').filter(Boolean);
  assert.deepEqual(got, [], 'the merged ones are cached for good, the closed one for 5 minutes');
});

// R1 on #6872: a CLI that sends merged to a board whose cb.tick has no such argument (the CLI is installed first) asks again without it
test('tick: a board whose cb.tick has no merged argument is asked again without it', async () => {
  const sql = await freshDb('W7@m', 'W5@m', 'W2@m'); clients.push(sql);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.task_add(project => 'demo', title => 'in progress, merged', status => 'in_progress', assignee => 'W6@m', links => ${sql.json({ pr: 'https://github.com/acme/app/pull/14' })}, actor => 'W6@m')`;
  // the old board: cb.tick takes two arguments
  await sql`drop function if exists cb.tick3`;
  await sql`alter function cb.tick(text, text, jsonb) rename to tick3`;
  await sql`create function cb.tick(project text default null, actor text default null) returns jsonb language sql stable as 'select cb.tick3($1, $2, null)'`;
  const gh = join(dir, 'gh-old.mjs'), cache = join(dir, 'cache-old.json');
  writeFileSync(gh, 'process.stdout.write(JSON.stringify({ data: { repository: { p14: { state: "MERGED", headRefOid: "' + '1'.repeat(40) + '", mergeable: "UNKNOWN" } } } }));');
  writeFileSync(cache, JSON.stringify({ 'acme/app#99': { state: 'MERGED', head: SHA, mergeable: 'UNKNOWN', at: Date.now() } }));
  const r = runCb(['tick', 'demo'], { CB_ACTOR: 'orch@test', CB_GH: gh, CB_GH_CACHE: cache, GITHUB_REPO_DEMO: 'acme/app' });
  // the schema is only applied again at the next setup: put the board back
  await sql`drop function cb.tick(text, text)`;
  await sql`alter function cb.tick3(text, text, jsonb) rename to tick`;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#1 in_progress but PR #14 merged/);
});
