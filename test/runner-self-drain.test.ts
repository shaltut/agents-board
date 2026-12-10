import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const sql = await freshDb();
const runner = postgres(TEST_URL, { connection: { application_name: 'cb-runner/test' } });
after(() => Promise.all([runner.end(), sql.end()]));

test('#6284: a local drain stays visible through beats, exits offline and respects restart and owner pause', async () => {
  const [{ helloCount }] = await sql`select count(*)::int as "helloCount" from pg_proc where pronamespace = 'cb'::regnamespace and proname = 'runner_hello'`;
  assert.equal(helloCount, 1, 'runner_hello must not leave an overload in shared test databases');
  const hello = async () => (await runner`select cb.runner_hello_receipt('pc', '', '[]', 1, 0, null, '[]')->>'started_at' as started`)[0].started;
  const status = async () => {
    const [{ jobs, page }] = await sql`select cb.jobs_list()->'runners'->0 as jobs, cb.runner_queue()->'runners'->0 as page`;
    return [jobs.mode, jobs.live, page.mode, page.alive];
  };
  const started = await hello();
  const [{ stored, receipt, matches }] = await runner`select started_at::text as stored, ${started}::timestamptz::text as receipt,
    started_at = ${started}::timestamptz as matches from cb.runners where name = 'pc'`;
  assert.equal(matches, true, `receipt ${receipt} does not match registered timestamp ${stored}`);
  await assert.rejects(sql`select cb.runner_drain('pc', ${started}, false)`, /only the runner/);
  await runner`select cb.runner_drain('pc', ${started}, false)`;
  await runner`select cb.runner_beat('pc')`;
  assert.deepEqual(await status(), ['draining', false, 'draining', true]);
  await runner`select cb.runner_drain('pc', ${started}, true)`;
  await runner`select cb.runner_drain('pc', ${started}, false)`;
  await runner`select cb.runner_beat('pc')`;
  assert.deepEqual(await status(), ['on', false, 'on', false]);
  await runner`update cb.runners set started_at = date_trunc('milliseconds', clock_timestamp()) + interval '1 day 123 microseconds' where name = 'pc'`;
  const replacement = await hello();
  const [{ stored: legacyStored, matches: legacyMatches }] = await runner`select started_at::text as stored,
    started_at = ${replacement}::timestamptz as matches from cb.runners where name = 'pc'`;
  assert.equal(legacyMatches, true, `replacement receipt does not match legacy timestamp ${legacyStored}`);
  assert.notEqual(started, replacement);
  await runner`select cb.runner_drain('pc', ${started}, false)`;
  await runner`select cb.runner_drain('pc', ${started}, true)`;
  assert.deepEqual(await status(), ['on', true, 'on', true]);
  await sql`update cb.runners set mode = 'paused' where name = 'pc'`;
  await runner`select cb.runner_drain('pc', ${replacement}, true)`;
  assert.deepEqual(await status(), ['paused', false, 'paused', false]);
});
