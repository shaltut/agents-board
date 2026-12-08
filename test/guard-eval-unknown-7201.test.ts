// #7201, the lead's ruling: eval's arguments that are not literal text are code the guard cannot read, refused for a role
// without merge rights, as iex is. A command substitution or a backtick is never resolved: eval $(echo bash) -c "..." and
// eval "$(ssh-agent -s)" alike. A variable stays with #6935, which puts in one the command sets to a quoted string, as for iex.
// Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const merge = 'gh pr ' + 'merge 5';

test('#7201: eval of anything but literal text is refused for a role that cannot merge', () => {
  const open: string[] = [];
  for (const c of [
    // the card's row and its spellings
    'eval $(echo bash) -c "echo hi"', 'eval `echo bash` -c "echo hi"', 'eval $(printf gh) pr view 5', 'eval "$(echo bash) -c hi"',
    'eval "$(cat cmd.txt)"', 'eval "`cat cmd.txt`"', 'eval echo "$(date)"',
    // common idioms, which were allowed before the ruling (the lead still runs them)
    'eval "$(ssh-agent -s)"', 'eval $(ssh-agent -s)', 'eval "$(direnv hook bash)"', 'eval -- "$(direnv hook bash)"',
    // variables the command does not set to one quoted string (#6935's rule)
    'eval "$x"', 'eval $x', 'eval ${x}', 'eval "echo $HOME"', 'x=$(cat f); eval "$x"',
    // where eval stands
    'command eval $(echo bash) -c hi', 'builtin eval $(echo bash) -c hi', 'if true; then eval $(echo bash) -c hi; fi', 'cd /tmp && eval $(echo gh) pr view 5',
    'echo "$(eval $(echo bash) -c hi)"', "bash -c 'eval $(echo bash) -c hi'", 'bash -c "eval \\$(echo bash) -c hi"', 'eval -- $(echo bash) -c hi',
  ]) for (const role of ['builder', 'reviewer', 'qa']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7201: eval of literal text, and eval as a word, stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    "eval 'echo hi'", 'eval echo hi', "eval $'echo hi'", 'eval "echo hi"', "s='ls -la'; eval $s", 's="git status"; eval "$s"',
    'git log --grep "use eval here"', 'echo "do not eval $(date)"', 'grep -rn "eval" src', 'printf "%s\\n" eval',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // the lead may run eval of a substitution
  for (const shell of SHELLS) for (const c of ['eval "$(ssh-agent -s)"', 'eval $(echo bash) -c "echo hi"'])
    if (!ask(c, 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});
