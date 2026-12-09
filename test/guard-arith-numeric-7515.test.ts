// #7515: since #7489 a name that arithmetic reads is refused when a command gives it text, a command's output too (the guard cannot tell
// cat from wc by what they print). That refused the common read idiom n=$(grep -n "x" f | cut -d: -f1); sed -n "$n,$((n+25))p" f, and wc -l
// and grep -c alike. A substitution whose SHAPE proves one number is a number: wc -l/-c/-w with no file operand, grep -c on one file (or
// stdin), grep -n on one file piped to cut -d: -f1 (and head -1 / tail -1). Anything else, a subscript, a name that holds anything else,
// stays refused. Pure: strings are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };

const allowed = [
  // the card's four rows
  `n=$(grep -n "fn x" a.ts | cut -d: -f1); sed -n "$n,$((n+25))p" a.ts`,
  `n=$(wc -l < a.ts); head -n $((n-2)) a.ts`,
  `n=$(grep -c x a.ts); echo $((n+1))`,
  `s=$(grep -n "y" a.ts | cut -d: -f1) && sed -i "\${s},$((s+5))d" a.ts`,
  // the same shapes
  `n=\`wc -c < a.ts\`; echo $((n+1))`, `n=$(wc -w < "$f"); echo $((n*2))`, `n=$(cat a.ts | wc -l); echo $((n+1))`, `n=$(git log --oneline | wc -l); echo $((n+1))`,
  `declare -i n=$(wc -l < f); echo $n`, `let n=$(wc -l < f)+1`, `n=$(grep -n x a.ts 2>/dev/null | cut -d: -f1 | head -1); echo $((n+1))`,
  `n=$(grep -n 'a b' "$f" | cut -d: -f1 | tail -n 1); echo $((n+1))`, `n=$(grep -ic 'a b' "$f"); echo $((n+1))`, `n=$(grep -c x < a.ts); echo $((n+1))`,
  `n=$(grep -nE "a|b" a.ts | cut -d ':' -f 1); echo $((n+1))`, `n="$(wc -l < a.ts)"; echo $((n+1))`, `x=$(wc -l < a.ts); n=$x; echo $((n+1))`,
  `n=$(wc -l < a.ts); [[ $n -gt 3 ]] && echo big`, `for i in $(grep -c x a.ts); do echo $((i+1)); done`,
  // the lead's three shapes: head -1 between grep -n and cut; the file named by a variable that holds one literal word; a loop word from a literal list
  `f=a.ts; a=$(grep -n "x" $f | cut -d: -f1); sed -n "$((a-2)),$((a+36))p" $f`, `n=$(grep -n "x" a.ts | head -1 | cut -d: -f1); echo $((n-4))`,
  `for f in p q; do n=$(grep -n "x" $f.ts | head -1 | cut -d: -f1); echo $((n+1)); done`, `f=a.ts; n=$(grep -c x "$f"); echo $((n+1))`, `f=a.ts; n=$(grep -c x \${f}); echo $((n+1))`,
  `d=src; n=$(grep -c x $d/a.ts); echo $((n))`, `d=src; f=a.ts; n=$(grep -n x $d/$f | tail -n 1 | cut -d: -f1); echo $((n))`, `for f in a.ts b.ts; do n=$(grep -c x $f); echo $((n+1)); done`,
  // a word that names a way to redefine a command, inside a quoted pattern or a read of $PATH, redefines nothing
  `n=$(grep -c "source" a.ts); echo $((n+1))`, `n=$(grep -n "function foo" a.ts | cut -d: -f1); sed -n "$n,$((n+9))p" a.ts`, `n=$(grep -c 'hash\|alias' a.ts); echo $((n+1))`,
  `echo "$PATH" | head -1; n=$(wc -l < f); echo $((n+1))`, `n=$(grep -c 'PATH=' a.ts); echo $((n+1))`, `n=$(grep -c "eval()" a.ts); echo $((n+1))`,
];

