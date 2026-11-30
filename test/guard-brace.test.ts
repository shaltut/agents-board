import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bracedForms, evaluate } from '../kit/guard/core.mjs';

// #5015: bash expands {a,b} before a rule reads a path, so a brace group that can spell a protected path counts as that path
const blocked = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role }).allow === false;

test('#5015: a brace group that can spell a protected path is refused as that path', () => {
  for (const command of [
    'cat ~/.pi/{agent,x}/auth.json', 'cat ~/.{pi,x}/agent/auth.json', 'cat ~/.pi/agent/{auth,x}.json', 'cat ~/.pi/{x,agent}/{auth,y}.json',
    'cat ~/.claude-board/{keys,x}/a.key', 'cat ~/.claude/{.credentials,x}.json', 'cat {.env,b}', 'cat .{env,x}',
    'echo > ~/.claude/{settings,x}.json', 'cp x ~/.{claude,y}/settings.json', 'tee ~/.{codex,z}/hooks.json', 'echo hi > .{agents,q}/hooks.json',
    'rm ~/.claude-board/{hooks,y}', 'cat ~/.pi/{a*,b}/auth.json', 'cat ~/.pi/{a..c}/auth.json',
    'true && cat ~/.pi/{agent,x}/auth.json', 'echo ok; cat ~/.pi/{agent,x}/auth.json | head',
  ]) assert.equal(blocked(command), true, `must be refused: ${command}`);
});

test('#5015: ordinary brace words, variables and find placeholders still pass', () => {
  for (const command of [
    'cat ~/{a,b}/c.txt', 'git log --format={x,y}', 'find . -exec echo {} \\;', 'echo ${HOME}/x', 'cat docs/{a,b}.md', 'cat src/{a,b}.ts',
    'mkdir -p out/{a,b,c}', "node -e \"spawnSync('git', ['status'], { env: { ...process.env, GIT_PAGER: 'cat' } })\"", 'echo { a, b }', 'echo {1..5}', 'ls ~/.pi/{agent,x}',
  ]) assert.equal(blocked(command), false, `must pass: ${command}`);
});

test('#5015: spellings are limited, and read in linear time', () => {
  assert.deepEqual(bracedForms('cat plain.txt'), []);
  assert.ok(bracedForms('cat {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}').length <= 8);
  for (const [name, command] of [
    ['800 KB of groups in one word', 'cat ' + '{a,b}'.repeat(160000)],
    ['800 KB of words with groups', 'cat ' + '{a,b} '.repeat(130000)],
    ['800 KB of open groups', 'cat ' + '{a,'.repeat(260000)],
    ['800 KB of nested groups', 'cat ' + '{a,'.repeat(130000) + '}'.repeat(130000)],
    ['800 KB of segments with groups', '{a,b}x; '.repeat(100000)],
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
});
