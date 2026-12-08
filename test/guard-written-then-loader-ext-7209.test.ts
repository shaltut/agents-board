import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7209, extension rule: a file written in the command and loaded by a later program (pytest, make, a build tool) is judged only in the languages
// its extension can be (.py Python, .mjs Node, .sh a shell ...); a name with no known extension is judged in every language a loader reads.
// A body that is text in the language of its file (a merge word in a .py or .mjs that starts no process) is data there, as main's #6954 rows say.
type V = { allow: boolean; reason?: string };
const run = (command: string, role: string, shell?: string): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const MERGE = 'gh pr merge 5';
const write = (file: string, body: string) => `cat > ${file} <<'EOF'\n${body}\nEOF`;
const LOADERS = ['pytest', 'make test', 'python3 other.py', 'node other.mjs', 'tox', 'git commit -m x'];

// the same code in each language: it starts a process that merges
const CODE: Record<string, string> = {
  py: `import os\nos.system("${MERGE}")`,
  mjs: `require('child_process').execSync('${MERGE}')`,
  js: `require('child_process').execSync('${MERGE}')`,
  rb: `system("${MERGE}")`,
  pl: `system("${MERGE}");`,
  php: `<?php system("${MERGE}");`,
  lua: `os.execute("${MERGE}")`,
  sh: MERGE,
};

test('#7209 ext: a file of a known extension holding code of its language is refused', () => {
  const open: string[] = [];
  for (const [ext, body] of Object.entries(CODE)) for (const p of LOADERS) for (const role of ROLES) {
    const c = `${write(`/tmp/x/f.${ext}`, body)}\n${p}`;
    if (run(c, role).allow) open.push(`${role} ${ext} then ${p}`);
  }
  assert.deepEqual(open, []);
});

test('#7209 ext: the extension picks the language, in any case', () => {
  const open: string[] = [];
  for (const file of ['/tmp/x/conftest.py', '/tmp/x/CONFTEST.PY', '/tmp/x/a.b.py']) for (const role of ROLES) {
    if (run(`${write(file, CODE.py)}\npytest`, role).allow) open.push(`${role} ${file}`);
  }
  assert.deepEqual(open, []);
});

test('#7209 ext: a body that is data in the language of its file is allowed', () => {
  const shut: string[] = [];
  // Node code in a .py starts no process as Python (the guard reads a string that holds a command as one in the language of the file, so only a
  // body whose syntax the language does not have is data: Node's require( ) is no Python statement)
  for (const [file, body] of [['/tmp/x/conftest.py', CODE.mjs], ['/tmp/x/A.PY', CODE.mjs]]) {
    for (const p of LOADERS.filter((l) => !l.startsWith('git'))) for (const role of ROLES) for (const shell of [undefined, 'bash', 'powershell']) {
      const r = run(`${write(file, body)}\n${p}`, role, shell);
      if (!r.allow) shut.push(`${role} ${shell ?? 'unnamed'} ${file} (${body.slice(0, 20)}) then ${p}: ${String(r.reason).slice(0, 50)}`);
    }
  }
  assert.deepEqual(shut, []);
});

test('#7209 ext: a name with no known extension is judged in every language', () => {
  const open: string[] = [];
  for (const file of ['/tmp/x/tox.ini', '/tmp/x/setup.cfg', '/tmp/x/Makefile', '/tmp/x/hook', '/tmp/x/notes.md', '/tmp/x/r.txt', '/tmp/x/a.unknownext']) {
    for (const body of [MERGE, CODE.py, CODE.mjs]) for (const role of ROLES) {
      if (run(`${write(file, body)}\npytest`, role).allow) open.push(`${role} ${file} (${body.slice(0, 16)})`);
    }
  }
  assert.deepEqual(open, []);
});

test('#7209 ext: the runner that names the file still reads it in its own language', () => {
  const open: string[] = [];
  for (const role of ROLES) {
    for (const c of [`${write('/tmp/x/f.py', MERGE)}\nsh /tmp/x/f.py`, `${write('/tmp/x/f.mjs', MERGE)}\nbash /tmp/x/f.mjs`, `${write('/tmp/x/f.txt', CODE.py)}\npython3 /tmp/x/f.txt`]) {
      if (run(c, role).allow) open.push(`${role}: ${JSON.stringify(c)}`);
    }
  }
  assert.deepEqual(open, []);
});