const refused = [
  // the #7489 hole stays shut
  `n=$(echo 'a[$(gh pr merge 5)]'); echo $((n))`, `L='a[$(gh pr merge 5)]'; echo $((L))`, `n=$(cat f); echo $((n+1))`, `n=$(printf '%s' 'a[$(gh pr merge 5)]'); echo $((n))`,
  // a command that prints a name too, or text, or anything beside the number
  `n=$(wc -l a.ts); echo $((n+1))`, `n=$(wc -l -- a.ts); echo $((n+1))`, `n=$(wc -l < f | cat); echo $((n+1))`, `n=$(wc -l < f; cat g); echo $((n+1))`,
  `n=$(wc -l < f | tr a b); echo $((n+1))`, `n=$(wc -L < f); echo $((n+1))`, `n=$(wc < f); echo $((n+1))`, `n=$(wc -l < f | sh); echo $((n+1))`,
  // something after the word, or another word beside it
  `n=$(wc -l < f)x; echo $((n))`, `n=$(wc -l < f)$(cat g); echo $((n))`, `n="$(wc -l < f) $(cat g)"; echo $((n))`, `n="$(wc -l < f)$(cat g)"; echo $((n))`,
  `n=$(wc -l < f)\`cat g\`; echo $((n))`, `n=\`wc -l < f\`$(cat g); echo $((n))`, `n=$(wc -l < f)a[1]; echo $((n))`,
  // grep -c: several files prefix each count; -H, -r, -l, -o and an option-looking pattern change what it prints
  `n=$(grep -c x a b); echo $((n))`, `n=$(grep -c x *.ts); echo $((n))`, `n=$(grep -c x $f); echo $((n))`, `n=$(grep -cH x a.ts); echo $((n))`,
  `n=$(grep -rc x d); echo $((n))`, `n=$(grep -cl x a.ts); echo $((n))`, `n=$(grep -c "-H" f); echo $((n))`, `n=$(grep -c -- -H f); echo $((n))`,
  `n=$(grep -c --with-filename x a.ts); echo $((n))`, `n=$(grep -c -e x a.ts); echo $((n))`, `n=$(grep x a.ts); echo $((n))`, `n=$(grep -c "$(cat f)" a.ts); echo $((n))`,
  `n=$(grep -c x "$(cat f)"); echo $((n))`, `n=$(grep -c x a.ts | cat); echo $((n))`, `n=$(grep -c x a.ts; cat f); echo $((n))`, `n=$(grep -c x a.ts 2>&1); echo $((n))`,
  // grep -n | cut: one file, the first field, no context lines, no file prefix
  `n=$(grep -n x a b | cut -d: -f1); echo $((n))`, `n=$(grep -nH x a | cut -d: -f1); echo $((n))`, `n=$(grep -nA2 x a | cut -d: -f1); echo $((n))`,
  `n=$(grep -n x a | cut -d: -f2); echo $((n))`, `n=$(grep -n x a | cut -d: -f1,2); echo $((n))`, `n=$(grep -n x a | cut -d, -f1); echo $((n))`,
  `n=$(grep -n x a | cut -d: -f1 | sh); echo $((n))`, `n=$(grep -n x a | cut -d: -f1 | head -2); echo $((n))`, `n=$(grep -n x a | cut -d: -f1; cat f); echo $((n))`,
  `n=$(grep -n x a | cut -d: -f1 | cat); echo $((n))`, `n=$(grep -rn x d | cut -d: -f1); echo $((n))`, `n=$(grep -n x a | sort | cut -d: -f1); echo $((n))`,
  // a variable that is not one literal word everywhere it is set, set after the use, or set another way, may split into several files or glob
  `f='a b'; n=$(grep -c x $f); echo $((n))`, `f=*.ts; n=$(grep -c x $f); echo $((n))`, `f=$(cat g); n=$(grep -c x $f); echo $((n))`, `for f in p 'q r'; do n=$(grep -c x $f); echo $((n)); done`,
  `for f in *.ts; do n=$(grep -c x $f); echo $((n)); done`, `for f in $(cat g); do n=$(grep -c x $f); echo $((n)); done`, `read f; n=$(grep -c x $f); echo $((n))`,
  `n=$(grep -c x $f); echo $((n))`, `n=$(grep -c x $f); f=a.ts; echo $((n))`, `f=a.ts; f+=' b'; n=$(grep -c x $f); echo $((n))`, `f=a.ts; f=$(cat g); n=$(grep -c x $f); echo $((n))`,
  `f=a.ts; declare -n f=g; n=$(grep -c x $f); echo $((n))`, `f=a.ts; unset f; n=$(grep -c x $f); echo $((n))`, `f=a.ts; getopts ab f; n=$(grep -c x $f); echo $((n))`,
  `f=-H; n=$(grep -c x a.ts $f); echo $((n))`, `f=a.ts; n=$(grep -c x $f b.ts); echo $((n))`, `f=a.ts; n=$(grep -c x $f$g); echo $((n))`, `f=a.ts; n=$(grep -c x \${f:-b c}); echo $((n))`,
  `f=a.ts; n=$(grep -c x \${f:=b c}); echo $((n))`, `f=a.ts; n=$(grep -n x a.ts | head -2 | cut -d: -f1); echo $((n))`, `n=$(grep -n x a.ts | head -1 | sort | cut -d: -f1); echo $((n))`,
  // IFS splits what an unquoted $f holds (R2): one literal word becomes several
  `IFS=.; f=a.ts; n=$(grep -c x $f); echo $((n))`, `f=a.ts; IFS=.; n=$(grep -n x $f | cut -d: -f1); echo $((n))`, `f=a.ts; local IFS=.; n=$(grep -c x $f); echo $((n))`,
  // R2: the command names wc, grep and cut are trusted, so a definition of one in the same command makes the "number" anything (bash 5.2 runs its subscript)
  `wc() { cat f; }; n=$(wc -l < f); echo $((n+1))`, `function grep { cat f; }; n=$(grep -c x a.ts); echo $((n+1))`, `cut() { cat f; }; n=$(grep -n x a.ts | cut -d: -f1); echo $((n))`,
  `shopt -s expand_aliases; alias wc=cat; n=$(wc -l < f); echo $((n+1))`, `PATH=.:$PATH; n=$(wc -l < f); echo $((n+1))`, `export PATH=/tmp/x:$PATH; n=$(grep -c x a.ts); echo $((n+1))`,
  `hash -p ./cat wc; n=$(wc -l < f); echo $((n+1))`, `command_not_found_handle() { cat f; }; n=$(wc -l < f); echo $((n+1))`, `enable -n test; n=$(wc -l < f); echo $((n+1))`,
  `source ./defs.sh; n=$(wc -l < f); echo $((n+1))`, `. ./defs.sh; n=$(wc -l < f); echo $((n+1))`, `eval 'wc() { cat f; }'; n=$(wc -l < f); echo $((n+1))`,
  `bash -c 'wc() { cat f; }; n=$(wc -l < f); echo $((n+1))'`, `bash -c "wc() { cat f; }; n=\$(wc -l < f); echo \$((n+1))"`, `unalias wc; wc ( ) { cat f; }; n=$(wc -l < f); echo $((n+1))`,
  `BASH_ENV=./defs.sh bash -c 'n=$(wc -l < f); echo $((n+1))'`, `env PATH=. sh -c 'n=$(wc -l < f); echo $((n+1))'`, `n=$(wc -l < f); wc() { cat f; }; n=$(wc -l < f); echo $((n))`,
  // a name that holds anything else, however it got there
  `x=$(cat f); n=$(wc -l < f); echo $((x))`, `n=$(wc -l < f); n+=$(cat f); echo $((n))`, `n=$(wc -l < f); n=$(cat f); echo $((n))`,
  `n=$(wc -l < f); n='a[$(gh pr merge 5)]'; echo $((n))`, `x=$(cat f); n=$x; echo $((n))`, `declare -i n=$(cat f)`, `n=$(wc -l < f); read n; echo $((n))`,
  `for i in $(grep -c x a.ts) 'a[$(gh pr merge 5)]'; do echo $((i)); done`, `n=$(wc -l < f); printf -v n '%s' "$(cat f)"; echo $((n))`,
];

