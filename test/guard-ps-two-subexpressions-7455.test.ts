import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7455: a PowerShell double-quoted string that holds two $( ) is a value where it is assigned, printed or piped; the
// words between the first $( ) and the second are not a command and its first argument. Every role is judged.
const roles = ['builder', 'reviewer', 'architect', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command,
});
const D = '$';

const values = [
  `${D}m = "a: ${D}(${D}r.x) ${D}(${D}r.y)"`,
  `${D}m = "${D}(${D}r.x), ${D}(if (${D}r.y) { ${D}r.z })"`,
  `${D}m = "${D}(if (${D}a) { ${D}b })"`,
  `Write-Output "${D}(${D}a.x) ${D}(${D}a.y)"`,
  `"${D}(${D}a.x) ${D}(${D}a.y)" | Select-Object -First 1`,
  `Write-Host "n=${D}(${D}a.Count) of ${D}(${D}b.Count) done"`,
  `${D}rows | ForEach-Object { "${D}(${D}_.Name) ${D}(${D}_.Size)" }`,
];

test('#7455: a PowerShell string with two subexpressions is a value for every role', () => {
  const refusals = roles.flatMap((role) => values.flatMap((command, i) => {
    const result = ask(command, role);
    return result.allow ? [] : [role + ' row ' + (i + 1) + ': ' + result.reason];
  }));
  assert.deepEqual(refusals, []);
});

test('#7455: what the subexpressions run, and a string that is run, stay refused', () => {
  const refused = [
    `& "${D}(${D}r.x)" "${D}(${D}r.y)"`,
    `& "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `. "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `"${D}(${D}a.x) ${D}(${D}a.y)" | iex`,
    `Invoke-Expression "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `bash -c "${D}(${D}a.x) ${D}(${D}a.y)"`,
    `"${D}(cb merge-green --go)"`,
    `${D}m = "${D}(gh pr merge 5)"`,
    `${D}m = "a ${D}(gh pr merge 5) ${D}(${D}r.y)"`,
    `${D}m = "${D}(${D}r.x) ${D}(gh pr merge 5)"`,
    `Write-Output "${D}(${D}a.x) ${D}(gh pr merge 5)"`,
    `${D}m = "value ${D}(& ${D}a ${D}b) ${D}(${D}c.y)"`,
  ];
  for (const role of roles.filter((r) => r !== 'lead')) {
    for (const command of refused) assert.equal(ask(command, role).allow, false, role + ' ' + command);
  }
});
