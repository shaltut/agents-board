// #7230 (split from #7101): bash -c $s is refused, for every role, when the command does not set s to one quoted string (#6935,
// #6946: the guard cannot read what runs). The same holds for an interpreter's code word (node -e, python3 -c, perl -e, ruby -e,
// bun -e), and for a shell or an interpreter xargs starts. (A shell or source given a variable as its script file, bash "$f", is
// not covered here: #4852 pins for f in tests/*.sh; do bash "$f"; done as allowed; the lead rules on it.) A variable set to a quoted string in the command is read as that text; freshShell keeps an unbound
// name as the seat's environment, as #6946 does. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string, freshShell = false) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const merge = 'gh pr ' + 'merge 5';

test('#7230: an unread variable run as an interpreter\'s code, or by a shell xargs starts, is refused', () => {
  const open: string[] = [];
  for (const c of [
    // an interpreter's code word
    'node -e $s', 'node -e "$s"', 'node --eval "$s"', 'node -p "$s"', 'nodejs -e $s', 'node -r ts-node/register -e "$s"',
    'python3 -c $s', 'python3 -c "$s"', 'python -c "$s"', 'python3 -I -c "${s}"', 'python3 -W ignore -c "$s"',
    'perl -e $s', 'perl -ne "$s"', 'perl -E "$s"', 'ruby -e "$s"', 'bun -e "$s"', 'bun --eval "$s"',
    // a shell or interpreter xargs starts
    'xargs sh -c $s', 'echo x | xargs sh -c "$s"', 'xargs -n1 bash -c "$s"', 'xargs -I {} sh -c "$s"', 'xargs -0 node -e "$s"',
    // after another command in the line, and with x=1 before it
    'cd /tmp && node -e "$s"', 'X=1 python3 -c "$s"', 'true; perl -e $s',
    // a node script's execSync of such a command (#7101's rows)
    "node <<'EOF'\nrequire('child_process').execSync(`xargs sh -c ${s}`);\nEOF", "node <<'EOF'\nrequire('child_process').execSync(`node -e ${s}`);\nEOF",
    "node <<'EOF'\nrequire('child_process').execSync(`python3 -c ${s}`);\nEOF",
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // a variable set to a quoted string is that text
  for (const c of [`s='${merge}'; node -e "$s"`, `s='${merge}'; xargs sh -c "$s"`, `s='import os; os.system("${merge}")'; python3 -c "$s"`])
    for (const shell of SHELLS) if (ask(c, 'builder', shell)) open.push(`builder/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7230: literal code, a script, and a set variable stay allowed', () => {
  const shut: string[] = [];
  for (const c of [
    'node -e "console.log(1)"', "python3 -c 'print(1)'", 'perl -ne "print if /x/" a.txt', 'node server.js',
    'source .venv/bin/activate', 'source ~/.bashrc', '. ./env.sh', 'bash ./build.sh "$TARGET"', 'sh -c "echo hi"', 'xargs -n1 echo', "xargs sh -c 'echo $0'",
    "s='console.log(1)'; node -e \"$s\"", "f=./build.sh; bash $f", 'echo "$s" > notes.txt',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // freshShell: an unbound name is the seat's environment, as for bash -c "$s" (#6946)
  for (const c of ['node -e "$SCRIPT"', 'python3 -c "$PY_SNIPPET"', 'source "$VENV/bin/activate"', 'bash "$f"']) if (!ask(c, 'builder', 'bash', true)) shut.push(`fresh: ${c}`);
  for (const c of ['for f in tests/*.sh; do bash "$f" > "$f.out"; done', 'f=x.sh; bash $f > out.log']) for (const fresh of [false, true]) if (!ask(c, 'builder', 'bash', fresh)) shut.push(`script file, fresh ${fresh}: ${c}`);
  // #7238: an unbound name as the script file is the seat's environment in a fresh shell only; where the shell is kept it may have been set earlier, unseen
  if (!ask('source "$f"', 'builder', 'bash', true)) shut.push('script file, fresh true: source "$f"');
  assert.deepEqual(shut, []);
});
