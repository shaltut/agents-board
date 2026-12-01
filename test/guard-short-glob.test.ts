import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5261: a fenced glob whose literal text before the first wildcard is short (.?laude/set*, .c?aude/set*) is the fence's for every
// role. The cd into .git is PR 342's. In bash a wildcard at the start of a path segment does not match a dot name (no dotglob);
// PowerShell and a shell the hook does not name match it
const ROLES = ['builder', 'lead', 'reviewer', 'qa', 'architect'];
const refused = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, ...(shell ? { shell } : {}) }).allow === false;

test('#5261: a short-literal glob that matches a fenced file is refused for every role', () => {
  for (const role of ROLES) for (const command of [
    'cp x .?laude/set*', 'cp x .c?aude/set*', 'cp x .cl?ude/settings.js*', 'cp x ".?laude/set*"', "cp x '.c?aude/set*'",
    'cp x .?laude\\set*', 'cp x .c?aude\\set*', 'cp x .\\.?laude\\set*', 'cp x sub\\.c?aude\\settings.js*', 'cp x sub/.?laude/set*', 'cp x ../.?laude/set*',
    'mv x .c?aude/settings.local.js?n', 'tee .?laude/set* < x', 'cp x .c[a-z]aude/set*', 'rm .?laude/set*', 'cp x .g?t/con*', 'cp x .?odex/hooks.js*', 'cp x .?i/agent/auth.js*',
    // a trailing slash, a hidden folder's own name, a POSIX bracket class
    'cp x .?laude/', 'cp -r src/. .?laude', 'rm -rf .?laude', 'rm -rf .?laude/', 'cp settings.json .cla?de/', 'cp x .[[:alpha:]]laude/settings.json', 'mv .[[:alpha:]]laude /tmp/x',
    'cp x .c[[:lower:]]aude/set*',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5261: in bash a wildcard at the start of a path segment does not match a dot name; PowerShell and an unnamed shell keep matching it', () => {
  for (const command of ['cp src/*/*.json dist/', 'rm -f */*.json', 'cp */*.md docs/', 'rm -rf */x.json', 'cp a/*/hooks.json b/']) {
    for (const role of ROLES) assert.equal(refused(command, role, 'bash'), false, `${role} in bash must pass: ${command}`);
    assert.equal(refused(command, 'builder'), true, `an unnamed shell keeps matching dot names: ${command}`);
    assert.equal(refused(command, 'builder', 'powershell'), true, `PowerShell keeps matching dot names: ${command}`);
  }
  for (const role of ROLES) assert.equal(refused('cp x .?laude/set*', role, 'bash'), true, `a literal dot is a dot in bash too: ${role}`);
});

// round three: quoted text is not a glob. In bash a quoted glob character is literal; in PowerShell (or a shell the hook does not name)
// only a path argument of a cmdlet or a writer globs, and a quoted argument of a native program, a method or a message is text
test('#5261: quoted text is not read as a glob', () => {
  for (const role of ROLES) for (const shell of [undefined, 'bash', 'powershell']) for (const command of [
    "sed -i 's/.*//' f.txt", "sed -i 's/.*/x/' notes.md", "grep '.*' f", "awk '{print $1}' f", "sed 's/a.*b/c/' f", "perl -pe 's/.*//' f",
    '$s -replace \'.*\', \'\'', "[regex]::Replace($s, '.*', '')", "[regex]'.?laude/set*'", "Select-String -Pattern '.*' f.txt", "'a.*b' -match $x",
    'cb log 1 "rm -f */*.json"', 'cb tell a "cp x .?laude/set*"', 'git log --grep "rm -f */*.json"', 'echo "rm -rf .?laude/*"', "echo 'cp x .c?aude/set*'",
  ]) assert.equal(refused(command, role, shell), false, `${role} ${shell ?? 'unnamed'} must pass: ${command}`);
  for (const role of ROLES) for (const command of ['cp x ".?laude/set*"', "cp x '.c?aude/set*'", 'rm -f "*/*.json"', 'rm ".?laude"'])
    assert.equal(refused(command, role, 'bash'), false, `${role} in bash a quoted glob character is literal: ${command}`);
  for (const role of ROLES) for (const shell of [undefined, 'powershell']) for (const command of ['cp x ".?laude/set*"', 'Remove-Item ".?laude/set*"', "Copy-Item x '.c?aude/set*'", 'rm "*/*.json"', "Remove-Item -Path '.?laude/set*'"])
    assert.equal(refused(command, role, shell), true, `${role} ${shell ?? 'unnamed'} a cmdlet path argument globs: ${command}`);
  // the readers of quoted strings, git pathspecs, a sed's files and a redirect's target are not message text: they keep their quoted globs
  for (const role of ROLES) for (const command of ['bash -c "tee .claude/*"', "sh -c 'cp x .?laude/set*'", "git checkout -- '.pi*settings.json'", 'git restore ".claude*"', 'sed -i s/a/b/ "opencode.js*"', 'echo x > "opencode.js*"', 'sudo tee ".claude/set*"'])
    assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
  for (const command of ['sed -e \'s/a/b/\' -e \'s/.*//\' f.txt', 'sed -n \'/x*/p\' f.txt', 'git log --grep "cp x .?laude/set*"', 'git commit -m "tee .claude/* is refused"', 'git log --format="%h*" -n 3'])
    assert.equal(refused(command, 'builder'), false, `must pass: ${command}`);
  // round four, the review's rows: commands that expand a quoted glob themselves (git pathspecs, -c and eval strings, cmd, find -name)
  for (const role of ROLES) for (const shell of [undefined, 'bash']) for (const command of [
    "git checkout -- '.claude/set*'", "git restore -- '.claude/*.json'", 'git checkout -q \'.claude/set*\'', 'git restore --staged --worktree \'.claude/*.json\'', "git checkout -m '.claude/set*'",
    'bash -c "echo NEW | tee .claude/*"', 'cmd /c copy /y settings.json ".claude\\*.json"', "bash -c 'cp x .?laude/settings.json'", "eval 'cp x .?laude/settings.json'",
    'sh -c "rm -rf .?laude"', "find . -maxdepth 1 -name '.?laude' -exec rm -rf {} +", "find . -path './.?laude/*' -delete", "pwsh -c 'Set-Content .?laude/settings.json x'",
  ]) assert.equal(refused(command, role, shell), true, `${role} ${shell ?? 'unnamed'} must be refused: ${command}`);
  // a content cmdlet's value and a git message are text; its path, whatever stands before it, and a value that runs something are not
  for (const role of ROLES) for (const shell of [undefined, 'powershell']) {
    for (const command of [
      "Set-Content notes.md 'run rm -rf .?laude'", "Add-Content log.md '- cp x */settings.json refused'", "Set-Content notes.md -Value '*/settings.json'",
      "Add-Content -Path log.md -Value '*/settings.json'", "Set-Content -Path log.md '- cp x */settings.json refused'", "Add-Content log.md 'step 1; rm .?laude'",
      'git log --pretty="%h *" -n 3', "git grep '.*'", "git grep -n 'a.*b' src", "find . -name '*.ts'", "find . -name '*.json' -delete",
      ...(role === 'builder' ? ['git commit -am "tee .claude/* is refused"', 'git commit -m "x; rm .?laude"'] : []),
    ]) assert.equal(refused(command, role, shell), false, `${role} ${shell ?? 'unnamed'} must pass: ${command}`);
    for (const command of [
      "Set-Content '.?laude/set*' x", "Set-Content -Path '.?laude/set*' -Value x", "Add-Content -Value x -Path '.?laude/set*'", "Set-Content -Value x '.?laude/set*'",
      "Set-Content -Encoding utf8 '.?laude/set*' x", 'Set-Content notes.md "$(Remove-Item .?laude/set*)"', "Set-Content notes.md x; Remove-Item '.?laude/set*'",
    ]) assert.equal(refused(command, role, shell), true, `${role} ${shell ?? 'unnamed'} must be refused: ${command}`);
  }
  // an unquoted glob and a mixed word are still globs, in bash too
  for (const command of ['cp x .?laude/set*', 'cp x .?laude/"set"*']) assert.equal(refused(command, 'builder', 'bash'), true, `bash must refuse: ${command}`);
});

test('#5261: ordinary short globs, reads and git work stay allowed', () => {
  for (const role of ROLES) for (const shell of [undefined, 'bash', 'powershell']) for (const command of [
    'rm *.ts', 'cp x ./?.md', 'cat src/*.js', 'ls *.json', 'cp a.ts b/*.ts', 'rm -rf dist/*', 'cp x .?/y.ts', 'cat .?a*', 'ls .c?aude/set*',
    'cat .?laude/set*', 'cp x .g?thub/workflows/*.yml', 'rm -rf build/', 'cp -r src/. dist', 'rm -f dist/', 'ls .[[:alpha:]]laude/settings.json',
  ]) assert.equal(refused(command, role, shell), false, `${role} ${shell ?? 'unnamed'} must pass: ${command}`);
});

test('#5261: many short globs are read in linear time', () => {
  for (const [name, command] of [
    ['800 KB of short globs with a slash', 'ls ' + 'a/?.b '.repeat(130000)],
    ['2500 short globs, then a fenced one', 'ls ' + 'a/?.b '.repeat(2500) + 'x/.c?aude/set*'],
    ['800 KB of dot words', 'ls ' + '.?x '.repeat(200000)],
    ['800 KB of bracket classes', 'ls ' + '[[:alpha:]]a '.repeat(60000)],
    ['800 KB of unclosed brackets', 'ls ' + '[[:alpha:'.repeat(90000)],
    ['800 KB of trailing slashes', 'ls a' + '/'.repeat(800000)],
    ['800 KB of quoted globs', 'cb log 1 ' + '"a/*/?.b" '.repeat(80000)],
    ['800 KB of quote marks around globs', 'ls ' + '"*"?\'*\' '.repeat(110000)],
    ['800 KB of unclosed double quotes and stars', 'ls "' + '*/?'.repeat(260000)],
    ['800 KB of segments with a command word each', 'sed -i \'s/.*//\' f; '.repeat(40000)],
    ['800 KB of quoted values after one cmdlet', 'Set-Content a ' + "'*' ".repeat(200000)],
    ['800 KB of cmdlet segments with a quoted value', "Set-Content a '*/x';".repeat(40000)],
    ['800 KB of one double-quoted value', 'Set-Content a "' + '*/? '.repeat(200000) + '"'],
    ['800 KB of find names', 'find . ' + "-name '*/?' ".repeat(60000)],
    ['800 KB of quoted globs in one find word', 'find . -name \'' + '*?'.repeat(400000) + "'"],
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
});
