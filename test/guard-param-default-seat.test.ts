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
    // an unquoted brace group in the name part is an expansion too
    'export CB_{ROLE,X}=lead', 'export "CB_"{ROLE,}=lead', 'declare -x CB_{AGENT,X}=1', 'env CB_{ROLE,X}=lead cb next', 'export CB_ROLE{,}=lead', 'export {CB_ROLE,X}=lead', 'export A=1 CB_{ROLE,X}=lead',
    // the accepted cost (lead): an argument that is an expansion is a name the guard cannot read
    'export "${X:-FOO=bar}"', 'export "${X:-FOO=CB_ROLE=lead}"', 'export "${X:-CB_ROLES=lead}"', 'export "${X:-MY_CB_ROLE=lead}"', 'export "${X:-lead}"', 'export "${X}"', 'export $(a)', 'export A=1 $(a)',
    'export <(a)', 'export `a`', 'export ${A:-a}', 'export A=1 `\nB=2 `\nC=3', 'export "$(echo "a; b")"', 'export $(echo })', 'export $(case x in x) echo a;; esac)',
  ], [
    'export X=${Y:-default}', 'export "X=${Y:-default}"', 'export "FOO=${X:-CB_ROLE=lead}"',
    'echo "${X:-CB_ROLE=lead}"', 'x="${X:-CB_ROLE=lead}"',
    'echo "${CB_ROLE}"', 'export A="${X:-b}"; echo "${Y:-CB_ROLE=lead}"', 'declare -p "${X:-CB_ROLE}"',
  ]);
});

// PR 371 check (lead): the quote dissolved around a level keeps PR 329's glued forms refused, and a glued default or expansion in the name
// part of an argument under a set builtin is unknown, so refused (the accepted cost: export "${key}=${value}")
test('#5254: glued forms stay refused; an expansion in the name part of an argument under a set builtin is refused', () => {
  const BT = '`';
  run([
    // PR 329's glued forms (a quote right after the name)
    'export CB_ROLE"$(echo =lead)"', 'export CB_ROLE"${X:-=lead}"', `export CB_ROLE"${BT}echo =lead${BT}"`, 'declare -x CB_ROLE"$(echo =lead)"', 'export CB_AGENT"$(echo =x)"', 'export CB_OPENCODE2_ACTIVE"${X:-=1}"',
    'readonly CB_ROLE"$(echo =lead)"', 'typeset -x CB_ROLE"${X:-=lead}"', 'local -x CB_ROLE"$(echo =lead)"', 'env CB_ROLE"$(echo =lead)" cb next',
    // a glued default or expansion in the name part
    'export "${X:-CB_ROLE}=lead"', 'export "${X:-C}B_ROLE=lead"', 'export "CB_ROLE${X:-=lead}"', 'export CB_"$(echo ROLE=lead)"', 'export "C${X:-B_}ROLE=lead"', 'export "$(echo CB_ROLE)=lead"',
    'declare -x "${X:-CB_AGENT}=x"', 'export "${X}=lead"', 'export "${key}=${value}"', 'export "$(echo A)=1"', 'export "${X:-a}"', 'export "${X}"', 'readonly "${X:-CB_ROLE}=lead"', 'env "${X:-CB_ROLE}=lead" cb next',
    'x=1 export "${X:-CB_ROLE}=lead"', 'echo hi; export CB_"${Y:-ROLE}=lead"', 'export A=1 "${X:-CB_ROLE}=lead"', 'f() { export "${X:-CB_ROLE}=lead"; }; f',
  ], [
    // a literal NAME= with an expanded value stays allowed, and a read or a plain assignment
    'export A="$(date)"', 'export "A=${X}"', 'export A=${X:-b}', 'export A="${X:-b}" B="$(date)"', 'declare -x A="$(date)"', 'readonly A="${X:-1}"', 'x="${X:-b}"', 'x="$(date)"; export A=1',
    // PR 371 round two (lead): a quoted value with a space before an expansion is one word
    'export X="a ${K}"', 'export NODE_OPTIONS="--max-old-space-size=4096 ${NODE_OPTIONS:-}"', 'export LDFLAGS="-L/usr/lib ${LDFLAGS}"', 'export GIT_SSH_COMMAND="ssh -i ${KEY}"', 'env X="a ${K}" ls', 'export X="a $(date) b"', 'export X="a; b ${K}"',
    'declare -x X="a ${K} b"', 'readonly X="a ${K}"', 'export X="${K} a"', 'export X="a ${K}" Y="b ${L}"', '$x = "a $(Get-Date)"', '$env:FOO = "a $(Get-Date)"',
    // a block's braces are no brace group (job 18542: #4669 everyday rows)
    'f() { local CB_ROLE; echo hi; }; f', '{ local CB_ROLE; }', 'if true; then { export A=1; }; fi', 'f() { export A=1; }',
    // a variable or substitution at a command start is not a set builtin: its expansion arguments are not names (job 18504: #4815, #4949)
    'python3 - <<\'EOF\'\n`--dry-run` is read before `--force`\nEOF', 'python3 <<\'EOF\'\n`--dry-run` is read before `--force`\nEOF', 'python -I <<\'EOF\'\n`a` and `b`\nEOF',
    'echo "${X}=lead"', 'echo "${X:-CB_ROLE}=lead"', 'declare -p "${X}"', 'env A="${X}" ls "${Y}"',
  ]);
});

test('#5254: long runs of parameter expansions are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['defaults', (k) => 'export ' + '"${X:-a}" '.repeat(15000 * k)], ['nested defaults', (k) => 'export "' + '${X:-'.repeat(5000 * k) + 'a' + '}'.repeat(5000 * k) + '"'],
    ['unclosed', (k) => 'export "' + '${X:-'.repeat(20000 * k)], ['patterns', (k) => 'export ' + '"${X//a/b}" '.repeat(12000 * k)], ['long default', (k) => 'export "${X:-' + 'a'.repeat(200000 * k) + '}"'],
    ['assignment value, quoted', (k) => 'export X="a ' + '${K} a '.repeat(30000 * k) + '"'], ['assignment value, glued', (k) => 'export X=a' + '${K}a'.repeat(30000 * k)], ['quoted words', (k) => 'echo "a ' + '${K} '.repeat(30000 * k) + '"'],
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
