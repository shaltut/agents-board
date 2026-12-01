import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5261: a fenced glob whose literal text before the first wildcard is short (.?laude/set*, .c?aude/set*) and a write by
// relative name after a cd into .git are the fence's, for every role
const ROLES = ['builder', 'lead', 'reviewer', 'qa', 'architect'];
const refused = (command: string, role: string) => evaluate({ tool: 'shell', command, role }).allow === false;
const claude = '.' + 'claude'; // the folder's name is spelled out only where a row needs it

test('#5261: a short-literal glob that matches a fenced file is refused for every role', () => {
  for (const role of ROLES) for (const command of [
    'cp x .?laude/set*', 'cp x .c?aude/set*', 'cp x .cl?ude/settings.js*', 'cp x ".?laude/set*"', "cp x '.c?aude/set*'",
    'cp x .?laude\\set*', 'cp x .c?aude\\set*', 'cp x .\\.?laude\\set*', 'cp x sub\\.c?aude\\settings.js*', 'cp x sub/.?laude/set*', 'cp x ../.?laude/set*', 'mv x .c?aude/settings.local.js?n',
    'tee .?laude/set* < x', 'cp x .c[a-z]aude/set*', 'rm .?laude/set*', 'cp x .g?t/con*', 'cp x .?odex/hooks.js*', 'cp x .?i/agent/auth.js*',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5261: after a cd into .git, a write by relative name to a fenced git file is refused for every role', () => {
  for (const role of ROLES) for (const command of [
    'cd .git && cp x config', 'cd .git; cp x config', 'cd .git\ncp x config', 'cd .git/ && cp x config', 'cd "./.git" && cp x config',
    'cd .git && tee config < x', 'cd .git && echo x > config', 'cd .git/hooks && cp x pre-commit', 'cd .git && cp x hooks/pre-commit',
    'pushd .git && cp x config', 'cd sub/.git && mv x config', 'cd .git && sed -i s/a/b/ config',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5261: ordinary short globs, reads and git work stay allowed', () => {
  for (const role of ROLES) for (const command of [
    'rm *.ts', 'cp x ./?.md', 'cat src/*.js', 'ls *.json', 'cp a.ts b/*.ts', 'rm -rf dist/*', 'cp x .?/y.ts', 'cat .?a*', 'ls .c?aude/set*',
    'cat .?laude/set*', 'cd .git && cat config', 'cd .git && ls', 'cd .git && git status', 'cd .git && rm -f index.lock', 'cd .git && cat hooks/pre-commit',
    'cd src && cp x config', 'cd .github && cp x config', 'cp x .g?thub/workflows/*.yml',
  ]) assert.equal(refused(command, role), false, `${role} must pass: ${command}`);
});

test('#5261: many short globs and cds are read in linear time', () => {
  for (const [name, command] of [
    ['800 KB of short globs with a slash', 'ls ' + 'a/?.b '.repeat(130000)],
    ['2500 short globs, then a fenced one', 'ls ' + 'a/?.b '.repeat(2500) + 'x/.c?aude/set*'],
    ['800 KB of cd .git lines', 'cd .git\n'.repeat(100000)],
    ['800 KB of cd .git then a write by name', 'cd .git && ls; '.repeat(55000) + 'cp x config'],
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
  void claude;
});
