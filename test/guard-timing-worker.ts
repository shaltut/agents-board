import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { evaluate } from '../kit/guard/core.mjs';
import { sized, withinBudgetOrGrowth, type TimingRow } from './guard-timing.ts';

const row: TimingRow = JSON.parse(readFileSync(0, 'utf8'));
if (row.kind === 'long') {
  const { longCommandRows } = await import('./guard-long-command-rows.ts');
  const atSize = (kb: number) => {
    const run = longCommandRows(kb).find(([name]) => name === row.name);
    if (!run) throw new Error(`Unknown timing row: ${row.name}`);
    return run[1];
  };
  withinBudgetOrGrowth(row.name, atSize(200), atSize(50), row.base);
} else {
  const run = (input: string | string[]) => {
    const commands = Array.isArray(input) ? input : [input];
    const bytes = Buffer.from(commands.join(''));
    const fullSize = typeof row.full === 'string' ? row.full.length : row.full.join('').length;
    const control = row.name === 'backslashes before a quote, 100 KB' || row.name.startsWith('export "A=1"') || row.name === '#5132 positional words';
    const options = row.branch === undefined ? {} : { protectedBranches: [row.branch] };
    return sized((again: number) => {
      if (control) {
        const digest = createHash('sha256');
        const repeats = Math.ceil(20_000_000_000 * bytes.length / (fullSize * fullSize));
        for (let i = 0; i < repeats; i++) digest.update(bytes);
        digest.digest();
      }
      for (const command of commands) evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', ...options });
    }, commands.join(''));
  };
  withinBudgetOrGrowth(row.name, run(row.full), run(row.quarter), row.base);
}