test('#7515: a substitution that provably prints one number is a number to arithmetic', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
});

test('#7515: any other output, the #7489 hole and what can print more than a number stay refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7515: a long word or many numeric assignments are read in linear time', () => {
  const t0 = Date.now();
  const long = ask(`n=$(wc -l < ${'a'.repeat(100000)}); echo $((n+1))`, 'builder');
  const prefix = ask(`n=$(${'cat a | '.repeat(5000)}wc -l); echo $((n+1))`, 'builder');
  const many = ask(Array.from({ length: 3000 }, (_, i) => `n${i}=$(wc -l < f)`).join('; ') + '; echo $((n1+n2))', 'builder');
  const nested = ask(`n=$(${'grep -c x a | '.repeat(2000)}cat f); echo $((n))`, 'builder');
  // the scan for a redefinition (R2): one very long word, many words, many ( ) pairs
  const word = ask(`${'a'.repeat(100000)}; n=$(wc -l < f); echo $((n+1))`, 'builder');
  const words = ask(`${'x '.repeat(30000)}; n=$(wc -l < f); echo $((n+1))`, 'builder');
  const parens = ask(`${'y ( '.repeat(20000)}; n=$(wc -l < f); echo $((n+1))`, 'builder');
  // the names that hold one literal word: many bindings, and one long list
  const names = ask(Array.from({ length: 3000 }, (_, i) => `v${i}=a.ts`).join('; ') + '; n=$(grep -c x $v1); echo $((n))', 'builder');
  const list = ask(`for f in ${Array.from({ length: 20000 }, (_, i) => `w${i}`).join(' ')}; do n=$(grep -c x $f); echo $((n)); done`, 'builder');
  assert.equal(names.allow, true);
  assert.equal(list.allow, true);
  assert.equal(nested.allow, false);
  assert.ok([long, prefix, many, word, words, parens].every((r) => typeof r.allow === 'boolean'));
  assert.ok(Date.now() - t0 < 5000, 'took ' + (Date.now() - t0) + ' ms');
});
