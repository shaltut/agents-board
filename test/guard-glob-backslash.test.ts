// #5255: in bash a backslash in a glob word is an escape (\c is c), so .\claude/set* is .claude/set*; PowerShell reads it as a
// separator. A word holding a backslash is judged both ways. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('a backslash before a name character is dropped, not turned into a slash', () => {
  const dots = './'.repeat(130);
  const rows = ['cp evil.txt .\\claude/set*', 'cp evil.txt .\\git/hook*/pre-commit', `cp evil.txt ${dots}.\\claude/set*`, 'tee .\\claude/s*', 'cp x .\\codex/conf*', 'echo x > .\\claude/settings.js?n', 'rm .\\claude/set*', 'cp x .\\[c]laude/set*',
    'cp x open\\code.js*', 'cp x .c\\laude/set*'];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 50)}`);
});

test('ordinary Windows paths with wildcards stay allowed', () => {
  for (const c of ['Get-ChildItem src\\*.ts', 'Copy-Item a.txt build\\out\\*', 'dir C:\\Users\\x\\notes\\*.md', 'cp x .\\build\\*', 'ls .\\src\\app*']) assert.equal(run('builder', c).allow, true, c);
});

// PR 370 round two: a PowerShell seat reads the backslash as a separator only
test('a PowerShell seat keeps ordinary config, agents, codex and opencode folder wildcards; other shells still refuse the escape reading', () => {
  const ps = (c: string) => evaluate({ tool: 'shell', role: 'builder', command: c, shell: 'powershell' } as never);
  for (const c of ['Remove-Item .\\config\\*', 'Remove-Item .\\agents\\*', 'Remove-Item .\\codex\\*', 'Remove-Item .\\opencode\\*', 'Get-ChildItem .\\claude\\set*', 'Copy-Item x .\\build\\*']) assert.equal(ps(c).allow, true, c);
  for (const c of ['Remove-Item .\\config\\*', 'Remove-Item .\\opencode\\*']) assert.equal(run('builder', c).allow, false, `unknown shell: ${c}`);
  assert.equal(evaluate({ tool: 'shell', role: 'builder', command: 'cp evil.txt .\\claude/set*', shell: 'bash' } as never).allow, false);
  assert.equal(ps('Copy-Item evil.txt .\\.claude\\set*').allow, false);
});

test('many backslash words are judged in linear time', () => {
  for (const c of [`ls ${'a\\b*c '.repeat(30000)}`, `ls ${'.\\[x]y '.repeat(30000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 20));
  }
});
