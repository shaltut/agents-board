// #7206: the recursive-delete rules (rm -rf /, the Remove-Item family, and the temp-root rule of #7203) read the target as it is written. A target the
// guard cannot read as text passed: a relative glob after a cd to a root or the temp root, a target fed through xargs or a pipe, a substitution, a
// variable the command never sets, /./tmp and the braces form. The lead's ruling: such a target is refused for every role (the guard does not try to
// resolve a substitution), unless it is fully literal: a folder change and a glob that are both literal and name an entry below the temp root, or a
// variable the same command sets to a literal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, evaluate } from '../kit/guard/core.mjs';

const SHELLS = ['bash', 'powershell', undefined] as const;
const allowed = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;

const REFUSED = [
  // a relative glob after a change of folder to a root or the temp root (or to a place the guard cannot read)
  'cd /tmp && rm -rf *', 'cd /tmp; rm -rf ./*', 'cd / && rm -rf *', 'cd ~ && rm -rf *', 'cd $TMPDIR && rm -rf *', 'cd /var/tmp && rm -rf *', 'pushd /tmp && rm -rf *', 'cd /tmp/.. && rm -rf *', 'cd /tmp/ihop_x/../.. && rm -rf *',
  'cd "$d" && rm -rf *', 'cd $(mktemp -d)/.. && rm -rf *', 'cd /tmp && rm -rf .* *', 'cd /tmp && rm -rf "*"', 'cd /tmp && ls && rm -rf *', 'Set-Location /tmp; Remove-Item -Recurse -Force *', 'cd C:\\ ; Remove-Item -Recurse -Force *',
  // R2 at 29ef825f: a bare cd goes home, a group, and the glob spellings that start with ? [ or a brace (every entry, hidden ones too)
  'cd; rm -rf *', 'cd && rm -rf *', 'cd - && rm -rf *', '(cd /tmp && rm -rf *)', '{ cd /tmp; rm -rf *; }', 'cd /tmp && rm -rf ?*', 'cd /tmp && rm -rf [a-z]*', 'cd /tmp && rm -rf ./{*,.*}', 'cd /tmp && rm -rf {a,b}*', 'cd /tmp && rm -rf .?*',
  'cd / && rm -rf [!.]*', 'rm -rf /tmp/?*', 'rm -rf /tmp/[a-z]*', 'rm -rf /tmp/.?*', 'rm -rf /tmp/[!.]*', 'pushd; rm -rf *', 'Set-Location; Remove-Item -Recurse -Force *', 'cd /tmp && rm -rf ./[a-z]* ./.[a-z]*',
  // a target fed through xargs or a pipe
  'echo /tmp | xargs rm -rf', "printf '%s\\n' /tmp | xargs rm -rf", 'xargs rm -rf < list.txt', 'find . -name x -print0 | xargs -0 rm -rf', 'ls /x | xargs -I{} rm -rf {}', 'cat list | xargs rm -r',
  'Get-ChildItem $env:TEMP | Remove-Item -Recurse -Force', 'gci /tmp | ri -r -fo', 'Get-Content list.txt | Remove-Item -Recurse', 'ls | ForEach-Object { Remove-Item -Recurse -Force $_ }',
  // a substitution or a backtick
  'rm -rf $(echo /tmp)', 'rm -rf "$(echo /tmp)"', 'rm -rf `echo /tmp`', 'rm -rf /tmp/$(echo ..)', 'rm -rf build/$(echo ../..)', 'Remove-Item -Recurse -Force $(Get-Item /tmp)',
  // a variable the command never sets
  'rm -rf $t', 'rm -rf "$t"/*', 'rm -rf ${t}', 'rm -rf $t/*', 'rm -rf "$t"', 'rm -rf $d/..', 'Remove-Item -Recurse -Force $t', 'Remove-Item -Recurse -Force "$t\\*"', 'rd /s /q %t%', 'for t in /tmp; do rm -rf $t; done',
  't=$(echo /tmp); rm -rf $t', 'read t; rm -rf $t', 'rm -rf "$dir/.."', 'rm -rf $d/../x', 'rm -rf "$dir"/*', 'rm -rf "$dir/*"', 'rm -rf $dir/', 'rm -rf $dir/{a,b}/..', 'rm -rf $(git rev-parse --show-toplevel)/dist',
  // a spelling of the root or the temp root itself
  'rm -rf /./tmp', 'rm -rf /tmp/.', 'rm -rf /tmp/./', 'rm -rf /tmp/../tmp', 'rm -rf /tmp/..', 'rm -rf /./', 'rm -rf /..', 'rm -rf //', 'rm -rf /tmp/{*,.*}', 'rm -rf /tmp/{a,b}* /tmp/*', 'rm -rf /tmp/.[!.]* /tmp/*',
  '[IO.Directory]::Delete("/tmp", $true)', '[System.IO.Directory]::Delete($env:TEMP, $true)', "[IO.Directory]::Delete('C:\\', $true)", '[IO.Directory]::Delete($t, $true)',
];
const ALLOWED = [
  // a folder change and a glob that are literal and below the temp root, or not a root at all
  'cd build && rm -rf *', 'cd /tmp/ihop_x && rm -rf *', 'cd /tmp/ihop_x; rm -rf ./*', 'cd dist && rm -rf ./*', 'cd ~/w/app && rm -rf *', 'Set-Location build; Remove-Item -Recurse -Force *', 'rm -rf *', 'rm -rf ./*', 'cd /tmp/a/b && rm -rf *',
  'cd /tmp/ihop_x/.. && rm -rf ihop_x', 'cd /tmp && rm -rf ihop_x', 'cd /tmp && rm -rf ihop_*',
  // literal names, an anchored target with a variable after its literal start, and a variable the command sets to a literal
  'rm -rf /tmp/ihop_*', 'rm -rf build/$x', 'rm -rf "build/$x"', 'rm -rf "$TMPDIR/x"', 'rm -rf $TMPDIR/ihop_*', 'rm -rf $HOME/x', 'rm -rf "$PWD/build"', 'Remove-Item -Recurse -Force $env:TEMP\\ihop_x',
  'rm -rf "$dir/build"', 'rm -rf "${dir}/ihop_x"', 'rm -rf "$CB_TEST_DIR/x"', 'rm -rf $WT/.cache/y', 'Remove-Item -Recurse -Force "$dir\\build"',
  't=build; rm -rf $t','t=/tmp/ihop_a; rm -rf $t/*', 'd=/tmp/ihop_a; cd $d && rm -rf *', 't=build; rm -rf "$t"/*',
  // not recursive, not a delete, or a find with its own rule
  'rm -f $t', 'rm $(ls /tmp/x)', 'xargs rm -f', 'echo x | xargs echo', 'ls | xargs ls', 'find . -name x -exec rm -rf {} +', "find /tmp -maxdepth 1 -name 'ihop_*' -exec rm -rf {} +", 'ls $(echo /tmp)', 'cat $t', 'cd /tmp && ls *',
  'cd /tmp && rm *.log', 'Get-ChildItem $env:TEMP | Select-Object -First 3', 'Get-ChildItem | Remove-Item', 'cb log 7206 "rm -rf $t in a message"',
];

test('#7206: a delete whose target the guard cannot read as text is refused by the always-on check', () => {
  for (const c of REFUSED) assert.notEqual(check(c), null, `check must refuse: ${c}`);
});

test('#7206: ... for every role, whichever shell the hook names', () => {
  for (const shell of SHELLS) for (const role of ['builder', 'reviewer', 'lead']) for (const c of REFUSED) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
});

test('#7206: fully literal targets, a variable the command sets, and removes that are not recursive stay allowed', () => {
  for (const c of ALLOWED) assert.equal(check(c), null, `check must pass: ${c}`);
  for (const shell of SHELLS) for (const role of ['builder', 'lead']) for (const c of ALLOWED) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
});
