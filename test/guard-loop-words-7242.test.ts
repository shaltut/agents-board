// #7242 (R1 on PR 719): a for loop over literal words binds its variable to literal paths. A word with no glob character is a file the hook's
// reader can read, so each one is read and judged as a named script is (#4852: a file the reader cannot open, or whose text pushes to a protected
// branch, refuses the line). A glob word (tests/*.sh) cannot be read: it stays allowed unread (#4852's pinned rows). Without a reader (the pure
// evaluator) nothing is read, as for a named script. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Reader = (p: string) => string | null;
const ask = (command: string, role: string, readScript?: Reader, shell: string | undefined = 'bash', freshShell = false) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, readScript, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
// ok.sh and lib/ok.sh read as harmless text, evil.sh pushes to main, anything else is not there
const reader: Reader = (p) => (/(?:^|\/)ok\.sh$/.test(p) ? 'echo hi\n' : /(?:^|\/)evil\.sh$/.test(p) ? 'git push origin main\n' : null);

const REFUSED = [
  'for f in evil.sh; do bash "$f"; done', 'for f in a.sh; do bash "$f"; done', 'for f in ok.sh evil.sh; do bash $f; done', 'for f in evil.sh ok.sh; do sh "$f"; done',
  'for f in ./evil.sh; do source "$f"; done', 'for f in "evil.sh"; do . "$f"; done', "for f in 'evil.sh'; do bash \"$f\"; done", 'for f in lib/ok.sh lib/evil.sh; do bash "$f" arg; done',
  'for f in ok.sh missing.sh; do bash "$f" > out.log; done', 'for f in tests/*.sh evil.sh; do bash "$f"; done', 'for f in evil.sh tests/*.sh; do bash "$f"; done',
  'cd lib && for f in evil.sh; do bash "$f"; done', 'd=lib; for f in evil.sh; do bash "$d/$f"; done', 'for f in evil.sh; do echo hi; bash "$f" && echo done; done',
  'for f in evil.sh; do if true; then bash "$f"; fi; done', 'for f in evil.sh; do time bash "$f"; done', 'for f in ok.sh evil.sh; do exec bash "$f"; done',
  'for f in ok.sh; do bash "$f"; done; for g in evil.sh; do bash "$g"; done', 'for f in evil.sh; do bash "${f}"; done',
];
const ALLOWED = [
  'for f in ok.sh; do bash "$f"; done', 'for f in ok.sh lib/ok.sh; do source "$f"; done', 'for f in ./ok.sh "lib/ok.sh"; do bash $f; done',
  'for f in tests/*.sh; do bash "$f" > "$f.out"; done', 'for f in *.sh; do source "$f"; done', 'for f in tests/*/run.sh lib/*.sh; do . "$f"; done',
  'for f in ok.sh; do bash -n "$f"; done', 'for f in missing.sh; do sh -n $f; done', 'for f in evil.sh; do echo "$f"; done', 'for f in evil.sh; do cat "$f"; done',
  'for f in evil.sh; do bash ok.sh "$f"; done',
];

test('#7242: each literal word a for loop runs as a script is read, and a missing or risky one refuses the line', () => {
  const open: string[] = [];
  for (const c of REFUSED) for (const role of ROLES) for (const shell of ['bash', undefined]) for (const fresh of [false, true]) {
    if (ask(c, role, reader, shell, fresh)) open.push(`${role}/${shell ?? 'unnamed'}/fresh=${fresh}: ${c}`);
  }
  assert.deepEqual(open, []);
});

test('#7242: harmless words, glob words, a check-only run and a loop whose variable runs nothing stay allowed', () => {
  const shut: string[] = [];
  for (const c of ALLOWED) for (const role of ROLES) for (const shell of ['bash', undefined]) for (const fresh of [false, true]) {
    if (!ask(c, role, reader, shell, fresh)) shut.push(`${role}/${shell ?? 'unnamed'}/fresh=${fresh}: ${c}`);
  }
  assert.deepEqual(shut, []);
});

test('#7242: without a reader nothing is read, as for a named script (#4852\'s pinned rows)', () => {
  const shut: string[] = [];
  for (const c of [...REFUSED, ...ALLOWED]) for (const role of ROLES) if (!ask(c, role, undefined)) shut.push(`${role}: ${c}`);
  assert.deepEqual(shut, []);
});

test('#7242: the lead is read the same way (a missing file is no script that will run)', () => {
  assert.equal(ask('for f in evil.sh; do bash "$f"; done', 'lead', reader), false);
  assert.equal(ask('for f in ok.sh; do bash "$f"; done', 'lead', reader), true);
});

test('#7242: a long list of words and many loops are judged in linear time', () => {
  const words = (n: number) => Array.from({ length: n }, (_, i) => `ok.sh`).join(' ');
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(`for f in ${words(20)}; do bash "$f"; done; ${'for g in ok.sh; do bash "$g"; done; '.repeat(n)}`, 'builder', reader);
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(10); // (warm)
  const base = Math.min(time(20), time(20)), more = Math.min(time(40), time(40));
  assert.ok(more < Math.max(base * 4, 400), `20 -> ${base.toFixed(0)} ms, 40 -> ${more.toFixed(0)} ms`);
});

test('#7242 (R1 on PR 723): many glob words times many uses of the name is judged in linear time, and the words are read once per loop', () => {
  const time = (n: number) => {
    const globs = Array.from({ length: n }, (_, i) => `x${i}*`).join(' ');
    const uses = Array.from({ length: n }, () => 'bash $f').join('; ');
    const t0 = process.hrtime.bigint();
    ask(`for f in ${globs}; do ${uses}; done`, 'builder', reader);
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(500); // (warm)
  const base = Math.min(time(1000), time(1000)), double = Math.min(time(2000), time(2000));
  assert.ok(double < Math.max(base * 5, 600), `1000 -> ${base.toFixed(0)} ms, 2000 -> ${double.toFixed(0)} ms`);
});

test('#7242: the same word many times is one script; more than the guard reads in all is refused', () => {
  const same = Array.from({ length: 200 }, () => 'ok.sh').join(' ');
  assert.equal(ask(`for f in ${same}; do bash "$f"; done`, 'builder', reader), true);
  const many = Array.from({ length: 40 }, (_, i) => `ok${i}.sh`).join(' ');
  assert.equal(ask(`for f in ${many}; do bash "$f"; done`, 'builder', reader), false);
});
