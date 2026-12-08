// #7206: the recursive-delete rules (rm -rf /, the Remove-Item family, and the temp-root rule of #7203) read the target as it is written. A target the
// guard cannot read as text passed: a glob or a bare name after a cd to a root or the temp root, a target fed through xargs or a pipe, a variable or
// substitution that reaches the root when it is empty or root-like ($x/*, "$x"/, $x/..), /./tmp and the braces form. The lead's ruling (on the card,
// replacing the first rule after R2's review): refuse only the forms that can reach the root or the temp root; allow a bare quoted variable (empty is a
// no-op), a loop variable, a substitution or variable with a literal child ("$dir/build", "$(git rev-parse --show-toplevel)/build") and $(mktemp -d).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, evaluate } from '../kit/guard/core.mjs';

const SHELLS = ['bash', 'powershell', undefined] as const;
const allowed = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;

const REFUSED = [
  // a glob, a bare variable or a bare substitution after a change of folder to a root or the temp root (or to a place the guard cannot read)
  'cd /tmp && rm -rf *', 'cd /tmp; rm -rf ./*', 'cd / && rm -rf *', 'cd ~ && rm -rf *', 'cd $TMPDIR && rm -rf *', 'cd /var/tmp && rm -rf *', 'pushd /tmp && rm -rf *', 'cd /tmp/.. && rm -rf *', 'cd /tmp/demo-app_x/../.. && rm -rf *',
  'cd "$d" && rm -rf *', 'cd $(mktemp -d)/.. && rm -rf *', 'cd /tmp && rm -rf .* *', 'cd /tmp && rm -rf "*"', 'cd /tmp && ls && rm -rf *', 'Set-Location /tmp; Remove-Item -Recurse -Force *', 'cd C:\\ ; Remove-Item -Recurse -Force *',
  'cd /tmp && rm -rf $x', 'cd /tmp && rm -rf "$x"', 'cd $TMPDIR && rm -rf "$d"', 'cd / && rm -rf ${x}', 'cd /tmp && rm -rf $(ls)', 'cd /tmp && Remove-Item -Recurse -Force $x',
  // R2 at 29ef825f: a bare cd goes home, a group, and the glob spellings that start with ? [ or a brace (every entry, hidden ones too)
  'cd; rm -rf *', 'cd && rm -rf *', 'cd - && rm -rf *', '(cd /tmp && rm -rf *)', '{ cd /tmp; rm -rf *; }', 'cd /tmp && rm -rf ?*', 'cd /tmp && rm -rf [a-z]*', 'cd /tmp && rm -rf ./{*,.*}', 'cd /tmp && rm -rf {a,b}*', 'cd /tmp && rm -rf .?*',
  'cd / && rm -rf [!.]*', 'rm -rf /tmp/?*', 'rm -rf /tmp/[a-z]*', 'rm -rf /tmp/.?*', 'rm -rf /tmp/[!.]*', 'pushd; rm -rf *', 'Set-Location; Remove-Item -Recurse -Force *', 'cd /tmp && rm -rf ./[a-z]* ./.[a-z]*',
  // a target fed through xargs or a pipe, unless a find with a literal start that is no root feeds it
  'echo /tmp | xargs rm -rf', "printf '%s\\n' /tmp | xargs rm -rf", 'xargs rm -rf < list.txt', 'find /tmp -mindepth 1 -print0 | xargs -0 rm -rf', 'find / -maxdepth 1 | xargs rm -rf', 'ls /x | xargs -I{} rm -rf {}', 'cat list | xargs rm -r',
  'find $d -print0 | xargs -0 rm -rf', 'Get-ChildItem $env:TEMP | Remove-Item -Recurse -Force', 'gci /tmp | ri -r -fo', 'Get-Content list.txt | Remove-Item -Recurse',
  // a variable or a substitution that reaches the root or the temp root when it is empty or root-like: $x/*, "$x"/, $x/.., a trailing slash
  'rm -rf $x/*', 'rm -rf "$x"/*', 'rm -rf "$x/*"', 'rm -rf "$x"/', 'rm -rf $x/', 'rm -rf $x/..', 'rm -rf "$x/.."', 'rm -rf $d/../x', 'rm -rf $x/.*', 'rm -rf $x/{*,.*}', 'rm -rf ${x}/*', 'rm -rf "${x}"/*', 'rm -rf $x/?*', 'rm -rf $x/[a-z]*',
  'rm -rf $(git rev-parse --show-toplevel)/*', 'rm -rf "$(git rev-parse --show-toplevel)"/', 'rm -rf "$(git rev-parse --show-toplevel)/.."', 'rm -rf $t/*', 'rm -rf "$t"/*', 'Remove-Item -Recurse -Force "$t\\*"', 'Remove-Item -Recurse -Force "$x\\.."', 'rd /s /q %t%\\*',
  'rm -rf /tmp/$x/..', 'rm -rf build/$x/..',
  // a substitution that names the root or the temp root
  // R2 at 2118063b: a loop whose literal item list names the root or every entry of the temp root, and a whole-target substitution that is not mktemp
  'for d in /tmp/*; do rm -rf $d; done', 'for d in / /tmp; do rm -rf "$d"; done', 'for d in /tmp/* /x; do rm -rf ${d}; done', 'for t in /tmp; do rm -rf $t; done', 'for d in a /; do rm -rf "$d"; done', 'for d in /tmp/.*; do rm -rf $d; done',
  'rm -rf $(dirname /tmp/x)', 'rm -rf "$(dirname /tmp/x)"', 'rm -rf $(git rev-parse --show-toplevel)', 'rm -rf `dirname /tmp/x`', 'rm -rf "$(cat roots.txt)"',
  'rm -rf $(echo /tmp)', 'rm -rf "$(echo /tmp)"', 'rm -rf `echo /tmp`', 'rm -rf $(echo /)', 'rm -rf "$(printf /tmp)"', 'Remove-Item -Recurse -Force $(Get-Item /tmp)',
  // a spelling of the root or the temp root itself
  'rm -rf /./tmp', 'rm -rf /tmp/.', 'rm -rf /tmp/./', 'rm -rf /tmp/../tmp', 'rm -rf /tmp/..', 'rm -rf /./', 'rm -rf /..', 'rm -rf //', 'rm -rf /tmp/{*,.*}', 'rm -rf /tmp/{a,b}* /tmp/*', 'rm -rf /tmp/.[!.]* /tmp/*',
  '[IO.Directory]::Delete("/tmp", $true)', '[System.IO.Directory]::Delete($env:TEMP, $true)', "[IO.Directory]::Delete('C:\\', $true)", '[IO.Directory]::Delete("$t/*", $true)',
];
const ALLOWED = [
  // a folder change and a glob that are literal and below the temp root, or not a root at all
  'cd build && rm -rf *', 'cd /tmp/demo-app_x && rm -rf *', 'cd /tmp/demo-app_x; rm -rf ./*', 'cd dist && rm -rf ./*', 'cd ~/w/app && rm -rf *', 'Set-Location build; Remove-Item -Recurse -Force *', 'rm -rf *', 'rm -rf ./*', 'cd /tmp/a/b && rm -rf *',
  'cd /tmp/demo-app_x/.. && rm -rf demo-app_x', 'cd /tmp && rm -rf demo-app_x', 'cd /tmp && rm -rf demo-app_*', 'cd build && rm -rf "$x"',
  // literal names, an anchored target, a variable's or substitution's literal child, a bare quoted variable (empty is a no-op), a loop variable, $(mktemp -d)
  'rm -rf /tmp/demo-app_*', 'rm -rf build/$x', 'rm -rf "build/$x"', 'rm -rf "$TMPDIR/x"', 'rm -rf $TMPDIR/demo-app_*', 'rm -rf $HOME/x', 'rm -rf "$PWD/build"', 'Remove-Item -Recurse -Force $env:TEMP\\demo-app_x',
  'rm -rf $HOME/work/../tmp-build', 'rm -rf "$dir/a/../b"', 'rm -rf "$dir/build"', 'rm -rf "${dir}/demo-app_x"', 'rm -rf "$CB_TEST_DIR/x"', 'rm -rf $WT/.cache/y', 'Remove-Item -Recurse -Force "$dir\\build"', 'rm -rf "$(git rev-parse --show-toplevel)/build"', 'rm -rf $(git rev-parse --show-toplevel)/dist',
  'rm -rf "$x"', 'rm -rf $x', 'rm -rf ${x}', 'rm -rf "$WORKTREE"', 'rm -rf $(mktemp -d)', 'rm -rf "$(mktemp -d)"', 'Remove-Item -Recurse -Force $x', 'for t in a b; do rm -rf "$t"; done', 'for t in /tmp/demo-app_*; do rm -rf "$t"; done', 'for d in *; do rm -rf "$d"; done', 'for d in $(ls); do rm -rf $d; done', 'for d in a b; do rm -rf ${d}; done', 'Get-ChildItem | ForEach-Object { Remove-Item -Recurse -Force $_ }',
  't=build; rm -rf $t', 't=/tmp/demo-app_a; rm -rf $t/*', 'd=/tmp/demo-app_a; cd $d && rm -rf *', 't=build; rm -rf "$t"/*', 't=$(echo /tmp/demo-app_a); rm -rf $t', 'read t; rm -rf $t',
  // not recursive, not a delete, a find with its own rule, or a find with a literal start that is no root feeding xargs
  'rm -f $t', 'rm $(ls /tmp/x)', 'xargs rm -f', 'echo x | xargs echo', 'ls | xargs ls', 'find . -name x -exec rm -rf {} +', 'find . -name tmp -exec rm -rf {} \;', "find . -name tmp -exec rm -rf '{}' \;", 'find . -name tmp -exec rm -r {} \;', 'find . -type d -name node_modules -prune -exec rm -rf {} +', 'find build -name x -execdir rm -rf {} \;', "find /tmp -maxdepth 1 -name 'demo-app_*' -exec rm -rf {} +", 'ls $(echo /tmp)', 'cat $t', 'cd /tmp && ls *',
  'cd /tmp && rm *.log', 'Get-ChildItem $env:TEMP | Select-Object -First 3', 'Get-ChildItem | Remove-Item', 'cb log 7206 "rm -rf $t in a message"', 'find . -name x -print0 | xargs -0 rm -rf', 'find build -type d -name tmp | xargs rm -rf',
  'find ~/w/app -name node_modules -prune -print0 | xargs -0 rm -rf', 'find ./out -mindepth 1 | xargs rm -rf',
];

test('#7206: a delete that can reach the root or the temp root through a form the guard cannot read as text is refused by the always-on check', () => {
  for (const c of REFUSED) assert.notEqual(check(c), null, `check must refuse: ${c}`);
});

test('#7206: ... for every role, whichever shell the hook names', () => {
  for (const shell of SHELLS) for (const role of ['builder', 'reviewer', 'lead']) for (const c of REFUSED) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
});

test('#7206: fully literal targets, a bare variable, a literal child, mktemp and removes that are not recursive stay allowed', () => {
  for (const c of ALLOWED) assert.equal(check(c), null, `check must pass: ${c}`);
  for (const shell of SHELLS) for (const role of ['builder', 'lead']) for (const c of ALLOWED) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
});
