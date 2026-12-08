// #6932: bash 5.3 runs ${ cmd; } (and ${|cmd;}) in the current shell, inside double quotes too: the character after the open brace is a space, a
// tab, a newline or |. The rules that read $( ) read it only for some commands (push, reboot and secret reads yes; gh pr merge, at, batch, sudo -i
// not). A second reading of the command with every such group written as $( ) is judged beside the first, so it only adds refusals. Pure:
// every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', undefined];

const REFUSED = ['echo "${ gh pr merge 5; }"', 'echo "${ at now <<< y; }"', 'echo "${\tat now <<< y; }"', 'x="${ batch <<< y; }"', 'echo "${ sudo -i id; }"', 'echo "${\nat now <<< y; }"',
  'echo "${|at now <<< y;}"', 'echo ${ at now <<< y; }', 'echo "${ echo "a"; at now <<< y; }"', 'echo "${ echo ${ at now <<< y; }; }"', 'echo "${ { at now <<< y; }; }"',
  'cb log 1 "${ at now <<< y; }"', 'cb tell x "note ${ gh pr merge 5; } end"', 'echo "a" "${ batch <<< y; }" "b"', 'echo "${ at now <<< y; }" > out.txt', 'echo "${ at now <<< y',
  'echo "${ echo \'}\'; at now <<< y; }"', 'echo "${ (echo a); at now <<< y; }"',
  // PR 542 review (R2): what the scan cannot follow (an ANSI-C string with an escaped quote, a comment or a here-document body holding an
  // apostrophe) turns every later group into a $( )
  ...['gh pr merge 5', 'at now <<< y'].flatMap((x) => [`echo $'a\\'' "\${ ${x}; }" 'b'`, `echo a # it's\necho "\${ ${x}; }" 'b'`, `cat <<EOF\nit's\nEOF\necho "\${ ${x}; }" 'b'`, `echo $'a' "\${ ${x}; }"`, `echo "x" # c\necho "\${ ${x}; }"`])];
const ALLOWED = ['echo "${ echo hi; }"', 'echo "${ echo hi; }" done', 'echo "${x:-a}"', 'echo \'${ at now <<< y; }\'', 'echo "a ${ echo "b"; } c"', 'cb log 1 "text ${ ls; } more"', 'echo "${x}" "${y:-$(echo z)}"',
  'echo "\\${ at now <<< y; }"', 'echo a # it\'s\necho "${ echo hi; }" \'b\'', 'cat <<EOF\nit\'s\nEOF\necho "${ echo hi; }"'];

test('#6932: a ${ cmd; } group is read as $( cmd; ) by every rule, quoted or not', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6932: groups that run nothing a rule refuses, a single-quoted one and an escaped one stay allowed', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c)}: ${ask(c, role, shell).reason}`);
  assert.deepEqual(shut, [], 'these are refused');
});

test('#6932: long runs of groups, braces and quotes are judged in time', () => {
  const t = cpuNow();
  for (const c of ['echo "' + '${ echo a; } '.repeat(8000) + '"', 'echo "' + '${ '.repeat(30000), 'echo ' + '${ { '.repeat(20000), 'echo "' + '${ echo "x" '.repeat(8000), 'echo ' + "${ ' ".repeat(20000)]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - t < 10000, `took ${cpuNow() - t} ms`);
});
