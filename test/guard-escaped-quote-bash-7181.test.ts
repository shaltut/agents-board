import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7181: M="\"pwsh -c 'gh pr merge 5'\"" was refused as a merge even where the hook says bash. innerCommands read every line twice,
// as bash and as PowerShell, whatever the hook named: in PowerShell "\" is a whole string, so the pwsh -c string after it stands
// outside quotes and runs. Where the hook names bash that second reading is dropped; where it names PowerShell or nothing it stays
// (#6951: a backslash is no escape there).
type V = { allow: boolean; reason?: string };
const run = (command: string, role: string, shell?: string): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const Q = '\\"'; // a backslash and a double quote, as typed inside a double-quoted word
const MERGE = `gh pr merge 5`;

// text only: nothing in these runs in bash, where \" inside double quotes is an escaped quote
const TEXT = [
  `M="${Q}pwsh -c '${MERGE}'${Q}"`,
  `M="${Q}pwsh -c '${MERGE}'"`,
  `echo "${Q}pwsh -c '${MERGE}'${Q}"`,
  `M="${Q}pwsh -c '${MERGE}'${Q}"; gh pr comment 684 --body "$M" | tail -1`,
  `M="Finding 1:\n  git commit -m ${Q}docs: pwsh -c '${MERGE}'${Q}\nFix: reword."; gh pr comment 684 --body "$M" | tail -1`,
  `M="Finding 3:\ngh pr comment 5 --body ${Q}use pwsh -c '${MERGE}'${Q}\necho ${Q}pwsh -c '${MERGE}'${Q}\ndone."; gh pr comment 684 --body "$M" | tail -1`,
  `cb log 1 "${Q}pwsh -c '${MERGE}'${Q}"`,
  `gh pr comment 1 --body "${Q}pwsh -c '${MERGE}'${Q}"`,
];

test('#7181: where the hook names bash, a backslash-quote inside double quotes is text', () => {
  const bad: string[] = [];
  for (const role of ROLES) for (const c of TEXT) { const v = run(c, role, 'bash'); if (!v.allow) bad.push(`${role}: ${JSON.stringify(c).slice(0, 90)} :: ${v.reason?.slice(0, 50)}`); }
  assert.deepEqual(bad, []);
});

// #6951 stays: where the line is PowerShell or no shell is named, a backslash is no escape, so the same rows still run code there
test('#7181: where the shell is PowerShell or not named, the same rows are still refused', () => {
  const open: string[] = [];
  const rows = TEXT.slice(0, 3).concat(TEXT[4]);
  for (const role of ROLES) for (const shell of ['powershell', undefined]) for (const c of rows) { const v = run(c, role, shell); if (v.allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`); }
  assert.deepEqual(open, []);
});

// where bash does run the string, bash is refused as before
test('#7181: a pwsh -c string that bash does run, a merge in it, is refused under bash', () => {
  const open: string[] = [];
  const rows = [
    `pwsh -c '${MERGE}'`,
    `M="x"; pwsh -c '${MERGE}'`,
    `echo "${Q}"; pwsh -c '${MERGE}'`,
    `M="${Q}a${Q}"; pwsh -c '${MERGE}'`,
    `echo "a${Q}b"; ${MERGE}`,
    `echo "${Q}" ; ${MERGE}`,
    `M="${Q}x"; pwsh -c '${MERGE}'`,
    `bash -c '${MERGE}'`,
    `echo "${Q}pwsh${Q}" | pwsh -c '${MERGE}'`,
    `M="${Q}a${Q}" pwsh -c '${MERGE}'`,
    `pwsh -c "${Q}a${Q}; ${MERGE}"`,
    `pwsh -c "echo ${Q}a${Q}; ${MERGE}"`,
    `echo "${Q}$(${MERGE})${Q}"`,
    `M="${Q}$(${MERGE})${Q}"`,
    // found by fuzzing the first version of the fix against real bash: each was refused only through the PowerShell reading
    `echo "${Q}pwsh -c '$(${MERGE})'${Q}"`, // bash expands $( ) inside double quotes, the single quotes around it are plain characters
    `M="${Q}bash -c '\`${MERGE}\`'${Q}"; echo "$M"`,
    `M='${MERGE}'"${Q}pwsh -c 'gh pr merge 5 bash -c ${Q}"; eval "$M"`, // a stored value that eval runs
    `M="${Q}${MERGE}${Q}"; eval "$M"`,
    `pwsh"$M" -c "${Q}a pwsh -c ${Q}; ${MERGE}"`, // the program name holds an expansion (#7184 holds the rest of that hole)
  ];
  for (const role of ROLES) for (const c of rows) { const v = run(c, role, 'bash'); if (v.allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 90)}`); }
  assert.deepEqual(open, []);
});

test('#7181: a long line of escaped quotes is judged in linear time', () => {
  const at = (k: number) => `${`M="${Q}a ${Q} b"; `.repeat(k)}echo "$M"`;
  const time = (k: number) => { const t0 = performance.now(); run(at(k), 'builder', 'bash'); return performance.now() - t0; };
  time(100);
  const [, b, c] = [500, 1000, 2000].map((k) => Math.min(time(k), time(k)));
  assert.ok(c / b < 3.2 || c < 50, `grows: ${b.toFixed(0)} -> ${c.toFixed(0)} ms`);
});
