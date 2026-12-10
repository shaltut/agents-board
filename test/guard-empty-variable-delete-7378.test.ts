// #7378 (found reviewing #7373): a recursive delete under a variable that may be empty was allowed after cd /: cd /; rm -rf $T/etc with T never set, and T=$(mktemp -d -p
// /nonexistent); cd /; rm -rf $T/home (mktemp fails, T is empty). Each deletes a top-level folder of the machine (/etc, /home). Also T=/home; cd /; rm -rf $T (a literal in a
// variable) and declare -- T=/home. The guard now names the top-level system folders (etc, home, usr, var, bin, sbin, lib, opt, root, boot, dev, proc, sys, srv, mnt, media, run,
// Users, Library, System, Applications, private, Volumes, Windows, ProgramData, Program Files): a literal path that is exactly one of them (or its glob) is refused, and so is a
// variable that may be empty in front of a path that starts with one ($T/etc). A fresh folder from mktemp (#7373) stays allowed bare and with a plain path under it, but not with
// a system folder's name behind it. ${T:?} stops the shell when T is empty, and the environment's own names (HOME, PWD, TMPDIR ...) are never empty. Stricter only.
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined) =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const REFUSED = [
  // the card: an empty variable in front of a system folder
  'cd /; rm -rf $T/etc', 'T=$(mktemp -d -p /nonexistent); cd /; rm -rf $T/home', 'false && T=$(mktemp -d); cd /; rm -rf $T/etc', 'if false; then T=$(mktemp -d); fi; cd /; rm -rf $T/etc',
  'T=$(mktemp -d); unset T; cd /; rm -rf $T/etc', 'rm -rf $T/etc', 'rm -rf "$T/usr/lib"', 'rm -rf ${T}/var', 'rm -rf $X/home/x', 'S=$(pwd); rm -rf $S/etc', 'rm -rf $T/Library', 'rm -rf $T/Users/u',
  // R2 on the draft: a . segment, the default of ${T:-...}, and a link followed through a trailing slash
  'rm -rf $T/./etc', 'rm -rf $T/./home/x', 'rm -rf $T/././usr', 'rm -rf "$T"/./etc', 'rm -rf ${T:-/}etc', 'rm -rf ${T:-/etc}', 'rm -rf ${T-/etc}', 'rm -rf "${T:-/home}/x"', 'rm -rf ${T:=/etc}', 'T=$(mktemp -d); cd /; rm -rf $T/./home',
  'T=$(mktemp -d); ln -s /home $T/h; rm -rf $T/h/', 'T=$(mktemp -d); ln -sfn /etc "$T/e"; rm -rf "$T/e/"', 'ln --symbolic /usr x; rm -rf x/',
  // R2 on 45457fb2: :+ gives its alternate, a name in a default is the path too, and a path under a link's name goes through the link
  'rm -rf ${T:+/etc}', 'rm -rf ${T+/etc}', 'rm -rf "${T:+/home}/x"', 'rm -rf ${T:-$U/etc}', 'rm -rf "${T:-${U}/etc}"', 'rm -rf ${T:-$(echo x)/home}', 'rm -rf ${T:-$U/./usr/lib}',
  'T=$(mktemp -d); ln -s /home $T/h; rm -rf $T/h/x', 'T=$(mktemp -d); ln -s /home $T/h; rm -rf $T/h/*', 'ln -s /etc x; rm -rf x/y', 'T=$(mktemp -d); ln -sfn /usr "$T/l"; rm -rf "$T/l/lib"', 'cd /tmp/w; ln -s /home h; rm -rf ./h/x',
  // a literal in a variable, and the folders themselves
  'T=/home; cd /; rm -rf $T', 'declare -- T=/home; cd /; rm -rf $T', 'T=/etc; rm -rf $T', 'T=/usr; rm -rf "$T"', 'T=/var; cd /; rm -rf ${T}', 'rm -rf /etc', 'rm -rf /usr', 'rm -rf /var', 'rm -rf /etc/', 'rm -rf /etc/*', 'rm -rf /usr/*',
  'rm -rf /bin /usr', 'rm -rf /opt', 'rm -rf /boot', 'rm -rf /Library', 'rm -rf /System', 'rm -rf /dev',
  // a fresh folder from mktemp with a system folder behind it
  'T=$(mktemp -d); cd /; rm -rf $T/home', 'T=$(mktemp -d); rm -rf $T/etc/x', 'T=$(mktemp -d); cd /; rm -rf "$T"/usr',
];
const ALLOWED = [
  // a fresh folder (#7373): bare, and a plain path under it
  'T=$(mktemp -d); cd /; rm -rf $T', 'T=$(mktemp -d); cd /; rm -rf $T/x', 'T=$(mktemp -d); cd /; rm -rf "$T"/a/b', 'T=$(mktemp -d); cd /; rm -rf $T/build $T/dist',
  // stopped by the shell when empty, never empty, or a name that is not a system folder
  'rm -rf $HOME/etc', 'rm -rf "$PWD/usr"', 'rm -rf $TMPDIR/etc', 'rm -rf $T/build', 'rm -rf $OUT/dist', 'rm -rf "$T/x/etc"', 'cd /; rm -rf $T/x', 'rm -rf $T/etcetera',
  // a default that is no system folder, a . segment that hides nothing, a link made and a delete without the slash
  'rm -rf ${T:-/x}', 'rm -rf "${T:-build}/out"', 'rm -rf $T/./build', 'T=$(mktemp -d); ln -s /home $T/h; rm -rf $T/h', 'T=$(mktemp -d); ln -s a b; rm -rf $T', 'ln -s a b; rm -rf build',
  // an alternate or a default that is no system folder; a path that is not under the link's name
  'rm -rf ${T:+build}', 'rm -rf ${T:-$U/build}', 'rm -rf "${T:-${U}/out}"', 'T=$(mktemp -d); ln -s /home $T/h; rm -rf $T/other/x', 'ln -s a b; rm -rf c/d', 'ln -s /home h; rm -rf hx/y',
  // a path below a system folder, or another name
  'rm -rf /usr/local/x', 'rm -rf /var/tmp/x', 'rm -rf /opt/x/y', 'rm -rf /etcetera', 'rm -rf /etc/x', 'rm -rf /dist', 'rm -rf /home/u/x', 'rm -rf build', 'S=/tmp/s; rm -rf "$S/etc"', 'T=/home/u/x; rm -rf $T',
];

test('#7378: a delete of a system folder, or of one behind a variable that may be empty, is refused, for every role and shell', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

// the refusal names the way out (the lead's ruling on 825)
test('#7378: the refusal of a variable that may be empty in front of a system folder says to write ${T:?} in place of $T', () => {
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) {
    const r = evaluate({ tool: 'shell', command: 'cd /; rm -rf $T/etc', role, shell, protectedBranches: ['main'] } as never) as { allow: boolean; reason?: string };
    if (r.allow || !(r.reason ?? '').includes('${T:?}')) bad.push(`${role}/${shell ?? 'unnamed'}`);
  }
  assert.deepEqual(bad, []);
});

// (bash only: with no shell named the text is read as PowerShell too, where ${T:?} is a variable of another name: refused, as before)
test('#7378: ${T:?} in front of a system folder stays allowed in bash: the shell stops when T is empty', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of ['rm -rf "${T:?}/etc"', 'rm -rf "${T:?needs T}/home"', 'rm -rf ${T:?}/usr/lib']) if (!ask(c, role, 'bash')) shut.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7378: a fresh mktemp folder, a variable that cannot be empty, and paths below a system folder stay allowed, for every role and shell', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});
