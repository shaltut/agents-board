import { readFileSync } from 'node:fs';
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
    const options = row.branch === undefined ? {} : { protectedBranches: [row.branch] };
    return sized((again: number) => {
      for (const command of commands) evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', ...options });
    }, commands.join(''));
  };
  withinBudgetOrGrowth(row.name, run(row.full), run(row.quarter), row.base);
}
