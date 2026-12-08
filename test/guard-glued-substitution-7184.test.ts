// #7184: a shell or guarded tool's name with an expansion glued to its end runs that program when the expansion is empty:
// bash"$M" -c "..." and bash"$(true)" -c "..." run bash -c "...". The parameter forms are refused since #7128 (PR 671); a
// command substitution or arithmetic glued to the end of such a name is now also read as printing nothing, so the program and
// what it is handed are judged. A reading beside the others: it only adds refusals. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const merge = 'gh pr ' + 'merge 5';

test('#7184: a shell or gh/git name with an expansion glued to its end is judged as that program', () => {
  const open: string[] = [];
  for (const c of [
    // the card's rows (closed by #7128's parameter rule) and their braced and quoted neighbours
    `pwsh"$M" -c "${merge}"`, `bash"$M" -c "${merge}"`, `sh"$M" -c "${merge}"`, `pwsh"$M" -c "echo a; ${merge}"`, `bash"\${M}" -c "${merge}"`,
    `bash"$M"'' -c "${merge}"`, `ba"$M"sh -c "${merge}"`, `"bash$M" -c "${merge}"`, `env bash"$M" -c "${merge}"`, `x=1; bash"$M" -c "${merge}"`,
    // a command substitution or arithmetic glued to the end of the name
    `bash"$(true)" -c "${merge}"`, `bash$(true) -c "${merge}"`, 'bash"`true`" -c "' + merge + '"', `bash"$(printf '')" -c "${merge}"`,
    `"bash$(true)" -c "${merge}"`, `pwsh"$(true)" -c "${merge}"`, `sh"$(:)" -c "${merge}"`, `bash"$(echo)" -c "${merge}"`,
    `bash"$((0))" -c "${merge}"`, `bash$((0)) -c "${merge}"`, `gh"$(true)" pr merge 5`, `git"$(true)" push origin HEAD:main`,
    `bash"$(true)" -c 'git push origin HEAD:main'`, `cd /tmp && bash"$(true)" -c "${merge}"`,
  ]) for (const role of ['builder', 'reviewer', 'qa']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7184: a substitution glued to an ordinary word stays allowed', () => {
  const shut: string[] = [];
  for (const c of [
    'bash"$(true)" -c "echo hi"', 'echo "v$(cat VERSION)"', 'printf "%s\\n" "release $(date +%F)"', 'ls build$(date +%s)', 'mkdir -p out"$(date +%F)"',
    'echo bash"$(true)"', 'node"$(true)" -e 1', 'git"$(true)" status',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // the lead may merge, however the name is spelled
  for (const shell of SHELLS) if (!ask(`bash"$(true)" -c "${merge}"`, 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: merge`);
  assert.deepEqual(shut, []);
});
