// #6656: gh pr merge reached through a word gh does not see written: a variable, a splat or args in the slot after gh pr, words
// xargs reads from stdin, or an alias or extension name behind a wrapper the guard does not know. Every role but the lead is
// refused; gh as it is used, and gh as a word other programs take (which gh, apt install gh, grep gh docs), still pass.
// Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
const allowed = (rows: [string, string?][], role: string) => rows.filter(([c, shell]) => ask(c, role, shell).allow).map(([c, shell]) => `${role} ${shell ?? '-'}: ${c}`);

const FILLED: [string, string?][] = [
  // (a) the word after gh pr filled in by the shell
  ['gh pr $X 5', 'bash'], ['gh pr "$X" 5', 'bash'], ['gh pr ${X} 5', 'bash'], ['gh pr "$@"', 'bash'], ['gh pr $*', 'bash'], ['gh -R o/r pr $X 5', 'bash'],
  ['gh pr $x 5', 'powershell'], ['gh pr @a', 'powershell'], ['gh pr @args', 'powershell'], ['gh pr $args', 'powershell'], ['gh pr $($x) 5', 'powershell'],
  ['gh pr $env:S 5', 'powershell'], ['gh pr mrge 5', 'bash'],
  // (b) words from stdin
  ['echo merge 5 | xargs gh pr', 'bash'], ['printf "merge\\n5" | xargs gh pr', 'bash'], ['echo pr merge 5 | xargs gh', 'bash'], ['xargs gh pr < f', 'bash'],
  ['echo -X PUT | xargs gh api repos/o/r/pulls/5/merge', 'bash'], ['echo merge | xargs -I{} gh pr {} 5', 'bash'], ['cat f | xargs -n2 gh pr', 'bash'],
  ['echo merge 5 | parallel gh pr', 'bash'],
  // (c) an alias or extension name where gh is not the command word
  ['caffeinate gh m 5', 'bash'], ['caffeinate -i gh m 5', 'bash'], ['proxychains gh m 5', 'bash'], ['torsocks gh merge 5', 'bash'],
];

test('#6656: a filled-in gh pr subcommand, gh words from stdin, and a gh alias behind an unknown wrapper are refused for every role but the lead', () => {
  const open = NON_LEAD.flatMap((role) => allowed(FILLED, role));
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6656: the lead is not held, and gh as it is used or named as data still passes', () => {
  assert.deepEqual(allowed(FILLED.slice(0, 3), 'lead').length, 3);
  const ok: [string, string?][] = [
    ['gh pr view 5', 'bash'], ['gh pr view $N', 'bash'], ['gh pr checks "$PR" --watch', 'bash'], ['gh pr list', 'bash'], ['gh pr create --fill', 'bash'],
    ['X=1 gh pr view 5', 'bash'], ['gh pr view $n', 'powershell'], ['gh pr comment $n --body x', 'powershell'], ['gh pr update-branch 5', 'bash'],
    ['echo 5 | xargs gh pr view', 'bash'], ['echo 5 | xargs gh issue view', 'bash'], ['echo 5 | xargs -I{} gh pr view {}', 'bash'],
    ['which gh', 'bash'], ['apt install gh -y', 'bash'], ['brew install gh', 'bash'], ['grep gh docs', 'bash'], ['grep -rn gh docs', 'bash'], ['ls gh x', 'bash'],
    ['echo gh merge 5', 'bash'], ['caffeinate gh pr view 5', 'bash'], ['Get-Command gh', 'powershell'],
  ];
  assert.deepEqual(allowed(ok, 'builder').length, ok.length, JSON.stringify(ok.filter(([c, s]) => !ask(c, 'builder', s).allow)));
});

// the code comment said find . -name gh -type f passes; it is refused (find runs what follows -exec, so gh after find is read
// as a command), as on main before #6656: pinned here
test('#6656: find . -name gh -type f stays refused, as before', () => {
  assert.equal(ask('find . -name gh -type f', 'builder', 'bash').allow, false);
});

test('#6656: long runs of gh words, after a data program, a wrapper or xargs, are judged in linear time', () => {
  for (const c of ['ls ' + 'gh '.repeat(40000), 'echo ' + 'gh view '.repeat(20000), 'caffeinate ' + 'gh pr view '.repeat(15000), 'xargs ' + 'gh '.repeat(40000)]) {
    const t = cpuNow();
    ask(c, 'builder', 'bash');
    assert.ok(cpuNow() - t < 3000, `${c.slice(0, 30)}... took ${Math.round(cpuNow() - t)} ms`);
  }
});
