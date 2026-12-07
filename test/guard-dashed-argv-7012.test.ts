import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7012: git dispatches on argv[0] when its base name is git-<command>, so the words after the program are that
// command's arguments. A force push written that way was allowed. Pure: each string is only asked of the guard.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, shell: 'bash', protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const G = '/usr/bin/git';
const D = 'git-push';

test('#7012: a dashed argv[0] is git and that command, then the rest', () => {
  const refused = [
    `exec -a ${D} git -f origin feat`,
    `exec -cl -a ${D} git -f origin feat`,
    `(exec -a ${D} ${G} -f origin feat)`,
    `bash -c 'exec -a ${D} git -f origin feat'`,
    `${D} -f origin feat`,
    `python3 -c 'import os; os.execv("${G}", ["${D}", "-f", "origin", "feat"])'`,
    `perl -e 'exec {"${G}"} "${D}", "-f", "origin", "feat"'`,
    `python3 -c 'import subprocess; subprocess.run(["${D}", "-f", "origin", "feat"], executable="${G}")'`,
    `exec -a ${D} git origin main`,
    `${D} origin main`,
  ];
  for (const c of refused) assert.equal(ask(c).allow, false, c);
});

test('#7012: a dashed name that is not a refused git command stays allowed', () => {
  const allowed = [
    'exec -a x git status',
    'exec -a git-status git --short',
    'git-status --short',
    `${D} origin feat/x`,
    'echo git-push origin main',
    `python3 -c 'import os; os.execv("${G}", ["git-status", "--short"])'`,
    'exec -a other /usr/bin/git-push -f origin feat',
  ];
  for (const c of allowed) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});
