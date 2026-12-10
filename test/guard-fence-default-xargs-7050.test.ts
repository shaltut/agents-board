// #7050: a fenced path written through a parameter default (echo x > "${g:-.claude/settings.json}") or an xargs
// replacement (echo .claude/settings.json | xargs -I{} cp /tmp/x {}) got past the fence. Found by R2 on PR 606
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') =>
  evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const F = '.claude/settings.json';
const notFenced = (rows: string[]) =>
  rows.map((c) => [c, ask(c)] as const).filter(([, got]) => got.allow || !/^the fence/.test(got.reason ?? '')).map(([c, got]) => `${c} :: ${got.reason}`);

test('#7050: a write whose target is a parameter default naming a fenced path is refused', () => {
  assert.deepEqual(notFenced([
    `echo x > "\${g:-${F}}"`,
    `cp /tmp/x \${g:-${F}}`,
    `echo x >> \${g:=${F}}`,
    `echo x | tee "\${g-${F}}"`,
    `echo x > \${g=${F}}`,
    `sed -i s/a/b/ \${g:+${F}}`,
    `mv /tmp/x "\${g+${F}}"`,
    `dd if=/tmp/x of=\${g:-${F}}`,
    `echo x > \${g:-.claude}/settings.json`,
    `echo x > "\${a:-\${b:-${F}}}"`,
    `echo x > ${'${a:-'.repeat(12)}${F}${'}'.repeat(12)}`,
  ]), []);
});

// R1 on PR 633: the name of the parameter is a word, a digit run, a special parameter or an array element, and each stands for its word
test('#7050: a default on a positional or special parameter, or an array element, is read as its word too', () => {
  assert.deepEqual(notFenced([
    `echo x > "\${1:-${F}}"`,
    `echo x > \${@:-${F}}`,
    `echo x > "\${*:-${F}}"`,
    `echo x >> \${2:=${F}}`,
    `cp /tmp/x \${10:-${F}}`,
    `echo x > \${#:-${F}}`,
    `echo x > \${?:-${F}}`,
    `echo x > \${$:-${F}}`,
    `echo x > \${!:-${F}}`,
    `echo x > \${-:-${F}}`,
    `echo x > \${a[0]:-${F}}`,
    `echo x > "\${a[@]:-${F}}"`,
    `echo x | tee \${1+${F}}`,
    `echo x > "\${a:-\${1:-${F}}}"`,
    // deeper than the passes read (9 or more): the leftover is stripped by the same name, so a digit or special name keeps no fence path hidden
    ...['1', '@', '*', '#', '10', 'a[0]', '?'].flatMap((n) => [9, 12].map((d) => `echo x > ${`\${${n}:-`.repeat(d)}${F}${'}'.repeat(d)}`)),
    `echo x > ${'${1:-${a:-'.repeat(6)}${F}${'}}'.repeat(6)}`,
  ]), []);
});

test('#7050: a default on a positional or special parameter naming an ordinary file stays allowed', () => {
  for (const c of [`echo x > "\${1:-out.txt}"`, `echo x > \${@:-out.txt}`, `cp /tmp/x \${a[0]:-out.txt}`, `echo "\${#:-0}" > out.txt`, `echo \${#a} > out.txt`])
    assert.equal(ask(c).allow, true, c);
});

test('#7050: reading parameter defaults stays linear', () => {
  for (const text of [
    `${'echo "${a:-x}" > o; '.repeat(15000)}cat ${F}`,
    `cat ${F} > ${'${a:-'.repeat(20000)}o${'}'.repeat(20000)}`,
    `echo ${F} | ${'xargs -I{} cat {} | '.repeat(8000)}cat`,
  ]) {
    const t0 = cpuNow();
    ask(text);
    const ms = cpuNow() - t0;
    assert.ok(ms < 2500, `${text.length} chars took ${Math.round(ms)} ms`);
  }
});

test('#7050: an xargs replacement written by a writer, where a fenced path is named, is refused', () => {
  assert.deepEqual(notFenced([
    `echo ${F} | xargs -I{} cp /tmp/x {}`,
    `echo ${F} | xargs -I {} cp /tmp/x {}`,
    `echo ${F} | xargs -I % cp /tmp/x %`,
    `echo ${F} | xargs -i cp /tmp/x {}`,
    `echo ${F} | xargs --replace cp /tmp/x {}`,
    `echo ${F} | xargs --replace=@ mv /tmp/x @`,
    `echo ${F} | xargs -0 -I{} cp /tmp/x {}`,
    `echo ${F} | xargs -I{} sed -i s/a/b/ {}`,
    `echo ${F} | xargs -I{} dd if=/tmp/x of={}`,
    `echo ${F} | xargs -I{} sh -c 'echo x > {}'`,
    `printf '%s\\n' ${F} | xargs -I{} tee {} < /tmp/x`,
  ]), []);
});

test('#7050: reads, ordinary targets and xargs over other files stay allowed', () => {
  const rows = [
    `cat "\${g:-${F}}"`,
    `jq . \${g:-${F}}`,
    'echo x > "${g:-out.txt}"',
    'cp /tmp/x "${OUT:-build/out.txt}"',
    `echo ${F} | xargs -I{} cat {}`,
    `echo ${F} | xargs -I{} grep hooks {}`,
    'ls src | xargs -I{} cp src/{} /tmp/backup/',
    "find docs -name '*.md' | xargs -I{} cp {} /tmp/docs/",
  ];
  assert.deepEqual(rows.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason}`), []);
});
