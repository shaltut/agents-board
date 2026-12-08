// #7388: the fence reads a word such as .c...[ or .c...* as a glob that may reach .claude, and a single-quoted jq filter
// ('.comments[].body') was read that way too, though the shell never globs it and jq writes no file. Beside a write target the shell
// fills in (a loop variable given to git merge-base or git fetch), the text was refused as a write to the fence. A single-quoted filter
// of jq, or of gh's --jq or -q, each at a command position, is now data to the fence. What still reaches .claude stays refused: the
// filter unquoted or double-quoted, any other argument, a nested shell program, and a jq or gh whose output goes into the fence.
// Pure: commands are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, sized, withinBudgetOrGrowth } from './guard-timing.ts';

const ask = (role: string, command: string, readScript?: () => string) => evaluate({ tool: 'shell', command, role, shell: 'bash', freshShell: true,
  protectedBranches: ['main'], cwd: '/w/p', ...(readScript ? { readScript } : {}) } as never) as { allow: boolean; reason?: string };
const ROLES = ['lead', 'builder'];
const loop = (body: string, filter = "-q '.cx[].body'") => `for p in "$@"; do\n  ${body}\n  x=$(gh pr view "$p" --json comments ${filter})\ndone\n`;
const FETCH = 'git fetch -q origin "pull/$p/head:refs/qa/$p"';

test('#7388: a single-quoted jq filter beside a write the loop fills in is not a write to the fence, typed or as script text', () => {
  const shut: string[] = [];
  for (const text of [loop('mb=$(git merge-base a r/$p)'), loop(`${FETCH} || continue`), loop(FETCH, "--jq '.cx[].body'"),
    `for p in "$@"; do\n  ${FETCH}\n  jq -r '.cx[].body' f.json\ndone\n`, `for p in "$@"; do\n  ${FETCH}\n  n=$(jq '.counts[0]' f.json)\ndone\n`])
    for (const role of ROLES)
      for (const [how, v] of [['typed', ask(role, text)], ['script', ask(role, 'bash x.sh', () => text)]] as const)
        if (!v.allow) shut.push(`${role} ${how}: ${JSON.stringify(text)}: ${String(v.reason).slice(0, 60)}`);
  assert.deepEqual(shut, []);
});

test('#7388: a glob that may reach .claude is still refused unquoted, double-quoted, as another argument, nested, or written to', () => {
  const open: string[] = [];
  for (const text of [
    loop(FETCH, '-q .cx[].body'), loop(FETCH, '-q ".cx[].$x"'), `for p in "$@"; do\n  ${FETCH}\n  echo '.cx[].body'\ndone\n`,
    "cp jq '.claude/settings.json'", "cp x '.c*/settings.json'", 'cp x .c*/settings.json', "bash -c 'cp x .c*/settings.json'",
    "eval 'cp x .c*/settings.json'", "echo 'cp x .c*/settings.json' | sh", "x='.c*'; cp a $x/settings.json", "trap 'cp x .c*/settings.json' EXIT",
    "xargs sh -c 'cp x .c*/settings.json'", "gh pr view 1 -q '.x' > .claude/settings.json", "jq '.' a.json > .claude/settings.json",
    "jq '.' a.json | tee .c*/settings.json", "gh api x --jq '.a' ; cp b .c*/settings.json", "jq '.' '.c*/settings.json' > .c*/settings.json",
    // jq or gh made another program in the same command, and a filter joined to an expansion (lead, on the card)
    "jq() { cp x \"$1\"; }; jq '.claude/settings.json'", "function jq { cp a \"$1\"; }\njq '.claude/settings.json'", "alias jq='cp x'; jq '.c*/settings.json'",
    "gh() { cp x \"$3\"; }; gh x -q '.claude/settings.json'", "hash -p /bin/cp jq; jq '.claude/settings.json'",
    `for p in "$@"; do\n  ${FETCH}\n  jq '.cx[]'"$x" f\ndone\n`, `for p in "$@"; do\n  ${FETCH}\n  jq "$x"'.cx[]' f\ndone\n`,
  ]) for (const role of ROLES) {
    const v = ask(role, text);
    if (v.allow || !/fence/.test(String(v.reason))) open.push(`${role}: ${JSON.stringify(text)}: ${v.allow ? 'allowed' : String(v.reason).slice(0, 60)}`);
  }
  assert.deepEqual(open, []);
});

test('#7388: a long command of many jq and gh calls, assignments and quoted words is read in linear time', () => {
  // each command position tries the filter's pattern once: many gh calls whose -q comes late or never, assignment runs and long
  // single-quoted filters on one line (200 KB against 50 KB), beside a .c...[ word so the fence reads the text
  const unit = "a=b c=d gh x \"y z\" w ; gh p q r s ; jq -r -c '.cx[].v' f ; e=f=g=h ; ";
  const line = (kb: number) => `cp x r/$p ; ${unit.repeat(Math.ceil((kb * 1000) / unit.length))}`;
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: text + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'] } as never), text);
  withinBudgetOrGrowth('#7388 many jq and gh calls', run(line(200)), run(line(50)), machineBudget());
});
