// #6938: in echo "$(echo "it's"; gh pr merge 5)" the quotes inside the $( ) are a word of their own, the apostrophe in it closes nothing, and the
// shell runs the merge. The segment reader ended the outer word at the first inner double quote, read the apostrophe as opening a quote that
// swallowed the rest, and so never saw the second command (the push, secret and reboot rules read it, the gh merge and az rules did not). A
// double-quoted $( ) (or ${ cmd; }) whose body holds both quote marks is now also read with the outer word closed round it, so what it runs
// stands in plain code. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', 'powershell', undefined];
const T = '`';
const RUNS = ['gh pr merge 5', 'gh pr merge 5 --admin', 'az repos pr update --id 5 --status completed', 'gh api -X PUT repos/o/r/pulls/5/merge', 'at now <<< y', 'sudo -i id'];

test('#6938: a command after a quote with an apostrophe inside "$( )" is read as code', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const x of RUNS) {
    for (const c of [`echo "$(echo "it's"; ${x})"`, `echo "$(echo "a'b"; ${x})"`, `y="$(echo "it's"; ${x})"`, `echo "\${ echo "it's"; ${x}; }"`, `cb log 1 "$(echo "it's"; ${x})"`,
      `echo "$(echo "$(echo "it's"; ${x})")"`, `echo "ok" "$(echo "it's"; ${x})" "more"`, `echo "${T}echo "it's"; ${x}${T}"`]) {
      if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`);
    }
  }
  assert.deepEqual(open, [], 'these are allowed');
});

// PR 545 review (R2): the same group after a comment, a here-document or an ANSI-C string, and inside a parameter default
test('#6938 (PR 545 review): the group is read after what the scan skips, and inside ${ } in double quotes', () => {
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) for (const x of RUNS) {
    const g = `echo "$(echo "it's"; ${x})"`;
    for (const c of [`echo a # x\n${g}`, `cat <<E\nx\nE\n${g}`, `cat <<'E'\nit's\nE\n${g}`, `echo $'a' ${g.slice(5)}`, `echo $'a\\'' "$(echo "it's"; ${x})"`, `echo "\${y:-$(echo "it's"; ${x})}"`,
      `echo "\${y:-\${z:-$(echo "it's"; ${x})}}"`, `cat <<E\n$z\nE\n${g}`, `echo it's\n${g}`, `cat <<A <<B\nx\nA\ny\nB\n${g}`, `echo "$(echo "x" # it's\n; ${x})"`]) {
      if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 100)}`);
    }
    if (ask(`echo it's; ${g}`, role, shell).allow) open.push(`preceding apostrophe and semicolon: ${role}/${shell}/${x}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

// PR 545 review round 2 (R2): a # after a blank inside ${ } is no comment, and << inside (( )) is a shift, no here-document
test('#6938 (PR 545 review 2): # inside ${ } and << inside (( )) do not hide the group after them', () => {
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) for (const x of RUNS) {
    const g = `"$(echo "it's"; ${x})"`;
    for (const c of [`echo "\${x:- # }" ${g}`, `echo \${x:- # } ${g}`, `echo "\${x/ #/y}" ${g}`, `E=2; echo $(( 1 << "E" ))\necho ${g}\nE`, `x=$(( 1 << "E" ))\necho ${g}\nE`,
      `E=2; echo $(( 1 << 'E' ))\necho ${g}\nE`, `echo $(( 1 << "E" ))\necho ${g}\nE`, `(( x = 1 << "E" ))\necho ${g}\nE`, `echo a ${g} # it's "x"`,
      `E=2; echo $[ 1 << "E" ]\necho ${g}\nE`, `a[1<<"E"]=1\necho ${g}\nE`, `declare -a a; a[1<<'E']=1\necho ${g}\nE`, `x=$[ 1 << "E" ]\necho ${g}\nE`, `echo [ # ]\necho ${g}`,
      `echo "$(echo [; echo "it's"; ${x})"`, `echo "$(echo a[1; echo "it's"; ${x})"`, `echo "$(ls [; echo "it's"; ${x})"`, `echo "\${ echo [; echo "it's"; ${x}; }"`, `echo "$(echo [[; echo "it's"; ${x})" [`,
      `echo "$(cat<<E\nx\nE\n; echo "it's"; ${x})"`, `{ echo a # x\n}; echo ${g}`,
      `echo ${T}echo # x${T} ${g}\necho hi`, `cat <<"E"X\nx\nEX\necho ${g}\nE`, `cat <<"E"'X'\nx\nEX\necho ${g}\nE`, `cat <<-"E"X\nx\nEX\necho ${g}\nE`, `cat <<E"X"\nx\nEX\necho ${g}\nE`,
      `echo "$(cat <<"E"X\nx\nEX\necho "it's"; ${x}\nE\n)"`, `echo "$(cat <<$z\nx\n$z\necho "it's"; ${x}\n)"`, `echo "\${y:-a} " ${g}`]) {
      if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 100)}`);
    }
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6938: quotes with an apostrophe in "$( )" that run nothing stay allowed', () => {
  const ok = [`echo "$(echo "it's"; echo hi)"`, `echo "$(echo "a'b")"`, `cb log 1 "it's $(date)"`, `echo "$(echo 'x'; echo "y")"`, `cb log 1 "$(cat <<'EOF'\nit's done\nEOF\n)"`, `echo "$(echo "it's")" "$(echo "x")"`,
    `echo "\${ echo "it's"; echo hi; }"`, `echo "\${x:- # }"`, `echo "\${#x}" "it's"`, `echo "\${x#pre}" "it's" "$(date)"`, `echo $(( 1 << 2 )) "it's"`, `echo $(( 16#ff )) "it's"`, `echo a # it's "x"`, `cat <<'E'\nit's "x"\nE`, `cb log 1 "$(cat <<'EOF'\nit's done, mentions gh pr merge 5\nEOF\n)"`];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ok) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}: ${ask(c, role, shell).reason?.slice(0, 60)}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6938: long runs of groups, quotes and apostrophes are judged in time', () => {
  const t = cpuNow();
  for (const c of ['echo "' + `$(echo "it's") `.repeat(8000) + '"', 'echo "' + '$(echo "a\'b" '.repeat(20000), 'echo ' + `"$(echo "it's"; echo hi)" `.repeat(6000), 'echo "' + '$('.repeat(40000) + `"'`]) for (const shell of ['bash', 'powershell']) ask(c, 'builder', shell);
  assert.ok(cpuNow() - t < 12000, `took ${cpuNow() - t} ms`);
});
