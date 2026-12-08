import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5120: a program named with .exe, or with the folder it lives in, is judged as the bare name. Only judged, never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] });

test('#5120: rm.exe, cat.exe, sed.exe and a program path are judged as rm, cat and sed', () => {
  const refused = [
    // a delete of a root or the home folder
    'rm.exe -rf /', 'RM.EXE -rf /', 'rm.exe -r -f /', 'sudo rm.exe -rf /', '"rm.exe" -rf /', 'rm.exe -rf ~', 'rm.exe -rf C:\\',
    'C:\\Windows\\System32\\rm.exe -rf /', '/usr/bin/rm.exe -rf /',
    // a secret file read
    'cat.exe .env', 'CAT.EXE .env', '/usr/bin/cat .env', '/usr/bin/cat.exe .env', '"C:\\Program Files\\Git\\usr\\bin\\cat.exe" .env',
    'grep.exe KEY .env', 'head.exe .env', 'tail.exe -n 3 .env', 'x; /bin/cat .env',
    // PR 317 check: more is more.com on Windows, and .com is a program suffix like .exe
    'more.com .env', 'C:/Windows/System32/more.com ~/.ssh/id_ed25519', '& C:\\Windows\\System32\\more.com .env', 'rm.com -rf /', 'sed.com -i s/a/b/ ~/.claude/settings.json', 'cat.com .env',
    // the rules that already read the .exe name stay
    'rm.exe -rf ~/.claude-board', 'cp.exe x ~/.claude/settings.json', 'mv.exe x ~/.claude/settings.json',
    // an in-place edit
    'sed.exe -i s/a/b/ ~/.claude/settings.json', '/usr/bin/sed.exe -i s/a/b/ ~/.claude/settings.json', 'perl.exe -pi -e 1 ~/.claude/settings.json',
  ];
  const allowed = [
    'rm.exe -rf dist', 'rm.exe -rf build.exe', 'rm -rf node_modules', 'cat.exe README.md', 'cat.exe .env.example', '/usr/bin/cat README.md',
    'sed.exe -n 1p README.md', 'more.com README.md', 'rm.com -rf dist', 'cat.com README.md', 'sed.exe -i s/a/b/ src/x.ts', 'ls docs/cat', 'ls x.exe', 'node app.exe',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5120: a long word of slashes before a reader name is judged in linear time', () => {
  const started = cpuNow();
  for (const command of ['/'.repeat(200000) + 'cat', 'a/'.repeat(100000) + 'cat .env', ('x/ ').repeat(60000) + 'cat']) ask(command);
  assert.ok(cpuNow() - started < 3000, `took ${cpuNow() - started} ms`);
});
