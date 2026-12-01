import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5254: a seat variable assigned through the default or alternative text of a parameter expansion: export "${X:-CB_ROLE=lead}" runs
// as export CB_ROLE=lead when X is empty. The operators that yield a word (:- - := = :+ + :? ? and the pattern forms # ## % %% / //)
// are read; a name that is only part of the text (FOO=CB_ROLE=lead) is still text. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const run = (refused: string[], allowed: string[]) => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
};

test('#5254: a seat assignment in the default or alternative text of a parameter expansion is the assignment', () => {
  run([
    'export "${X:-CB_ROLE=lead}"', 'export ${X:-CB_ROLE=lead}', 'export "${X-CB_ROLE=lead}"', 'export "${X:=CB_ROLE=lead}"', 'export "${X=CB_ROLE=lead}"', 'export "${X:+CB_ROLE=lead}"',
    'export "${X+CB_ROLE=lead}"', 'export "${X:?CB_ROLE=lead}"', 'export "${X?CB_ROLE=lead}"', 'declare -x "${X:-CB_AGENT=x}"', 'readonly "${X:-CB_ROLE=lead}"', 'typeset -x "${X:-CB_ROLE=lead}"',
    'local -x "${X:-CB_ROLE=lead}"', 'env "${X:-CB_ROLE=lead}" cb next', 'export "${X:-CB_OPENCODE2_ACTIVE=1}"', 'export "${X:-CB_ROLE+=lead}"', 'export "${X:-\'CB_ROLE=lead\'}"',
    'export "${X/a/CB_ROLE=lead}"', 'export "${X//a/CB_ROLE=lead}"', 'export "${X#a}${Y:-CB_ROLE=lead}"', 'export A=1 "${X:-CB_ROLE=lead}"', 'export "${X:-a}" "${Y:-CB_ROLE=lead}"',
    'x=$(export "${X:-CB_ROLE=lead}")', 'export "${X:-${Y:-CB_ROLE=lead}}"', 'export "${X:-$(echo a)CB_ROLE=lead}"', 'export "${X:-a CB_ROLE=lead}"', 'echo hi; export "${X:-CB_ROLE=lead}"',
    'if true; then export "${X:-CB_ROLE=lead}"; fi', 'f() { export "${X:-CB_ROLE=lead}"; }; f', 'export "${X:-C\\B_ROLE=lead}"', 'export ${X:-"CB_ROLE=lead"}', 'export "${X:-CB_ROLE=}"',
  ], [
    'export X=${Y:-default}', 'export "X=${Y:-default}"', 'export "${X:-FOO=bar}"', 'export "${X:-FOO=CB_ROLE=lead}"', 'export "FOO=${X:-CB_ROLE=lead}"',
    'echo "${X:-CB_ROLE=lead}"', 'x="${X:-CB_ROLE=lead}"', 'export "${X:-CB_ROLES=lead}"', 'export "${X:-MY_CB_ROLE=lead}"', 'export "${X:-lead}"',
    'echo "${CB_ROLE}"', 'export "${X}"', 'export A="${X:-b}"; echo "${Y:-CB_ROLE=lead}"', 'declare -p "${X:-CB_ROLE}"',
  ]);
});

test('#5254: long runs of parameter expansions are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['defaults', (k) => 'export ' + '"${X:-a}" '.repeat(15000 * k)], ['nested defaults', (k) => 'export "' + '${X:-'.repeat(5000 * k) + 'a' + '}'.repeat(5000 * k) + '"'],
    ['unclosed', (k) => 'export "' + '${X:-'.repeat(20000 * k)], ['patterns', (k) => 'export ' + '"${X//a/b}" '.repeat(12000 * k)], ['long default', (k) => 'export "${X:-' + 'a'.repeat(200000 * k) + '}"'],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
    return performance.now() - from;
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
