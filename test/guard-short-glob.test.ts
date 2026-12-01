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
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
});
