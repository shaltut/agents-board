// #7383: git merge-base only prints a commit, but it was missing from the git commands that read, so the fence counted it as a git
// call that writes. In a loop that sets p, git merge-base a r/$p then read as a write to a path the loop fills in, and a jq path such
// as .cx[].body in the same text reads as a glob that may reach a protected folder: the fence refused an ordinary command.
// What really writes beside the same words stays refused: a copy to the filled path, git merge and merge-tree, a merge-base that
// runs a program through git's own settings or environment, or one whose output is redirected to the filled path. Pure: commands
// are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const loop = (body: string) => `for p in "$@"; do\n  ${body}\n  x=$(gh pr view "$p" --json comments -q '.cx[].body')\ndone\n`;
const ask = (role: string, command: string, readScript?: () => string) => evaluate({ tool: 'shell', command, role, shell: 'bash', freshShell: true,
  protectedBranches: ['main'], cwd: '/w/p', ...(readScript ? { readScript } : {}) } as never) as { allow: boolean; reason?: string };
const ROLES = ['lead', 'builder'];

test('#7383: git merge-base with a loop variable beside a jq path is not a write to the fence, typed or as script text', () => {
  const shut: string[] = [];
  for (const body of ['mb=$(git merge-base a r/$p)', 'git merge-base --is-ancestor a r/$p && echo y', 'mb=$(git merge-base --fork-point a r/$p)'])
    for (const role of ROLES) {
      const text = loop(body);
      for (const [how, v] of [['typed', ask(role, text)], ['script', ask(role, 'bash x.sh', () => text)]] as const)
        if (!v.allow) shut.push(`${role} ${how}: ${body}: ${String(v.reason).slice(0, 80)}`);
    }
  assert.deepEqual(shut, []);
});

// (#7388: a single-quoted jq filter is no glob, so these rows stand beside a real one)
const globLoop = (body: string) => `for p in "$@"; do\n  ${body}\n  ls .c*\ndone\n`;

test('#7383: what writes beside the same words is still refused by the fence', () => {
  const open: string[] = [];
  for (const body of ['cp x r/$p', 'git merge a r/$p', 'git merge-tree a r/$p', 'mb=$(git -c core.pager=x merge-base a r/$p)',
    'mb=$(GIT_EXTERNAL_DIFF=x git merge-base a r/$p)', 'mb=$(git merge-base a r/$p > r/$p.txt)'])
    for (const role of ROLES) {
      const v = ask(role, globLoop(body));
      if (v.allow || !/fence/.test(String(v.reason))) open.push(`${role}: ${body}: ${v.allow ? 'allowed' : String(v.reason).slice(0, 80)}`);
    }
  assert.deepEqual(open, []);
});
