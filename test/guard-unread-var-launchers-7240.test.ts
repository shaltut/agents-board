// #7240 (found by R1 on PR 718): an unread variable run as code is refused at a command position (#6946, #7230), and was allowed behind
// a launcher that takes its own arguments (timeout 5 bash -c "$s"), or with its code word glued to the flag (python3 -c"$s"). The wrapped
// command is judged as if it stood at the command position, with the same rule. Stricter only. Pure: strings are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string, freshShell = false) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const merge = 'gh pr ' + 'merge 5';

test('#7240: an unread variable run as code behind a launcher, or glued to the code flag, is refused', () => {
  const open: string[] = [];
  for (const c of [
    'timeout 5 bash -c "$s"', 'timeout 5 node -e "$s"', 'timeout -s KILL 5 sh -c "$s"', 'timeout --signal=KILL 5s bash -c "$s"', 'timeout -k 2 10 python3 -c "$s"',
    'stdbuf -oL sh -c "$s"', 'stdbuf -o0 -e0 bash -c $s', 'nice -n 5 bash -c "$s"', 'nice -5 node -e "$s"', 'ionice -c 2 -n 7 sh -c "$s"',
    'nohup nice bash -c "$s"', 'env -u HOME bash -c "$s"', 'env -i X=1 sh -c "$s"', 'env -S "a b" python3 -c "$s"',
    'setsid -f sh -c "$s"', 'taskset -c 0,1 bash -c "$s"', 'taskset 0x3 sh -c "$s"', 'chrt -f 1 bash -c "$s"', 'flock -n /tmp/l bash -c "$s"', 'time -p sh -c "$s"',
    'find . -exec sh -c "$s" \\;', 'find . -name "*.ts" -exec bash -c "$s" {} +', 'find . -type f -execdir sh -c "$s" \\;', 'find . -ok sh -c "$s" \\;',
    'parallel sh -c "$s" ::: a', 'parallel -j4 bash -c "$s" ::: a b', 'xargs -n1 timeout 5 sh -c "$s"', 'watch -n 5 sh -c "$s"',
    // behind a launcher, after another command, or a prefix assignment
    'cd /tmp && timeout 5 bash -c "$s"', 'X=1 timeout 5 bash -c "$s"', 'true; stdbuf -oL node -e "$s"', 'echo hi | timeout 5 sh -c "$s"',
    // the code word glued to its flag
    'python3 -c"$s"', 'python3 -c$s', 'node -e"$s"', 'perl -e"$s"', 'ruby -e$s', 'bash -c"$s"', 'sh -c$s', 'timeout 5 python3 -c"$s"', 'python3 -I -c"$s"',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // a variable set to one quoted string is that text: its merge is refused
  for (const c of [`s='${merge}'; timeout 5 bash -c "$s"`, `s='${merge}'; stdbuf -oL sh -c "$s"`, `s='${merge}'; find . -exec sh -c "$s" \\;`, `s='import os; os.system("${merge}")'; python3 -c"$s"`, `s='import os; os.system("${merge}")'; timeout 5 python3 -c"$s"`])
    for (const shell of SHELLS) if (ask(c, 'builder', shell)) open.push(`builder/${shell ?? 'unnamed'}: ${c}`);
  // the same hole with no variable: the strings of a script's code are judged behind a launcher too (#6629 read only a bare program or a short wrapper list)
  for (const c of [`timeout 5 python3 -c 'import os; os.system("${merge}")'`, `stdbuf -oL node -e 'require("child_process").execSync("${merge}")'`,
    `nice -n 5 perl -e 'system("${merge}")'`, `find /tmp -exec ruby -e 'system("${merge}")' \\;`, `flock -n /tmp/l python3 -c 'import os; os.system("${merge}")'`])
    for (const shell of SHELLS) if (ask(c, 'builder', shell)) open.push(`builder/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7240: literal code, a script, a set variable and a launcher that starts no shell stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    'timeout 5 bash -c "echo hi"', "timeout 5 node -e 'console.log(1)'", 'timeout 5 bash ./build.sh "$TARGET"', 'timeout 5 echo bash -c "$s"', 'timeout 5 grep sh -c "$s" f',
    'stdbuf -oL echo "$s"', 'nice -n 5 make test', 'env X=1 node server.js', 'find . -name "$s" -print', 'find . -exec echo "$s" \\;',
    'find . -name sh -exec grep -l "$s" {} +', 'parallel echo "$s" ::: a', "s='console.log(1)'; timeout 5 node -e \"$s\"", "s='echo hi'; stdbuf -oL sh -c \"$s\"",
    'python3 -c"print(1)"', "python3 -c'print(1)'", 'node -e"console.log(1)"', 'bash -c"echo hi"',
    // command -v only prints where a name is: a lookup, never a launcher (the lead and R1 on PR 720: guard-pi's command -v pi)
    'command -v pi', 'command -v pi >/dev/null && echo ok', 'nohup command -v pi', 'timeout 5 command -v pi',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // find's own . (its start folder) is no source command: a variable set to one string behind find -exec reads as that text (R1 on PR 720)
  for (const c of [`s='ls'; find . -exec bash -c "$s" \\;`, `s='ls'; find . -type f -exec sh -c "$s" {} +`]) for (const shell of SHELLS) if (!ask(c, 'builder', shell)) shut.push(`builder/${shell ?? 'unnamed'}: ${c}`);
  // freshShell: an unbound name is the seat's environment, as at a command position (#6946)
  for (const c of ['timeout 5 bash -c "$SCRIPT"', 'find /tmp -exec sh -c "$CMD" \\;', 'find . -exec sh -c "$CMD" \\;', 'python3 -c"$PY_SNIPPET"']) if (!ask(c, 'builder', 'bash', true)) shut.push(`fresh: ${c}`);
  // a real source of a file can set any name: an unbound name after it is not the environment's own
  // (a . after if, while, until, !, elif, a backtick or a launcher is a source too: R1 on PR 720)
  for (const c of ['. ./env.sh; bash -c "$S"', 'X=1 . ./env.sh; timeout 5 bash -c "$S"', 'true && . ./env.sh; sh -c "$S"', 'if true; then . ./e.sh; fi; bash -c "$S"',
    'if . ./env.sh; then :; fi; bash -c "$S"', 'while . ./e.sh; do break; done; bash -c "$S"', 'until . ./e.sh; do break; done; bash -c "$S"', '! . ./e.sh; bash -c "$S"',
    'echo `. ./e.sh`; bash -c "$S"', 'setsid . ./e.sh; bash -c "$S"', 'if false; then :; elif . ./e.sh; then :; fi; bash -c "$S"', 'time . ./e.sh; bash -c "$S"',
    // find as the end of an assignment's value is no command: the . after it is a source (R1 on PR 720)
    'x=a\\ find . ./e.sh; bash -c "$S"', 'x=a\\ find -L . ./e.sh; sh -c "$S"', 'y=b x=a\\ find . ./e.sh; bash -c "$S"', 'x=a\\ then find . ./e.sh; bash -c "$S"',
    'x=find . ./env.sh; bash -c "$S"', 'X=find . ./env.sh; sh -c "$S"', 'a=b x=find . ./env.sh; bash -c "$S"', 'x=find -L . ./env.sh; bash -c "$S"', 'x=find; $x . ./env.sh; bash -c "$S"',
    'find . -name x; . ./e.sh; bash -c "$S"', 'find . -exec true \\; ; . ./e.sh; sh -c "$S"', 'nice . ./e.sh; sh -c "$S"', '{ . ./e.sh; }; bash -c "$S"', '( . ./e.sh ); bash -c "$S"'])
    if (ask(c, 'builder', 'bash', true)) shut.push(`source then unbound, fresh: ${c}`);
  assert.deepEqual(shut, []);
});

// R1 on PR 724: bash names are case-sensitive, so a name set in another letter case binds nothing: behind a launcher the read of a variable
// set to one quoted string takes only the same spelling (the same mistake without a launcher is main's #7247). Never looser than main
test('#7240: behind a launcher, a name set in another letter case is not bound', () => {
  const open: string[] = [];
  for (const c of ['s=ls; timeout 5 bash -c "$S"', 's=ls; stdbuf -oL sh -c $S', 's=ls; time perl -e "$S"', 's=ls; nice -n 5 python3 -c "$S"', 's=ls; find . -exec sh -c "$S" \;',
    's=ls; timeout 5 eval "$S"', 's=ls; time $S', 's=ls; nohup $S', 's=ls; env bash -c "$S"', 's=ls; S2=a; timeout 5 bash -c "$S"', 'S=ls; timeout 5 bash -c "$s"'])
    for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
  // the same spelling is still the set text
  for (const c of [`S='echo hi'; timeout 5 bash -c "$S"`, `s='echo hi'; stdbuf -oL sh -c "$s"`]) assert.equal(ask(c, 'builder', 'bash'), true, c);
});
