// #7373 (P1, found with evaluate() over the team's scripts before the guard install): since PR 773 (#7206) a script that makes its work folder with
// mktemp -d -p $S and deletes it at the end (cd /; rm -rf $T) is refused for every role, lead included, as "a recursive delete whose target the guard cannot read
// as text". mktemp always makes a new folder, so a variable the same text sets once, as a plain mktemp substitution, names one: deleting it (or a plain path under it)
// is no root and no temp-root delete. Every refused row of #7206 and #7228 stays refused: a variable set any other way or more than once, a substitution with a pipe
// in it, an assignment behind a pipe or in the background, a glob, a .. under it, a name another binding form can set (read, for, printf -v). Loosens what main
// refuses today (the installed guard allows these, Ahmed's go for fixes before the install, Q4317). Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined) =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  // the team script's shape: a plain path S, the folder under it from mktemp -d -p $S, work in it, then cd / and the delete
  'S=/tmp/x; cd /home/u/proj; T=$(mktemp -d -p $S); git archive origin/main apps | tar -x -C $T; cd $T/apps/y; ls; cd /; rm -rf $T',
  'T=$(mktemp -d); cd /; rm -rf $T', 'T=$(mktemp -d -p /tmp/x); cd /tmp; rm -rf "$T"', 'T=$(mktemp -d --tmpdir=/tmp/x); cd /; rm -rf $T', 'T=$(mktemp -d --tmpdir); cd /; rm -rf ${T}',
  'T=$(mktemp -d -t foo.XXXX); cd /; rm -rf $T', 'T=$(mktemp -d /tmp/x.XXXX); cd /; rm -rf $T', 'S=/tmp/x; T=$(mktemp -d "$S/w.XXXX"); cd /; rm -rf $T', 'T=`mktemp -d`; cd /; rm -rf $T',
  'export T=$(mktemp -d); cd /; rm -rf $T', 'local T=$(mktemp -d); cd /; rm -rf $T', 'T="$(mktemp -d -p /tmp/x)"; cd /; rm -rf $T',
  // a plain subfolder behind it
  'T=$(mktemp -d); cd /; rm -rf $T/x', 'T=$(mktemp -d); cd /; rm -rf "$T"/a/b', 'T=$(mktemp -d); cd /; rm -rf ${T}/out.d/', 'T=$(mktemp -d); cd /; rm -rf $T/x $T/y',
  'T=$(mktemp -d) && cd / && rm -rf $T', 'T=$(mktemp -d) || exit 1; cd /; rm -rf $T', 'T=$(mktemp -d)\ncd /\nrm -rf $T',
  // as before
  'T=$(mktemp -d); rm -rf $T', 'rm -rf build', 'cd /tmp/demo-app_x && rm -rf *',
];
const REFUSED = [
  // a name the text does not set from a plain mktemp, or sets another way too
  'cd /; rm -rf $T', 'T=$(echo /tmp); cd /; rm -rf $T', 'T=$(pwd); cd /; rm -rf $T', 'T=$(mktemp -d); T=/tmp; cd /; rm -rf $T', 'T=$(mktemp -d); T=$(echo /); cd /; rm -rf $T',
  'T=$(mktemp -d); read T; cd /; rm -rf $T', 'T=$(mktemp -d); for T in a b; do cd /; rm -rf $T; done', 'T=$(mktemp -d); printf -v T "%s" /tmp; cd /; rm -rf $T', 'T=$(mktemp -d); T+=/..; cd /; rm -rf $T',
  'T=$(mktemp -d); eval "T=/tmp"; cd /; rm -rf $T', 'T=$(mktemp -d); source ./x.sh; cd /; rm -rf $T',
  // R2 on 3105a2d9: forms that bind the name or change what mktemp is
  'T=$(mktemp -d); T[0]=/home; cd /; rm -rf $T', "T=$(mktemp -d); trap 'T=/home' DEBUG; cd /; rm -rf $T", 'mktemp() { echo /home; }; T=$(mktemp -d); cd /; rm -rf $T', 'function mktemp { echo /home; }; T=$(mktemp -d); cd /; rm -rf $T',
  'IFS=/; T=$(mktemp -d); cd /; rm -rf $T', "T=$(mktemp -d); read -rp 'x: ' T; cd /; rm -rf $T", "T=$(mktemp -d); read -d '' T; cd /; rm -rf $T", "T=$(mktemp -d); read -r -n 5 -p 'x' T; cd /; rm -rf $T", "T=$(mktemp -d); mapfile -t T < f; cd /; rm -rf $T",
  'alias mktemp=echo; T=$(mktemp -d); cd /; rm -rf $T', 'PATH=./bin:$PATH; T=$(mktemp -d); cd /; rm -rf $T', 'hash -p ./x mktemp; T=$(mktemp -d); cd /; rm -rf $T', "T=$(mktemp -d); trap 'T=/home' EXIT; cd /; rm -rf $T", 'T=$(mktemp -d); set -- /home; T=$1; cd /; rm -rf $T',
  // R2 on 4d0ebfb8: quoted names bind too
  "T=$(mktemp -d); export 'T=/home'; cd /; rm -rf $T", 'T=$(mktemp -d); declare "T=/home"; cd /; rm -rf $T', "T=$(mktemp -d); local 'T=/home'; cd /; rm -rf $T", "T=$(mktemp -d); readonly 'T=/home'; cd /; rm -rf $T", "T=$(mktemp -d); declare 'T[0]=/home'; cd /; rm -rf $T",
  'T=$(mktemp -d); read -r "T"; cd /; rm -rf $T', "T=$(mktemp -d); printf -v 'T' %s /home; cd /; rm -rf $T", "T=$(mktemp -d); mapfile -t 'T' < f; cd /; rm -rf $T", "'eval' 'T=/home'; T=$(mktemp -d); cd /; rm -rf $T", '"trap" "T=/home" EXIT; T=$(mktemp -d); cd /; rm -rf $T',
  // R2 on 23023274: bash drops a backslash in a word
  'T=$(mktemp -d); export T\\=/home; cd /; rm -rf $T', 'T=$(mktemp -d); declare T\\[0]=/home; cd /; rm -rf $T', 'T=$(mktemp -d); read -r \\T; cd /; rm -rf $T',
  // the lead's rule, to end the rounds: the name may stand only as its one assignment and as $name or ${name}; any other word that is the name leaves it unknown
  'T=$(mktemp -d); export T; cd /; rm -rf $T', 'T=$(mktemp -d); unset T; cd /; rm -rf $T', 'T=$(mktemp -d); : ${T:=/home}; cd /; rm -rf $T',
  'T=$(mktemp -d); echo T; cd /; rm -rf $T', 'T=$(mktemp -d); for T in /home; do cd /; rm -rf $T; done', 'T=$(mktemp -d); (( T = 1 )); cd /; rm -rf $T',
  // mktemp behind a pipe, in a longer substitution or a command list, or the assignment behind a pipe or in the background
  'T=$(mktemp -d | cat); cd /; rm -rf $T', 'T=$(mktemp -d; echo /tmp); cd /; rm -rf $T', 'T=$(mktemp -d && echo /); cd /; rm -rf $T', 'T=$(cat x | mktemp -d); cd /; rm -rf $T',
  'echo | T=$(mktemp -d); cd /; rm -rf $T', 'T=$(mktemp -d) & cd /; rm -rf $T', 'T=$(mktemp -d) | cat; cd /; rm -rf $T',
  // a glob, a .. or the temp root under it
  'T=$(mktemp -d); cd /tmp && rm -rf *', 'T=$(mktemp -d); rm -rf $T/../*', 'T=$(mktemp -d); rm -rf $T/..', 'T=$(mktemp -d); rm -rf $T/x/../../*', 'T=$(mktemp -d); cd /; rm -rf ${T}/*', 'T=$(mktemp -d); rm -rf /tmp/*',
  'T=$(mktemp -d); rm -rf $T /tmp', 'T=$(mktemp -d); cd /tmp; rm -rf $T/../$T', 'T=$(mktemp -d); rm -rf $T/$X',
  // #7206 and #7228's own rows
  'cd /tmp && rm -rf *', 'echo /tmp | xargs rm -rf', 'cd /tmp && find . -mindepth 1 -exec rm -rf {} \\;', 'rm -rf $(echo /tmp)', 'T=$(mktemp -d -p /tmp); cd /tmp; rm -rf *',
];

test('#7373: a variable the text sets once from a plain mktemp names a new folder: deleting it, or a plain path under it, is allowed, for every role and shell', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7373: any other target, and every refused row of #7206 and #7228, stays refused, for every role and shell', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});
