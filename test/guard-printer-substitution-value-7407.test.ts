// #7407 group 5: bash -lc 'JID=$(echo "$J" | grep -oE "#[0-9]+" | head -1)' was refused as "text fed into a shell". For the program of a shell -c the guard reads a
// $(echo ...) or $(printf ...) as the program itself (bash -c "$(echo ls)": the outer shell fills the text in, and the inner one runs it), and refuses one whose
// words it cannot work out. That holds where the outer shell fills the string in (a double-quoted -c word) and where the substitution is the command. In a SINGLE-quoted
// -c word the outer shell fills in nothing: the substitution is run by the inner shell, and where its output is only a value (the right side of NAME=, or an argument
// of echo or printf) nothing runs it. Those two positions are read as ordinary text now; the command position, any other word, and a double-quoted -c word stay as they were.
// Loosens: R1 or R2 reviews. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const ask = (command: string, role: string) =>
  (evaluate({ tool: 'shell', command, role, shell: 'bash', protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  `bash -lc 'JID=$(echo "$J" | grep -oE "#[0-9]+" | head -1); echo $JID'`, `bash -lc 'n=$(echo "$L" | grep -c .)'`, `bash -lc 'a=$(echo "$J")'`, `bash -c 'a=$(echo $J | grep x)'`,
  `bash -lc 'L=$(cb job 1 2>&1); echo "lines $(echo "$L" | grep -c .)"'`, `bash -lc 'echo "n=$(echo "$K"|wc -l)"'`, `bash -lc 'echo $(echo "$K" | wc -l)'`, `bash -lc 'printf "%s\\n" "$(echo "$K" | head -1)"'`,
  `bash -lc 'export P=$(echo "$K" | head -1); cb tell A@h "p=$P"'`, `bash -lc 'local a=$(echo "$J" | head -1)'`, `sh -c 'a=$(echo "$J")'`,
  `bash -lc 'export H=$(gh pr view 8 --json headRefOid -q .headRefOid); J=$(cb run check --pr 8 2>&1 | tail -1); echo "$J"; JID=$(echo "$J" | grep -oE "#[0-9]+" | head -1); cb tell A@h "head $H, tsc $JID."'`,
  `bash -lc 'for j in 1 2; do l=$(cb job 1 2>&1|head -1); case "$l" in *"passed"*) ;; *) echo "n $(echo "$l"|grep -oE "(a|b) x|failed" | paste -sd" ")" >> out;; esac; done'`,
  `bash -lc 'p=$(kubectl get pods -o name | grep api | head -1); echo "lines $(echo "$L" | grep -c .)"'`,
  `bash -lc 'a=$(echo ok)'`, `bash -lc 'echo "$(echo ok)"'`,
  `bash -lc 'if [ "$(echo "$K" | grep -c .)" = 1 ]; then echo ok; fi'`, `bash -lc '[ "$(echo "$a")" = x ] && echo y'`, `bash -lc 'test "$(echo "$a")" = x'`, `bash -lc 'while [[ "$(echo "$a")" = x ]]; do break; done'`,
  `bash -lc 'cb run test --pr 8 --files $(echo $P | cut -d" " -f1-20) --card 7'`, `bash -lc 'cb tell A@h "p $(echo $fp | wc -w) d $(echo $fd | wc -w)"'`, `bash -lc 'cb log 7 "n $(echo "$K" | wc -l)"'`,
];
// the command position, a double-quoted -c word, a wrapper that runs its argument, and every other word stay refused. (Not listed: a value that a later
// statement of the same program runs or pipes into a shell, as in bash -lc 'a=$X; $a'. Main allows those with a plain $X today, a hole of its own: filed, not part of this.)
// (not here: bash -lc 'a="$(echo "$J")"' -- typed, main refuses a="$(echo "$J")" as an unread variable run as code (psCodeStrings), and since #7422 the -c program is read the same way)
const REFUSED = [
  `bash -lc '$(echo "$X")'`, `bash -lc '$(echo "$X") arg'`, `bash -lc 'a=1; $(echo "$X")'`, `bash -lc 'a=1\n$(echo "$X")'`, `bash -lc 'ls | $(echo "$X")'`, `bash -lc 'ls && $(echo "$X")'`, `bash -lc 'ls || $(echo "$X")'`,
  `bash -lc '(echo x; $(echo "$X"))'`, `bash -lc '{ $(echo "$X"); }'`, `bash -lc 'if true; then $(echo "$X"); fi'`, `bash -lc 'nohup $(echo "$X")'`, `bash -lc 'env $(echo "$X")'`, `bash -lc 'sudo $(echo "$X")'`,
  `bash -lc 'exec $(echo "$X")'`, `bash -lc 'eval $(echo "$X")'`, `bash -lc 'eval "$(echo "$X")"'`, `bash -lc 'time $(echo "$X")'`, `bash -lc 'xargs $(echo "$X")'`, `bash -lc 'timeout 5 $(echo "$X")'`,
  `bash -lc 'x=1 $(echo "$X")'`, `bash -lc 'x=1 y=2 $(echo "$X") z'`, `bash -lc '"$(echo "$X")" a'`, `bash -lc 'ls $(echo "$X")'`, `bash -lc 'cat f $(echo "$X")'`,
  `bash -lc 'git $(echo "$X")'`, `bash -lc 'git push $(echo "$X")'`, `bash -lc 'rm $(echo "$X")'`, `bash -lc 'bash -c $(echo "$X")'`, `bash -lc 'sh -c "$(echo "$X")"'`,
  `bash -c "a=$(echo "$J")"`, `bash -lc "a=$(echo "$J")"`, `bash -c "echo $(echo "$J")"`, `bash -c "$(echo "$X")"`, `bash -c "$(echo ls) $X"`, `bash -lc "JID=$(echo "$J" | grep x)"`,
  `echo "$(echo "$X")" | bash`, `echo "a=$(echo "$X")" | sh`,
  `bash -lc 'echo "$(echo "$X")" | sh'`, `bash -lc 'echo "$(echo "$X")" | bash'`, `bash -lc 'echo "a=$(echo "$X")" | sh'`, `bash -lc 'printf "%s" "$(echo "$X")" | bash'`, `bash -c 'echo "$(echo "$X")" | sh'`, // refused by #7422's reading of -c layers
  `bash -lc '[ x ] && $(echo "$Y")'`, `bash -lc 'if [ x ]; then $(echo "$Y"); fi'`, `bash -lc 'cb run x; $(echo "$Y")'`, `bash -lc 'cb run x | $(echo "$Y")'`, `bash -lc 'test x && $(echo "$Y")'`,
  `bash -lc 'echo x; $(echo "$X")'`, `bash -lc 'echo x\n$(echo "$X")'`, `bash -lc 'a=$(echo "$X") $(echo "$Y")'`, `bash -lc 'echo "$(echo "$X"; $(echo "$Y"))"'`, `bash -lc 'echo "$(echo "$X" | $(echo "$Y"))"'`,
  `bash -lc 'printf "%s" "$(echo "$X")"; $(printf "%s" "$Y")'`, `bash -lc 'a=\`echo "$X"\`; \`echo "$Y"\`'`, `bash -lc '\`echo "$X"\`'`, `bash -lc 'x=\`echo "$X"\` \`echo "$Y"\`'`,
  `bash -lc 'echo a | $(echo "$X")'`, `bash -lc 'echo a |& $(echo "$X")'`, `bash -lc 'echo a;$(echo "$X")'`, `bash -lc 'echo a&$(echo "$X")'`, `bash -lc 'a=$(echo "$X");$(echo "$Y")'`,
  `bash -lc 'echo "a" && b=$(echo "$X") && $(echo "$Y")'`, `bash -lc 'while read l; do $(echo "$l"); done < f'`, `bash -lc 'for i in 1; do a=$(echo "$i"); $(echo "$a"); done'`,
];
test('#7407: a $(echo ...) that is only a value (NAME= or an echo argument) in a single-quoted -c program is read as text, for every role', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of ALLOWED) if (!ask(c, role)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});
test('#7407: a printed substitution in the command position, in a double-quoted -c word or behind a wrapper stays refused, for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of REFUSED) if (ask(c, role)) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});
