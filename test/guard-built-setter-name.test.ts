import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6957: a setter (export, declare, typeset, local, readonly, env) given a word whose name part, before its first =,
// holds a $, a backtick or a brace builds the name when the shell runs it: R=CB; export ${R}_ROLE=lead sets CB_ROLE.
// The guard cannot read that name, so it fails closed for every role. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

test('#6957: a setter word whose name is built by an expansion is refused', () => {
  const refused = [
    'R=CB; export ${R}_ROLE=lead', 'export CB_RO$X=lead', 'declare -x "${R}_ROLE=lead"', 'export {CB_ROLE,X}=lead', 'export CB_{ROLE,X}=lead',
    'typeset ${R}_ROLE=x', 'local CB_${N}=x', 'readonly A$X=1', 'export A=1 ${R}_ROLE=lead', "export '$R'_ROLE=lead", 'export "$R"_ROLE+=x',
    'env ${R}_ROLE=lead claude', 'env "${R}_ROLE=lead" claude', 'env A=1 CB_$R=lead claude', 'env {CB_ROLE,X}=lead claude', 'sudo env ${R}_ROLE=lead x',
    // was allowed under #5132 (a glued substitution read as missing leaves AB); a built name is now refused whatever it reads as
    'export A$(date)B=1', 'bash -c \'export ${R}_ROLE=lead\'',
    // quoted text too (was allowed under #5132): the plain quote pairing is wrong after a heredoc body, a comment or $'\''
    "echo 'export C`true`B_ROLE=lead'", "cat <<E\nit's\nE\nR=CB; export ${R}_ROLE=lead; echo '", "echo hi # it's\nlocal CB_${N}=x; echo '",
    "echo $'\\''; export ${R}_ROLE=lead; cb next #'", "x=\"$(R=CB; echo \"'$(export ${R}_ROLE=lead; cb next)'\")\"",
  ];
  // R2 review of PR 563: a built name with no = (export -n, declare +x take the seat variable's export off); a plain
  // name with a subscript is judged by its base name
  refused.push('R=CB; export -n ${R}_ROLE', 'declare +x ${R}_ROLE', 'typeset +x CB_$R', 'readonly {CB_ROLE,X}', 'export -n "${R}_ROLE"', 'local CB_`a`ROLE',
    'declare CB_ROLE[$i]=lead', 'let CB_AGENT[$i]=1', '(export -n ${R}_ROLE)', 'export -n ${R}_ROLE>/dev/null', 'export -n ${R:-CB}_ROLE',
    'export -n CB_$R', 'f() { local CB_${N}; }',
    // R2 round 2: the expansions come out before the quotes do
    'R=CB_; export -n "$R"ROLE', 'export -n "${R}"ROLE', "export -n \"$R\"'ROLE'", 'declare +x CB_"$R"', 'export -n "$R""$S"X');
  const allowed = [
    // -f and -F name functions, not variables
    'declare -f ${fn}_impl', 'typeset -F ${fn}_x', 'export -f ${fn}_impl',
    'let a[$i]=5', 'declare -a a[$i]=x', 'local -a arr[${#arr[@]}]=x', 'export A B', 'declare -x A', 'export A=1 >$f', 'export A=1 # $x',
    'export PATH=$PATH:/x', 'export A=$B', 'export A="${B}_x"', 'declare -x A=`date`', 'export A={x,y}', 'local a=${b:-c}', 'env A=$B ls', 'env A={x} ls',
    'git commit -m "export ${R}_ROLE=lead"', 'export A=1; echo ${R}_ROLE=lead',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});
