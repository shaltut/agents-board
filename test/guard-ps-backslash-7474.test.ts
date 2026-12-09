import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7474 A: PowerShell's escape character is the backtick; a backslash in its text is plain. A double-quoted Windows path such as
// "$d\r.mjs" was read as holding a carriage return (a script's own string reading turned \r, \t, \f and \a into characters), which cut
// the word in two and refused the line as a command and its first argument both filled in by the shell. A file name that starts with
// x, v or n was not refused, so the refusal looked random.
const roles = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string, shell = 'powershell', freshShell = true) => evaluate({
  tool: 'shell', shell, psTool: shell === 'powershell', freshShell, role, command, protectedBranches: ['main'],
} as never) as { allow: boolean; reason?: string };
const B = '\\';

const paths = [
  `$d = "C:${B}w"; node "$d${B}r.mjs" "$d${B}a.json"`,
  `$d = "C:${B}w"; python "$d${B}t.py" "$d${B}a.json"`,
  `$d = "C:${B}w"; node "$d${B}f.mjs" "$d${B}b.json"`,
  `$d = "C:${B}w"; node "$d${B}x.mjs" "$d${B}a.json"`,
  `$d = "C:${B}w"; node "$d${B}n.mjs" "$d${B}v.json"`,
  `node "C:${B}w${B}r.mjs"`,
  `python "C:${B}tmp${B}test.py"`,
];

test('#7474: a backslash in a double-quoted PowerShell path is no escape, fresh shell and kept', () => {
  const refusals = roles.flatMap((role) => [true, false].flatMap((fresh) => paths.flatMap((command) => {
    const r = ask(command, role, 'powershell', fresh);
    return r.allow ? [] : [`${role} ${fresh ? 'fresh' : 'kept'} ${command}: ${r.reason}`];
  })));
  assert.deepEqual(refusals, []);
});

test('#7474: what a program decodes in its own strings, a backtick escape and real shell text stay refused', () => {
  const refused = [
    `node -e "require('child_process').execSync('g${B}x69t push origin main')"`,
    `python -c "import os; os.system('${B}x67it push origin main')"`,
    `python -c "import os; os.system('git${B}x20push${B}x20origin${B}x20main')"`,
    `node -e "require('child_process').execSync('git${B}tpush${B}torigin${B}tmain')"`,
    `ruby -e "system('g${B}x69t push origin main')"`,
    `perl -e "system('g${B}x69t push origin main')"`,
    `node -e "require('child_process').execSync('git push -f')"`,
    `python3 -c "import os;os.system('rm -rf /')"`,
    `$d = "git push origin main"; node "$d${B}r.mjs"`,
    `$d = "C:${B}w"; node "$d\`r.mjs" "$d${B}a.json"`,
  ];
  for (const role of ['builder', 'reviewer', 'qa']) {
    for (const command of refused) assert.equal(ask(command, role).allow, false, role + ' ' + command);
  }
  // gh pr merge in a language string is the lead's alone
  for (const role of ['builder', 'reviewer', 'qa']) {
    assert.equal(ask(`node -e "require('child_process').execSync('gh pr merge 5')"`, role).allow, false, role);
  }
});

test('#7474: bash reads the same text as before (a backslash there stays what bash and the script reading made of it)', () => {
  for (const role of ['builder', 'reviewer', 'qa']) {
    for (const command of paths.slice(0, 3)) assert.equal(ask(command, role, 'bash').allow, false, role + ' ' + command);
  }
});
