// #7367: P=node; "$P" -e 1 was refused in bash since #6629 (PR 636) and allowed before it (and in PowerShell: the guard-codex #4626 row was red on the Mac runner only,
// where the Codex shim's platform shell is bash). The script-string reader took the quoted program word "$P", a string in a command line that names a script language,
// for a string a script hands to a shell, and judged it alone as $P: an unread variable. A whole quoted variable that is the command word of its line (start, ; & | or a
// newline before it, a blank and a word after) is the program, read by the variable rules; it is no payload. A "$P" in a script's own code stays one. Loosening back to what
// main allowed before #6629, for that one shape. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined, stdin = false) =>
  (evaluate({ tool: 'shell', command, role, shell, stdin, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  'P=node; "$P" -e 1', "P='node'; \"$P\" -e 1", 'P=python3; "$P" -c 1', 'P=node; "$P" --version', 'P=node; "$P" -p 1', 'P=node; "$P" -e "console.log(1)"', 'P=node\n"$P" -e 1',
  'P=node; $P -e 1', 'P=gh; "$P" pr view 5', 'P=git; "$P" status', 'P=node; "$P" x.js',
];
const REFUSED = [
  // the same quoted variable inside a script's own code is a string it hands to a shell, with its own variable unread
  `python3 -c 'import os; os.system("$P")'`, `python3 -c 'import os; os.system("$P" + "x")'`, `python3 -c 'import os; os.system("$P -c ls")'`,
  `node -e 'require("child_process").execSync("$P" + " x")'`, `x=1; python3 -c 'import os; os.system("$P")'`, `perl -e 'system("$P" . " x")'`, `ruby -e 'system("$P" + " x")'`,
  `python3 -c 'import subprocess; subprocess.run(["$P", "x"])'`,
  // a name that is not set to a literal
  'P=$(date); "$P" -e 1', 'P=`date`; "$P" -e 1', 'read P; "$P" -e 1',
];

// the program the variable names is judged as typed: a merge behind it (gh, az, cb, a shell that runs one, a script that runs one) stays refused (the lead, for Ahmed's go Q4322)
const MERGES = [
  'P=gh; "$P" pr merge 5', 'P=gh; "$P" pr merge 5 --squash', "P='gh'; \"$P\" pr merge 5", 'P=az; "$P" repos pr update --id 5 --status completed', 'P=cb; "$P" merge-green --go', 'P=gh; "$P" api -X PUT repos/o/r/pulls/5/merge',
  'P=gh; "$P" workflow run x', 'P=git; "$P" push origin main', 'P=sh; "$P" -c "gh pr merge 5"', 'P=bash; "$P" -c "gh pr merge 5"', 'P=gh; "$P" ??= x',
  `P=node; "$P" -e "require('child_process').execSync('gh pr merge 5')"`, `P=python3; "$P" -c "import os; os.system('gh pr merge 5')"`,
];

test('#7367: P=node; "$P" -e 1 (a quoted variable as the command word, set to a literal) is allowed in bash, with no shell named, and through a Codex stdin', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const stdin of [false, true]) for (const c of ALLOWED) if (!ask(c, role, shell, stdin)) shut.push(`${role}/${shell ?? 'unnamed'}/stdin ${stdin}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7367: a quoted variable in a script\'s own code, or one not set to a literal, is still refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7367: a merge behind the quoted variable (gh, az, cb, a shell or a script that runs one) is still refused to the roles that may not merge', () => {
  const open: string[] = [];
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const shell of SHELLS) for (const c of MERGES) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});
