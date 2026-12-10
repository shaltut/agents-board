// #7516: echo "$p: $(grep -c . ids.txt)" was refused as a command $p: with a filled first argument (and, in a script, as merge-green). A . that is an
// argument (grep -c ., ls ., find .) is no source command, but the printed-text reading (REDEFINES_PRINT) took any blank-led . for one and switched off.
// Only a . at a command's start (the text's start, after ; & | ( { ` ) or a newline, after then/do/else/..., a launcher, or an assignment) is a source.
// Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string, script?: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
  ...(script === undefined ? {} : { readScript: (p: string) => (p.endsWith('run.sh') ? script : null) }),
} as never) as { allow: boolean; reason?: string };

const allowed = [
  'echo "$p: $(grep -c . ids.txt)"', 'echo "$p: $(ls . f)"', 'echo "$p: $(find . -name x | wc -l)"', 'echo "$p: $(cd . && pwd)"', 'echo "$p: $(sed -n 1p . f)"',
  'echo "$p: $(grep -c . $S/$p-ids.txt) jobs: $(xargs < $S/$p-ids.txt)"', 'for p in a b; do echo "$p: $(grep -c . $S/$p-ids.txt)"; done',
  // prose or a string that holds ). or !. is no source: the text reading must not turn off for it (the narrowing never adds a refusal)
  'cd /tmp; p=$1\necho "(x). y"; echo "$p $r: width $(wc -l < $S/a-$p.txt) files"', 'cd /tmp; p=$1\n# pins run pure (itest). DB files\necho "$p $r: width $(wc -l < $S/a-$p.txt) files; ran $(grep -cxF -f $S/r-$p.txt $S/a-$p.txt)"',
  'p=$1\necho "wow!. x"; echo "$p $r: $(wc -l < $S/a.txt)"', 'p=$1\necho "(a)."; echo "then. else. do. $p $r: $(wc -l < $S/a.txt)"',
];

const T = 'echo "$p: $(grep -c x f)"';
const refused = [
  // a . that starts a command sources a file that may redefine echo: the line keeps its old reading
  `. ./r.sh; ${T}`, `x=1 . ./r.sh; ${T}`, `if true; then . ./r.sh; fi; ${T}`, `{ . ./r.sh; }; ${T}`, `( . ./r.sh ); ${T}`, `command . ./r.sh; ${T}`,
  `builtin . ./r.sh; ${T}`, `ls && . ./r.sh; ${T}`, `ls | . ./r.sh; ${T}`, `echo "$(. ./r.sh)"; ${T}`, `ls\n. ./r.sh\n${T}`,
  `while true; do . ./r.sh; done; ${T}`, `! . ./r.sh; ${T}`, `time . ./r.sh; ${T}`, `exec . ./r.sh; ${T}`, `.\t./r.sh; ${T}`, `ls; . ./r.sh && ${T}`,
  `FOO=bar BAZ=1 . ./r.sh; ${T}`, `source ./r.sh; ${T}`, `case x in x) . ./r.sh;; esac; ${T}`, `a="x y" . ./r.sh; ${T}`, `a='x y' . ./r.sh; ${T}`,
  `;. ./r.sh; ${T}`, `true;. ./r.sh;${T}`,
];

test('#7516: a . that is an argument in a printed substitution no longer switches the printed-text reading off', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason?.slice(0, 80)}`); }
  // the same line in a script a seat runs
  for (const role of ROLES) for (const c of allowed) { const r = ask('bash run.sh', role, `${c}\n`); if (!r.allow) shut.push(`${role} script: ${c} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
});

test('#7516: a . that starts a command (a source) keeps the old reading', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7516: the . rule reads long text in linear time', () => {
  const rows = [`${'a=1;'.repeat(25000)} ${T}`, `${'a=" '.repeat(20000)} ${T}`, `${'x=1 '.repeat(30000)}${T}`, `${'a="x y" '.repeat(12000)}${T}`, `${' .'.repeat(40000)}\n${T}`];
  for (const c of rows) {
    const t0 = Date.now();
    ask(c, 'builder');
    assert.ok(Date.now() - t0 < 3000, `${c.slice(0, 30)}... took ${Date.now() - t0} ms`);
  }
});
