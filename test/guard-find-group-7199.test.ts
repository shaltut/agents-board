// #7199: find's grouping parentheses are escaped for the shell (\( -name 'a*' -o -name 'b*' \)), and the guard read the closing \) as a
// PowerShell \ root, so a cleanup of several named temp prefixes (find /tmp -maxdepth 1 \( -name ... \) -exec rm -rf {} +), alone or inside a
// quoted ssh command, was refused as "recursive Remove-Item on a root, drive or home folder". A \( ... \) pair is the shell's; a real root still refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, evaluate } from '../kit/guard/core.mjs';

const SHELLS = ['powershell', 'bash', undefined] as const;
const allowed = (command: string, role = 'builder', shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;
const mustAllow = (commands: string[], roles = ['builder', 'lead']) => {
  for (const shell of SHELLS) for (const role of roles) for (const c of commands) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
};
const mustBlock = (commands: string[], roles = ['builder', 'lead']) => {
  for (const shell of SHELLS) for (const role of roles) for (const c of commands) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
};

test('#7199: a cleanup of named prefixes under /tmp, grouped with \\( \\), passes the dangerous-command check', () => {
  const finds = [
    String.raw`find /tmp -maxdepth 1 -user u \( -name 'a*' -o -name 'b*' \) -mmin +180 -exec rm -rf {} +`,
    String.raw`find /tmp -maxdepth 1 \( -name 'a*' -o -name 'b*' -o -name 'c*' \) -exec rm -rf {} \;`,
    String.raw`find /tmp -maxdepth 1 -user "$(id -un)" \( -name "ihop_a*" -o -name "ihop_b*" \) -mmin +180 -exec rm -rf {} +`,
    String.raw`find /tmp -maxdepth 1 \( -name 'a*' -o \( -name 'b*' -a -user u \) \) -exec rm -rf {} +`,
    String.raw`ssh dev-vps "find /tmp -maxdepth 1 \( -name 'a*' -o -name 'b*' \) -exec rm -rf {} +"`,
    String.raw`ssh dev-vps 'find /tmp -maxdepth 1 \( -name "a*" -o -name "b*" \) -mmin +180 -exec rm -rf {} +'`,
    "@'\nfor p in a b; do find /tmp -maxdepth 1 \\( -name \"${p}*\" -o -name \"x${p}*\" \\) -exec rm -rf {} + ; done\n'@ | ssh dev-vps \"bash -s\"",
  ];
  for (const c of finds) assert.equal(check(c), null, c);
  mustAllow(finds);
});

test('#7199: a real root still refuses, grouped or not', () => {
  const roots = [
    'rm -rf /', 'ssh dev-vps "rm -rf /"', 'find / -maxdepth 1 -exec rm -rf {} +', String.raw`find / \( -name 'a*' -o -name 'b*' \) -exec rm -rf {} +`,
    String.raw`find /tmp \( -name a \) -exec rm -rf / +`, String.raw`find /tmp \( -name a -o -name b \) -exec rm -rf / \;`, String.raw`rm -rf \( \) /`,
    // a lone backslash is PowerShell's root; an escaped paren beside it does not hide it
    String.raw`find /tmp \( -name a \) -exec rm -rf \ +`, String.raw`rm -rf \`, 'Remove-Item -Recurse -Force \\', 'Remove-Item -Recurse -Force (Get-Item \\)',
    'Remove-Item -Recurse -Force ~', 'Remove-Item -Recurse -Force C:\\', 'rm -rf ~', String.raw`rm -rf \(x\) ~`,
  ];
  for (const c of roots) assert.notEqual(check(c), null, c);
  mustBlock(roots);
});

test('#7199: the rest of the rule is unchanged: a plain named-prefix delete and a find over a folder pass', () => {
  mustAllow([
    String.raw`find /tmp -maxdepth 1 -name 'a*' -exec rm -rf {} +`, String.raw`find /tmp -maxdepth 1 -name 'a*' -exec rm -rf {} \;`, 'rm -rf /tmp/a*', 'rm -rf dist', 'rm -rf /tmp/x',
    'Remove-Item -Recurse -Force dist', 'Remove-Item -Recurse -Force C:\\work\\dist',
  ]);
});
