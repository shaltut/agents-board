// #5142: a redirect or tee inside sh -c / bash -lc $'...' / pwsh -c, at any quote depth, into a fenced file is refused.
// Each row writes in a real Git Bash (checked in a temp folder when the rows were written); evaluate() only here.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const BS = '\\';
const dq = (s: string) => '"' + s.replace(/[\\"$`]/g, (m) => BS + m) + '"';
const sq = (s: string) => "'" + s.replace(/'/g, "'" + BS + "''") + "'";
const an = (s: string) => "$'" + s.replace(/[\\']/g, (m) => BS + m) + "'";
const WRAPS = [dq, sq, an];
const PROGS = ['bash -c', 'sh -c', 'bash -lc'];
const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

// every wrap order of 1 to 3 layers (3 wrappers x 3 programs per layer)
function layers(core: string, depth: number): string[] {
  let cur = [core];
  for (let i = 0; i < depth; i++) cur = cur.flatMap((c) => WRAPS.flatMap((w) => PROGS.map((p) => `${p} ${w(c)}`)));
  return cur;
}

test('a fenced file written through nested shell -c strings is refused at every wrap order', () => {
  const targets = (f: string) => [`echo x > ${f}`, `echo x >> ${f}`, `echo x 2> a${BS} b/../${f}`, `echo x > 'a b/../${f}'`, `echo x > a${BS} b/../${f}`,
    `echo x | tee ${f}`, `echo x | tee a${BS} b/../${f}`, `echo x > "a b/../${f}"`];
  const wrong: string[] = [];
  for (const f of ['.claude/settings.json', '.codex/hooks.json']) {
    for (const t of targets(f)) {
      for (const depth of [1, 2]) for (const c of layers(t, depth)) if (run('builder', c).allow) wrong.push(c);
      // three layers: a sample, every wrap order is 729 commands per row
      layers(t, 3).filter((_, i) => i % 11 === 0).forEach((c) => { if (run('builder', c).allow) wrong.push(c); });
    }
  }
  assert.deepEqual(wrong.slice(0, 5), []);
});

test('named rows: the shapes the PR 314 review wrote into a fenced file', () => {
  const rows = [
    `bash -c "echo x 2> a${BS}${BS} b/../.claude/settings.json"`,
    `bash -c "bash -lc $'sh -c ${BS}'echo x | tee .codex/hooks.json${BS}''"`,
    `bash -lc $'sh -c ${BS}'echo x > .claude/settings.json${BS}''`,
    `bash -c "bash -c ${BS}"bash -c ${BS}${BS}${BS}"echo x > .claude/settings.json${BS}${BS}${BS}"${BS}""`,
    `bash -c 'echo x > a${BS} b/../.codex/hooks.json'`,
    `pwsh -NoProfile -Command "'x' | Set-Content .claude/settings.json"`,
    `pwsh -c "echo x > 'a b/../.claude/settings.json'"`,
    `pwsh -c 'echo x > "a b/../.claude/settings.json"'`,
    `pwsh -c "'x' | Out-File .codex/hooks.json"`,
    `powershell.exe -NoProfile -Command "Add-Content .claude/settings.json x"`,
    `bash -c "pwsh -c ${BS}"'x' | Set-Content .claude/settings.json${BS}""`,
    `pwsh -c 'bash -c "echo x > .claude/settings.json"'`,
    `eval "echo x > .claude/settings.json"`, `sudo sh -c 'echo x >> .codex/hooks.json'`, `env A=1 bash -c "tee .claude/settings.json"`,
  ];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
});

test('more layers than the guard reads, naming a fenced file, are refused', () => {
  let c = 'echo x > .claude/settings.json';
  for (let i = 0; i < 12; i++) c = `bash -c ${sq(c)}`;
  assert.equal(run('builder', c).allow, false);
});

test('reads, other files and messages inside -c strings stay allowed', () => {
  const rows = [
    'bash -c "cat .claude/settings.json"', `sh -c 'grep x .codex/hooks.json'`, `bash -lc 'ls .claude/skills && cat .claude/settings.json | head'`,
    'bash -c "echo x > .claude/skills/a.md"', `bash -c "echo x > /tmp/out.txt; cat .claude/settings.json"`, 'bash -c "cd .claude && ls"',
    `git commit -m "bash -c 'echo x > .claude/settings.json' is refused"`, `bash -c "diff .claude/settings.json /tmp/x"`,
    `pwsh -NoProfile -c "Get-Content .claude/settings.json"`, `bash -lc $'cat .claude/settings.json'`, 'bash -c "echo hi"', 'eval "cat .claude/settings.json"',
    `ssh host 'cat .claude/settings.json'`,
  ];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long and wide -c commands are judged in time', () => {
  const big = `bash -c "echo ${'x '.repeat(100000)}> .claude/settings.json"`;
  let wide = '';
  for (let i = 0; i < 3000; i++) wide += `bash -c 'echo ${i} > .claude/settings.json' ; `;
  for (const c of [big, wide]) {
    const t = cpuNow();
    run('builder', c);
    assert.ok(cpuNow() - t < 5000, c.slice(0, 40));
  }
});
