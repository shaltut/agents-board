import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6910: git check-ignore and git check-attr only read the ignore and attribute rules and print a match, so on a fenced path
// (#4345) they are reads, like git ls-files and git log. A write, or a git call that runs a program, stays refused.
const judge = (command: string, shell: 'bash' | 'powershell' = 'bash') => evaluate({ tool: 'shell', command, role: 'builder', shell });

test('#6910: git check-ignore and git check-attr on a fenced path are reads', () => {
  for (const c of [
    'git -C /e/w/pc3 check-ignore -v .agents/hooks.json',
    'git check-ignore -v .claude/settings.json',
    'git check-ignore -v opencode.json 2>&1 | head -1',
    'git check-attr -a .agents/hooks.json',
    'git -C /e/w/dc1 check-attr text .cursor/mcp.json',
    // the card's call, whole
    'for d in /e/w/pc3 /e/w/pc6; do echo "== $d"; ls -la $d/.agents/ 2>&1 | head -5; [ -f $d/.agents/hooks.json ] && cat $d/.agents/hooks.json | head -30; git -C $d check-ignore -v .agents/hooks.json 2>&1 | head -1; done',
    // the reads that already passed
    'git ls-files .agents/hooks.json', 'git log -- .agents/hooks.json',
  ]) assert.equal(judge(c).allow, true, c);
});

test('#6910: a write to a fenced path, or a git call that runs a program, stays refused', () => {
  for (const c of [
    'git add .agents/hooks.json', 'git checkout -- .agents/hooks.json', 'git restore .agents/hooks.json', 'git rm .agents/hooks.json',
    'git check-ignore -v x > .agents/hooks.json', 'git check-ignore -v x | tee .agents/hooks.json', 'git check-ignore -v x >> opencode.json',
    'git check-ignore -v x; echo y > .agents/hooks.json', 'git check-attr -a x | tee .claude/settings.json',
    'git -c alias.x=!sh check-ignore .agents/hooks.json', 'git -c core.hookspath=/x check-ignore .agents/hooks.json',
    'GIT_EXTERNAL_DIFF=x git check-ignore .agents/hooks.json', 'git check-ignore --output=.agents/hooks.json x', 'git check-attr --output=.agents/hooks.json x',
    'git check-ignore-x .agents/hooks.json', 'git config core.hookspath /x', 'git update-index --assume-unchanged .agents/hooks.json',
  ]) assert.equal(judge(c).allow, false, c);
});
