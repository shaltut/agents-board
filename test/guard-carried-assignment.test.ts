import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6959: a setter (export, declare, typeset, local, readonly, env before its command) given a word that holds an expansion
// and no = of its own takes what the expansion gives as assignments: x="CB_ROLE=lead"; export $x sets CB_ROLE. The guard
// cannot read it, so it fails closed for every role. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

test('#6959: an assignment carried whole in an expansion is refused', () => {
  const refused = [
    'x="CB_ROLE=lead"; export $x', 'export "$x"', 'export ${x}', 'declare -x $x', 'typeset $x', 'local $x', 'readonly "${x}"', 'export A=1 $x',
    'export $(echo CB_ROLE=lead)', 'export `echo CB_ROLE=lead`', 'export $(grep -v x f | xargs)',
    'x="CB_ROLE=lead"; env $x claude', 'env "$x" claude', 'env ${x} claude', 'env -u A $x claude', 'env A=1 $x claude', 'sudo env $x claude', 'env $(echo CB_ROLE=lead) claude',
    'env $x', 'env "$x" "$y"', 'bash -c \'env "$@"\' x $x claude',
    // R2 on PR 563: two parameters and no letters
    'R=CB_; S=ROLE; export -n $R$S', 'export -n ${R}${S}', 'declare +x "$R$S"',
    // the #5161 rows that used a lone expansion after export as a harmless first statement (they now name it: export A=$(a))
    'export $(a); echo "CB_ROLE=x"', 'export ${A:-a}; echo "CB_ROLE=x"', 'export `a`; echo "CB_ROLE=x"', 'export "$(echo "a; b")"; echo "CB_ROLE=x"',
    'export $(case x in x) echo a;; esac); echo "CB_ROLE=x"',
  ];
  const allowed = [
    'bash -c "export A=1; echo ok"', 'sh -c \'export PATH=/x:$PATH; ls\'',
    'export A=$x', 'export A="$x"', 'export PATH=$PATH:/x', 'declare -x A=`date`', 'export A B', 'env A=$x ls', 'env ls $x', 'env -u A ls', 'export A=1 >$f',
    'echo $x', 'printenv $x',
    // a word inside a substitution an earlier value opened; PowerShell's line continuation; a comment
    'export A=`echo a b`', 'export A=$(echo a b) B=1', 'export A=1 `', 'export A=1 # $x',
    // env: one double-quoted last word gives one word and runs nothing; positional words are put in place by the #5132 walk
    'env "$x"', 'grep -c env "$0"', 'grep env "$f"', 'xargs -I{} bash -c \'grep -c env "$0"\' {}', 'bash -c \'env "$@"\' x FOO=1 node app.js',
  ];
  for (const role of ['builder', 'lead']) {
    assert.match(ask("bash -c 'export $x'", role).reason ?? '', /changing CB_ROLE or CB_AGENT/);
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});
