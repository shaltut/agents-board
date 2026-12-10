import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { sized, textLength, withinBudgetOrGrowth, type TimingRow } from './guard-timing.ts';

// #7464: the row comes in the file named by the argument (runTimingRow writes and removes it), not on stdin
const row: TimingRow = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
if (row.kind === 'long') {
  const { longCommandRows } = await import('./guard-long-command-rows.ts');
  const atSize = (kb: number) => {
    const run = longCommandRows(kb).find(([name]) => name === row.name);
    if (!run) throw new Error(`Unknown timing row: ${row.name}`);
    return run[1];
  };
  const full = atSize(200), quarter = atSize(50);
  const big = textLength.get(full), small = textLength.get(quarter);
  assert.ok(big && small && small * 3 <= big, `${row.name}: expected a smaller registered input, got ${small} and ${big}`);
  withinBudgetOrGrowth(row.name, full, quarter, row.base);
} else {
  const run = (input: string | string[]) => {
    const commands = Array.isArray(input) ? input : [input];
    const options = row.branch === undefined ? {} : { protectedBranches: [row.branch] };
    const shell = row.freshBash ? { shell: 'bash', freshShell: true } : {};
    return sized((again: number) => {
      for (const command of commands) evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', ...options, ...shell });
    }, commands.join(''));
  };
  withinBudgetOrGrowth(row.name, run(row.full), run(row.quarter), row.base);
}
