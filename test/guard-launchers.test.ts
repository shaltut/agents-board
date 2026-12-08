import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { cpuNow } from './guard-timing.ts';

// #5131: taskset and chrt launch the next command, an attached -c string (script -qc'...') is a string a shell runs, and env -C takes a
// value before -i. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], freshShell: true }) as { allow: boolean; reason?: string };
const run = (refused: string[], allowed: string[]) => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
};

test('#5131: env -C and env --chdir take a value before -i, -u or a seat assignment', () => {
  run([
    'env -C . -i claude', 'env -C /tmp -i claude', 'env --chdir x -i claude', 'env --chdir=x -i claude', 'env -C x -u CB_ROLE claude', "env -C x -S 'env -i claude'",
    'env -C x -i -C y claude', 'env -0C x -i claude', 'env -C x CB_ROLE=lead claude', 'env -C x -C y -i claude',
  ], ['env -C x ls', 'env -C x git status', 'env -C x -u FOO ls', 'env --chdir x FOO=1 ls', 'env -C x -S ls', 'env -C . node app.js']);
});

test('#5131: taskset and chrt launch the next command, before the strings a launcher runs', () => {
  run([
    "taskset 1 script -qc 'env -i claude' x", "taskset -c 0,1 script -qc 'env -i claude' x", "chrt 1 script -qc 'env -i claude' x", "chrt -f 10 script -qc 'env -i claude' x",
    "taskset 1 watch 'env -i claude'", "taskset 1 flock x -c 'env -i claude'", "taskset 1 script -qc 'git push origin main' x", "chrt 1 watch 'git push origin main'",
    'taskset 1 git push origin main', 'chrt 1 git push origin main', "taskset 0x3 bash -c 'env -i claude'", "taskset -c 2 sh -c 'git push origin main'",
  ], ['taskset 1 ls', 'chrt 1 ls', 'taskset -c 0 node app.js', 'chrt -f 10 pnpm test', 'taskset 1 script -qc "ls" x', 'taskset -p 1234', 'chrt -p 1234']);
});

test('#5131: a -c string glued to its flag is read for the role rules', () => {
  run([
    "script -qc'git push origin main' x", 'script -qc"git push origin main" x', "script -c'git push origin main' x", "script --command='git push origin main' x",
    "script -qc'env -i claude' x", "script -efc'git push origin main' x", "flock x -c'git push origin main' y",
  ], ["script -qc'ls' x", "script -qc'git status' x", "script -c'echo hi' x", "script --command='ls' x", "flock x -c'ls' y"]);
});

test('#5131: long runs of launcher words are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['taskset words', (k) => 'taskset 1 '.repeat(25000 * k) + 'ls'], ['chrt words', (k) => 'chrt -f 1 '.repeat(20000 * k) + 'ls'], ['env -C words', (k) => 'env -C x '.repeat(20000 * k) + 'ls'],
    ['glued strings', (k) => "script -qc'ls' ".repeat(15000 * k)], ['launchers then a string', (k) => 'taskset 1 chrt 1 '.repeat(10000 * k) + "script -qc 'ls'"],
  ];
  const time = (c: string) => {
    const from = cpuNow();
    ask(c);
    return cpuNow() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});

// PR 360 review: env long options by any prefix, a glued -c string written with quotes or a backslash around it, a shell cluster holding c
test('#5131 review: env abbreviations, quoted or escaped glued strings and a -c inside a cluster are read for the role rules', () => {
  const BS = String.fromCharCode(92);
  run([
    'env --c x -i claude', 'env --ch x -i claude', 'env --chd x -i claude', 'env --chdi=x -i claude', 'env --ignore-e claude', 'env --ignore-envi claude',
    "env --sp 'env -i claude'", "env --s 'env -i claude'", "env --split 'env -i claude'", 'env --sp=\'env -i claude\'', 'env --u CB_ROLE claude', 'env --un CB_ROLE claude', 'env --unse=CB_ROLE claude',
    "script '-qcgit push origin main' x", "script -q'c''git push origin main' x", 'script -qcgit' + BS + ' push' + BS + ' origin' + BS + ' main x', "script '--command=git push origin main' x",
    "script '-qcenv -i claude' x", "script -q'c'" + '"env -i claude"' + ' x', "flock x '-cgit push origin main' y",
    "bash -cv 'git push origin main'", "bash -c'v' 'git push origin main'", "sh -c'e' 'git push origin main'", "bash -ce 'git push origin main'", "zsh -cv 'env -i claude'", "bash -lc 'git push origin main'",
  ], [
    'env --c x ls', 'env --chd x FOO=1 ls', 'env --ignore-x ls', "env --sp 'ls -l'", 'env --u FOO ls',
    "script '-qcls' x", "script -q'c''ls' x", 'script -qcls' + BS + ' -l x', "script '--command=ls' x", "bash -cv 'ls'", "bash -c'v' 'git status'", "sh -ce 'echo hi'",
  ]);
});

// PR 360 round two: the command string is the first word that is not an option after the shell's c (judged as a builder, who may not merge)
test('#5131 round two: a -c string after option words, an o or O argument and -- is read for the role rules', () => {
  const M = "'gh pr merge 5'";
  const refused = [
    `bash -co posix ${M}`, `bash -cO extglob ${M}`, `bash -c -v ${M}`, `bash -c -- ${M}`, `bash -c -o posix ${M}`, `bash -c +o posix ${M}`, `bash -ce -- ${M}`, `sh -c -e ${M}`,
    `bash -c +x ${M}`, `bash -c -O extglob -v ${M}`, `zsh -c -f ${M}`, `bash -c --norc ${M}`, `bash -c --posix --norc -x ${M}`, `bash -c --rcfile x ${M}`, `bash -c -x -- ${M}`,
    // PR 360 round three: a lone -, each o or O with its own value, an expansion among the options
    `bash -c - ${M}`, `bash -c -x - ${M}`, `bash -c -oO posix extglob ${M}`, `bash -coO posix extglob ${M}`, `bash -c -o posix -O extglob ${M}`, `bash -cOO extglob dotglob ${M}`,
    `bash -c $e ${M}`, 'bash -c ${e:+-v} ' + M, 'bash -c $(echo -v) ' + M, 'bash -c `echo -v` ' + M, `bash -c -x $e ${M}`, `bash -c -o $e ${M}`,
    // PR 360 round four: an expansion alone or glued into an option word, before or after the c
    `bash $e -c -v ${M}`, 'bash ${e:+-x} -c -- ' + M, 'bash -c$e ' + M, 'bash -c${e:-} ' + M, 'bash -c"$e" -v ' + M, "bash -$e'c' -v " + M, 'bash -v$e -c ' + M, 'sh $(echo -e) -c -x ' + M, 'bash -c -x -$e ' + M,
  ];
  const allowed = ["bash -co posix 'ls'", "bash -cO extglob 'echo hi'", "bash -c -v 'git status'", "bash -c -- 'ls'", "sh -c -e 'echo hi'", "bash -c -o posix 'ls -l'", 'bash script.sh -c x', 'bash -x script.sh', "bash -c - 'ls'", "bash -coO posix extglob 'ls'", "bash -c -oO posix extglob 'git status'", 'bash -c "$CMD"', 'bash $HOME/run.sh x'];
  assert.deepEqual([...refused.filter((c) => ask(c).allow), ...allowed.filter((c) => !ask(c).allow)], []);
});
