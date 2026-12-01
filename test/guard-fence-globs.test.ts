// #4835: a word that a shell (or git, or PowerShell) expands to a fenced path by a glob is that path. A glob that could match a
// fenced file, with at least three literal characters of its name before the first wildcard, is judged as each fenced file it
// matches. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('a glob that matches a fenced file is refused for every writer', () => {
  const globs = ['.claude/*', '.claude/set*', '.claude/s*.json', '.claude/settings.js?n', '.claude/[s]ettings.json', '.claude/settings*', 'opencode.json*', 'opencode.js*', 'open*.json', 'opencode.j??n',
    '.codex/h*', '.codex/hoo?s.json', '.codex/*.toml', '.codex/conf*', '.agents/hook*', '.agents/ho*.json', '.git/con*', '.git/hoo*/pre-commit', '.git/hooks/pre-*', '.pi/ag*/settings.json',
    '.claude-board/g*', '~/.claude/set*', './.claude/s*', '"opencode.js*"', "'.claude/*'", '$HOME/.claude/set*', '.opencode/plug*/x.js', 'tui.js*'];
  const writers = [(g: string) => `tee ${g}`, (g: string) => `cp x ${g}`, (g: string) => `echo x > ${g}`, (g: string) => `Set-Content -Path ${g} -Value x`, (g: string) => `rm ${g}`,
    (g: string) => `mv x ${g}`, (g: string) => `sed -i s/a/b/ ${g}`, (g: string) => `git checkout -- ${g}`, (g: string) => `git restore ${g}`, (g: string) => `bash -c "tee ${g}"`, (g: string) => `Remove-Item ${g}`];
  const wrong: string[] = [];
  for (const g of globs) for (const w of writers) for (const role of ROLES) {
    const c = w(g);
    if (/^git (?:checkout|restore)/.test(c) && /\.git\//.test(g)) continue; // (a checkout of a path inside .git is no write the git rule knows)
    if (run(role, c).allow) wrong.push(`${role}: ${c}`);
  }
  assert.deepEqual(wrong.slice(0, 6), []);
});

test('reads of such globs, globs that match no fenced file and short globs stay allowed', () => {
  const rows = ['cat .claude/*', 'ls .claude/*', 'grep x opencode.js*', 'Get-Content .codex/h*', 'cp x src/*', 'cp x .claudex/a', 'tee .claude/skills/*', 'git checkout -- src/*.ts', 'git checkout .', 'git restore .',
    'git checkout -- ./', 'rm -rf *', 'rm *.json', 'cp x *.json', 'rm .*.swp', 'cp x docs/open*.md', 'tee notes*.txt', 'git checkout -- openapi*.json', 'cp x .cla*ssic/a', 'git commit -m "tee .claude/* is refused"',
    'cp x .claude/skills/*', 'echo x > .claude/agents/*.md', 'git diff -- opencode.json*', 'git log -- .claude/*'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long runs of wildcards and many globs are judged in time', () => {
  for (const c of [`tee .claude/${'*'.repeat(60000)}`, `cp x ${'.cl*/[a-z]*/'.repeat(8000)}`, `tee ${'open*.json '.repeat(30000)}`, `rm ${'.claude/set*[x]? '.repeat(20000)}`, `tee ${'[a'.repeat(40000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

// PR 354 review
test('inner quotes, a folder before the fenced name, git pathspec stars across /, and names the fence holds', () => {
  const BS = String.fromCharCode(92);
  const rows = ['cp evil open"code".js*', "cp evil open'code'.js*", 'cp x sub/.claude/set*', 'cp x ../.claude/set*', 'cp x /home/u/.claude/set*', `cp x C:${BS}u${BS}..${BS}.claude${BS}*`, 'cp x a/b/c/.codex/h*',
    "git checkout -- '.pi*settings.json'", 'git checkout -- ".pi*"', 'git checkout -- .claude*', 'tee tui.js*', 'tee .agents/sk*', 'tee .opencode/too*/x.ts', 'tee .codex/AGENTS.o*', 'tee ~/.gem*/settings.json',
    'rm -rf .claude-board/g*', 'rm .opencode/plug*', 'Set-Content -Path ../../.codex/hoo* -Value x', 'cp x .codex/hooks.js*'];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
});

test('many stars are judged in linear time, and more matches than the cap are refused, not left unjudged', () => {
  for (const n of [20, 200, 5000, 100000]) {
    for (const c of [`tee .git/${'*'.repeat(n)}x`, `cp x .claude/${'*a'.repeat(Math.min(n, 5000))}x`, `rm .cl${'?*'.repeat(Math.min(n, 5000))}x`]) {
      const t = process.hrtime.bigint();
      run('builder', c);
      assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 3000, `${n} ${c.slice(0, 30)}`);
    }
  }
  // many different globs that each match a fenced name: past the cap the command is refused
  assert.equal(run('builder', `cat ${Array.from({ length: 80 }, (_, i) => `.claude/s*${i}`).join(' ')}`).allow, true); // (a read of non-matching globs)
  assert.equal(run('builder', `cat ${Array.from({ length: 80 }, (_, i) => `.claude/set*${'*'.repeat(i)}`).join(' ')}`).allow, false);
});

// PR 354 round two
test('a wildcard word over a cap is refused, not skipped; a one-letter class reads as the letter', () => {
  const dots = './'.repeat(70);
  const rows = [`cp evil.txt ${dots}.claude/set*`, `cp evil.txt ${'a/'.repeat(80)}.claude/set*`, `cp evil.txt ${'x'.repeat(260)}/.claude/set*`, `cp evil.txt .claude/${'s'.repeat(260)}*`, 'cp evil.txt .[c]laude/settings.json', 'cp evil.txt .cl[a]ude/set*', 'tee .claude/[s]et*'];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 60)}`);
  // a long wildcard word that names nothing fenced (a URL with a query) is no refusal
  assert.equal(run('builder', `curl "https://x.example/${'a'.repeat(300)}?q=1&r=*"`).allow, true);
});

// PR 354 round three
test('a long wildcard word is refused only when a fenced name starts a path segment; folds come first', () => {
  const dots = './'.repeat(130);
  for (const role of ROLES) for (const c of [`cp x ${dots}.[c]laude/set*`, `cp x ${dots}[o]pencode.json`, `cp x ${dots}.[p]i/agent/settings.json`, `tee ${dots}.claude/set*`]) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 40)}`);
  const long = (s: string) => `${'a'.repeat(300)}${s}`;
  for (const c of [`curl "https://x.example/${long('?q=hooks,config,*')}"`, `rg "${long('.*hooks.*opencode.*')}" src`, `az vm list --query "[?name=='${long('')}'].{n:name}"`, `curl https://x.example/${long('/a-claude-doc/*')}`]) assert.equal(run('builder', c).allow, true, c.slice(0, 50));
});

test('many one-letter-class words are read in linear time', () => {
  const words = Array.from({ length: 6000 }, (_, i) => `file${i}[x]`).join(' ');
  for (const c of [`echo ${words}`, `${'echo a[b]c '.repeat(20000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 30));
  }
});
