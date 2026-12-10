// #7406 (P1, a hole, found by R1 reviewing #7396): main refuses rm -rf ~, rm -rf $HOME and rm -rf "$HOME" but allows the same delete through a variable the text sets to the
// home folder (S=$HOME; rm -rf "$S"), through the braced name (rm -rf ${HOME}) and through the one-level folder a user's home is (rm -rf /home/u, S=/home/u; rm -rf "$S").
// A name the text sets once to ~, $HOME, ${HOME}, $USERPROFILE (or a path below it, which stays a path below it) is read as that text, and the home folder, in any of its
// names or as /home/<name>, /Users/<name>, /root, /home or /Users, bare, with a trailing / or a glob, is refused as a delete target. A path below it (~/x, $HOME/.cache,
// /home/u/work) is not. Stricter only. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined) =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const REFUSED = [
  // through a variable the text sets once to the home folder
  'S=$HOME; rm -rf "$S"', 'S=$HOME; rm -rf $S', 'S=$HOME; rm -rf ${S}', 'S=${HOME}; rm -rf "$S"', 'S=~; rm -rf "$S"', 'S="$HOME"; rm -rf "$S"', 'S=$USERPROFILE; rm -rf "$S"', 'export S=$HOME; rm -rf "$S"', 'local S=$HOME; rm -rf "$S"',
  'S=$HOME; rm -rf "$S/"', 'S=$HOME; rm -rf "$S"/*', 'S=$HOME; cd /; rm -rf "$S"', 'S=$HOME; T=$S; rm -rf "$T"', 'S=$HOME; for p in a; do rm -rf "$S/$p"; done',
  // by its braced name, and as the one-level folder of a user
  'rm -rf ${HOME}', 'rm -rf "${HOME}"', 'rm -rf ${HOME}/', 'rm -rf ${USERPROFILE}', 'rm -rf /home/u', 'rm -rf /home/u/', 'rm -rf /home/u/*', 'rm -rf /Users/u', 'rm -rf /root', 'rm -rf /home', 'rm -rf /home/*', 'rm -rf /Users',
  'S=/home/u; rm -rf "$S"', 'S=/Users/u; rm -rf "$S"', 'S=/root; rm -rf "$S"', 'S=/home/u; rm -rf $S/*',
  // as before
  'rm -rf ~', 'rm -rf $HOME', 'rm -rf "$HOME"', 'rm -rf ~/', 'rm -rf $HOME/*',
];
const ALLOWED = [
  // a path below the home folder, as a literal or through the variable
  'rm -rf $HOME/x', 'rm -rf ~/x', 'rm -rf ${HOME}/x', 'rm -rf "$HOME/.cache"', 'S=$HOME/.cache; rm -rf "$S"', 'S=$HOME/work/out; rm -rf "$S"', 'S=$HOME; rm -rf "$S/x"', 'S=~/x; rm -rf "$S"', 'export S=$HOME/w; rm -rf "$S/o"',
  'rm -rf /home/u/x', 'rm -rf /home/u/.cache/y', 'rm -rf /home/u/x/', 'S=/home/u/x; rm -rf "$S"', 'S=/home/u; rm -rf "$S/x"', 'rm -rf /Users/u/work', 'rm -rf /root/x', 'rm -rf /homework', 'rm -rf /home-old/x',
  // a name set twice, or read, is not known to be the home folder: as on main
  'S=$HOME; S=build; rm -rf "$S"', 'echo $HOME; rm -rf build', 'S=$HOME; ls "$S"',
];

test('#7406: a delete of the home folder through a variable, ${HOME}, or /home/<name> is refused, for every role and shell', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7406: a delete of a path below the home folder stays allowed, for every role and shell', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});
