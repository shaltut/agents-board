import { test } from 'node:test';
import { Session } from 'node:inspector/promises';
import { evaluate } from '../kit/guard/core.mjs';
import { cpuNow } from './guard-timing.ts';

test('measure guard work for the existing heredoc timing fixture', async () => {
  const session = new Session();
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    for (const lines of [10000, 20000, 40000]) {
      const command = `echo "$(cat <<'E'\n` + ':) a) 1)\n'.repeat(lines) + 'E\n)"';
      await session.post('Profiler.takePreciseCoverage');
      const start = cpuNow();
      const result = evaluate({ tool: 'shell', command, role: 'builder', protectedBranches: ['main'] });
      const cpu = cpuNow() - start;
      const { result: scripts } = await session.post('Profiler.takePreciseCoverage');
      const core = scripts.find(s => s.url.endsWith('/kit/guard/core.mjs'))!;
      const work = core.functions.map(f => ({
        name: f.functionName, count: f.ranges.reduce((n, r) => n + r.count, 0),
      })).sort((a, b) => b.count - a.count);
      console.log(JSON.stringify({ lines, allow: result.allow, cpu, total: work.reduce((n, f) => n + f.count, 0), top: work.slice(0, 10) }));
    }
  } finally {
    session.disconnect();
  }
});
