// #5125: PowerShell takes a comma list of paths, so a fenced name followed by a comma is as much that file as one followed by
// a blank. Rows asked of evaluate() only (nothing is run).
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const FENCED = ['.claude/settings.json', 'opencode.json', '.codex/hooks.json', '.git/config', '.claude-board/guard/core.mjs', '.pi/agent/settings.json', '~/.gemini/settings.json'];

test('a fenced path followed by a comma in a PowerShell list is refused for a write', () => {
  const wrong: string[] = [];
  for (const f of FENCED) {
    for (const c of [`Remove-Item ${f}, x`, `rm ${f},x`, `Set-Content ${f}, x -Value y`, `Remove-Item x, ${f}`, `Remove-Item x,${f},y`,
      `Copy-Item a ${f}, b`, `Move-Item ${f}, x`, `Remove-Item -Path ${f}, x`, `Remove-Item @(${f}, x)`, `del ${f},x`, `(gi ${f}, x).Delete()`,
      `Clear-Content ${f},x`, `Out-File ${f}, x`]) {
      for (const role of ROLES) if (run(role, c).allow) wrong.push(`${role}: ${c}`);
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
});

test('reads of a list that holds a fenced path, and a comma in another word, stay allowed', () => {
  const rows = ['Get-Content .claude/settings.json, x', 'gc .claude/settings.json,x', 'cat .codex/hooks.json, notes.txt', 'Get-Content a, b',
    'Select-String foo .claude/settings.json, x', 'git log -- opencode.json, x', 'Remove-Item a, b', 'rm a,b', 'echo .claude/settings.json, x',
    'git commit -m "ok, .claude/settings.json, done"'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('a long run of commas is judged in time', () => {
  for (const c of [`Remove-Item ${'a,'.repeat(100000)}x`, `Remove-Item ${','.repeat(200000)} .claude/settings.json`, `echo ${'.claude,'.repeat(25000)}`]) {
    const t = cpuNow();
    run('builder', c);
    assert.ok(cpuNow() - t < 5000, c.slice(0, 40));
  }
});
