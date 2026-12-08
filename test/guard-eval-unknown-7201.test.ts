// #7201, the lead's ruling: eval's arguments that are not literal text are code the guard cannot read, refused for a role
// without merge rights, as iex is. A command substitution or a backtick is never resolved (eval $(echo bash) -c "..."), except
// two idioms written exactly: eval "$(ssh-agent -s)" and eval "$(direnv hook bash|zsh)", with or without --. A variable stays
// with #6935, which puts in one the command sets to a quoted string, as for iex.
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
    // near the two idioms the ruling keeps, but not them
    'eval $(ssh-agent -s)', 'eval "$(ssh-agent -s -a /tmp/x)"', 'eval "$(direnv hook fish)"', 'eval "$(ssh-agent -s)$(echo bash)"',
    'eval "$(ssh-agent -s)" "$(echo bash)"', 'eval "$(direnv hook bash)" `echo x`', 'eval "$(ssh-agent  -s)"', 'eval "$(ssh-agent -s)"x',
    // variables the command does not set to one quoted string (#6935's rule)
    'eval "$x"', 'eval $x', 'eval ${x}', 'eval "echo $HOME"', 'x=$(cat f); eval "$x"',
    // R1 on 01a12115: a quoted ; ( or | before the substitution, and eval where the text did not find it
    "eval 'true;' $(echo bash) -c hi", "eval '(true)' $(echo bash) -c hi", "eval 'a|b' $(echo bash) -c hi",
    'X=1 eval $(echo bash) -c hi', '"eval" $(echo bash) -c hi', "'eval' $(echo bash) -c hi", 'e\\val $(echo bash) -c hi', 'ev""al $(echo bash) -c hi',
    '\\eval $(echo bash) -c hi', 'if eval $(echo bash) -c hi; then :; fi', 'while eval $(echo bash) -c hi; do break; done',
    'until eval $(echo bash) -c hi; do :; done', 'case x in x) eval $(echo bash) -c hi;; esac', 'coproc eval $(echo bash) -c hi',
    'time -p eval $(echo bash) -c hi', 'command -p eval $(echo bash) -c hi',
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
    // the two idioms the ruling keeps, exactly as written
    'eval "$(ssh-agent -s)"', 'eval "$(direnv hook bash)"', 'eval "$(direnv hook zsh)"', 'eval -- "$(direnv hook bash)"', 'eval -- "$(ssh-agent -s)"',
    'eval "$(ssh-agent -s)" && ssh-add', 'cd app; eval "$(direnv hook zsh)"',
    'git log --grep "use eval here"', 'echo "do not eval $(date)"', 'grep -rn "eval" src', 'printf "%s\\n" eval',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // the lead may run eval of a substitution
  for (const shell of SHELLS) for (const c of ['eval "$(ssh-agent -s)"', 'eval $(echo bash) -c "echo hi"'])
    if (!ask(c, 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: ${c}`);
  // R1 on 1355e2ed: case as an argument opens no case arm
  for (const shell of SHELLS) for (const c of ['echo case eval $(date)', 'printf "%s\\n" case eval `date`'])
    if (!ask(c, 'builder', shell)) shut.push(`builder/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});

// R1 on 1355e2ed: each eval word walked its whole statement, so 16000 eval words took seconds. CPU time, not wall time (a busy
// runner slows both sizes alike), at four times the size: linear work grows about 4x, the quadratic one 16x
test('#7201: many eval words in one statement are judged in linear time', () => {
  const cpu = (c: string) => {
    let best = Infinity;
    for (let k = 0; k < 2; k++) {
      const from = process.cpuUsage();
      ask(c, 'builder', 'bash');
      const used = process.cpuUsage(from);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    return best;
  };
  const slow: string[] = [];
  for (const [name, make] of [
    ['eval words', (k: number) => 'eval a '.repeat(4000 * k) + '$(a)'], ['case then eval words', (k: number) => 'case x in x) ' + 'eval a '.repeat(4000 * k) + '`a`'],
  ] as [string, (k: number) => string][]) {
    const t1 = cpu(make(1)), t4 = cpu(make(4));
    if (t4 >= 200 && t4 / Math.max(t1, 20) > 8) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t4)} ms at four times the size`);
  }
  assert.deepEqual(slow, []);
});
