import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts';

const sql = await freshDb();
const runner = postgres(TEST_URL, { connection: { application_name: 'cb-runner/test' } });
after(() => Promise.all([runner.end(), sql.end()]));

test('#6284: a local drain stays visible through beats, exits offline and respects restart and owner pause', async () => {
  const hello = () => runner`select cb.runner_hello('pc', '', '[]')`;
  const status = async () => {
    const [{ jobs, page }] = await sql`select cb.jobs_list()->'runners'->0 as jobs, cb.runner_queue()->'runners'->0 as page`;
    return [jobs.mode, jobs.live, page.mode, page.alive];
  };
  await hello();
  const [{ started }] = await runner`select cb.runner_settings('pc')->>'started_at' as started`;
  await assert.rejects(sql`select cb.runner_drain('pc', ${started}, false)`, /only the runner/);
  await runner`select cb.runner_drain('pc', ${started}, false)`;
  await runner`select cb.runner_beat('pc')`;
  assert.deepEqual(await status(), ['draining', false, 'draining', true]);
  await runner`select cb.runner_drain('pc', ${started}, true)`;
  await runner`select cb.runner_drain('pc', ${started}, false)`;
  await runner`select cb.runner_beat('pc')`;
  assert.deepEqual(await status(), ['on', false, 'on', false]);
  await hello();
  await runner`select cb.runner_drain('pc', ${started}, true)`;
  assert.deepEqual(await status(), ['on', true, 'on', true]);
  await sql`update cb.runners set mode = 'paused' where name = 'pc'`;
  await runner`select cb.runner_drain('pc', (cb.runner_settings('pc')->>'started_at')::timestamptz, true)`;
  assert.deepEqual(await status(), ['paused', false, 'paused', false]);
});
