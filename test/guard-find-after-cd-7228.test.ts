// #7228 (R2 on PR 705): a find that starts from the current folder (., ./, a/.., or no start path at all) after a cd to a root, the home folder or the temp root
// deletes everything there: cd /tmp && find . -mindepth 1 -exec rm -rf {} \;. The find rule reads the start path as written (. is no root) and PR 705's
// delete rule leaves a find to it, so it passed. The cd the same command makes is read as #7206 reads it (a bare cd, a variable, an unreadable place count as a
// root); the find is refused unless a positive literal name or path test narrows what it deletes (the prefix cleanup), as #7203 reads a find over /tmp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, evaluate } from '../kit/guard/core.mjs';

const SHELLS = ['bash', 'powershell', undefined] as const;
const allowed = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;

const REFUSED = [
  'cd /tmp && find . -mindepth 1 -exec rm -rf {} \\;', 'cd /tmp && find . -mindepth 1 -exec rm -rf {} +', 'cd /tmp && find . -mindepth 1 -delete', 'cd /tmp && find . -delete', 'cd /tmp; find ./ -delete', 'cd /tmp && find -delete',
  'cd /tmp && find -mindepth 1 -exec rm -rf {} +', 'cd / && find . -delete', 'cd ~ && find . -mindepth 1 -delete', 'cd $TMPDIR && find . -delete', 'cd /var/tmp && find ./ -delete', 'cd /private/tmp && find . -delete', 'pushd /tmp && find . -delete',
  'cd /tmp && find . -maxdepth 1 -exec rm -rf {} +', 'cd /tmp && find a/.. -delete', 'cd /tmp/demo-app_x/.. && find . -mindepth 1 -delete', 'cd /tmp && find .. -delete', 'cd "$d" && find . -delete', 'cd; find . -delete', 'cd - && find . -delete',
  '(cd /tmp && find . -delete)', '{ cd /tmp; find . -mindepth 1 -delete; }', 'cd /tmp && find . -not -name keep -delete', "cd /tmp && find . -name '*' -delete", "cd /tmp && find . -mindepth 1 ! -name '.X11-unix' -delete",
  "cd /tmp && find . -maxdepth 0 -name tmp -delete", 'cd /tmp && find . -maxdepth 0 -exec rm -rf {} +', 'cd /tmp && find . -type f -delete', "cd /tmp && find . -name 'a*' -o -mindepth 1 -delete", 'cd /tmp && find . -user u -mmin +180 -delete',
  'cd C:\\ && find . -delete', "ssh vps1 'cd /tmp && find . -mindepth 1 -delete'", 'cd /tmp && ls && find . -delete',

// R2 at d9705461: the current folder as a variable or a substitution, a glob start, .. from a folder whose parent is the temp root, and a find fed to xargs from .
  'cd /tmp && find "$PWD" -mindepth 1 -delete', 'cd /tmp && find $PWD -mindepth 1 -delete', 'cd /tmp && find ${PWD} -delete', 'cd /tmp && find $(pwd) -mindepth 1 -delete', 'cd /tmp && find "$(pwd)" -delete', 'cd /tmp && find * -delete', 'cd /tmp && find .[!.]* * -delete',
  'cd /tmp && find ? -delete', 'cd /tmp && find . -mindepth 1 -print0 | xargs -0 rm -rf', 'cd /tmp && find -mindepth 1 -print0 | xargs -0 rm -rf', 'cd / && find . -print0 | xargs -0 rm -rf', 'cd /tmp/x && find .. -mindepth 1 -delete',
  'cd /tmp/x/y && find ../.. -delete', 'cd /tmp/x && find ../ -exec rm -rf {} +', 'cd ~/a && find .. -mindepth 1 -delete', "cd /tmp && find . -mindepth 1 -print0 | xargs -0 rm -rf; echo 'cd /tmp && find . -delete'",
];
const ALLOWED = [
  // text that only names the shape (echo, printf, grep), a find after a cd to a deeper folder, and a find from the parent of a deeper folder
  "echo 'cd /tmp && find . -delete is refused'", "echo 'cd /tmp && rm -rf * is refused'", 'echo "cd /tmp && find . -mindepth 1 -delete"', "printf '%s\\n' 'cd / && rm -rf *'", "grep -rn 'cd /tmp && find . -delete' docs",
  'cd /tmp/a/b && find .. -mindepth 1 -delete', 'cd /tmp/demo-app_x && find "$PWD" -delete', "cd /tmp && find . -name 'demo-app_*' -print0 | xargs -0 rm -rf", "cd /tmp/demo-app_x && find . -print0 | xargs -0 rm -rf", "cd /tmp && find * -name x -print",
  'cd /tmp/demo-app_x && find . -mindepth 1 -delete', 'cd build && find . -delete', 'cd ~/w/app && find . -name node_modules -prune -exec rm -rf {} +', "cd /tmp && find . -name 'demo-app_*' -delete", "cd /tmp && find . -maxdepth 1 -name 'demo-app_*' -exec rm -rf {} \\;",
  'cd /tmp && find demo-app_x -delete', "cd /tmp && find . -path './demo-app*' -delete", 'cd /tmp && find . -mindepth 1 -print', 'cd /tmp && find . -name x', 'find . -delete', 'find . -name x -exec rm -rf {} +', 'cd /tmp/a && find . -delete', 'cd dist && find . -mindepth 1 -delete',
  "cd /tmp && find . -maxdepth 1 -name 'demo-app_*' -mmin +180 -exec rm -rf {} +", 'cd /tmp && ls . && echo done', 'cd /tmp && find . -mindepth 1 -exec ls {} +', "ssh vps1 'cd /tmp/demo-app_x && find . -mindepth 1 -delete'",
];

test('#7228: a find from the current folder after a cd to a root, the home folder or the temp root deletes everything there: refused', () => {
  for (const c of REFUSED) assert.notEqual(check(c), null, `check must refuse: ${c}`);
});

test('#7228: ... for every role, whichever shell the hook names', () => {
  for (const shell of SHELLS) for (const role of ['builder', 'reviewer', 'lead']) for (const c of REFUSED) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
});

test('#7228: a find after a cd to another folder, a find narrowed to named entries, and a find with no delete stay allowed', () => {
  for (const c of ALLOWED) assert.equal(check(c), null, `check must pass: ${c}`);
  for (const shell of SHELLS) for (const role of ['builder', 'lead']) for (const c of ALLOWED) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
});
