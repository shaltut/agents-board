import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7209: a file the command itself writes (a quoted heredoc to cat or tee, an echo or printf redirect) and a LATER statement runs a program
// other than a short list of plain readers and writers: the program may load the file (pytest reads conftest.py, python setup.py, nox, tox,
// make, a git commit hook, a build tool), so the body is judged as code, in every language such a loader reads. Lead's ruling: no list of tools.
type V = { allow: boolean; reason?: string };
const run = (command: string, role: string, shell = 'bash'): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const MERGE = 'gh pr merge 5';
const D = '$';
const NOT_TEXT_YET = /^(?:tee|cat <<Q > f)/; // refuse merge words in their bodies on main already (the #7195 family)

const writers = (file: string, body: string): Record<string, string> => ({
  'cat > f <<Q': `cat > ${file} <<'EOF'\n${body}\nEOF`,
  'cat >> f <<Q': `cat >> ${file} <<'EOF'\n${body}\nEOF`,
  'echo > f': `echo '${body}' > ${file}`,
  'printf > f': `printf '%s\\n' '${body}' > ${file}`,
  'echo | tee f': `echo '${body}' | tee ${file}`,
});
const join = (a: string, b: string) => (a.includes('\n') ? `${a}\n${b}` : `${a}; ${b}`);

// lead's ruling on 706 (#7209 note, 15:07Z): a written file is judged when no later word names it only if the later tool loads it by a FIXED NAME
// (conftest.py for pytest, setup.py for pip, noxfile.py for nox ...). Any other name is data when no later word names it (ruling B of #6954);
// a later word that names it is #7198's. A helper module another script imports is a known gap.
const LOADS: Array<[string, string[]]> = [
  ['conftest.py', ['pytest', 'pytest -q', 'py.test', 'python3 -m pytest', 'tox', 'nox -s tests', '(pytest)', `echo ${D}(pytest)`, 'pytest | head -5', 'if true; then pytest; fi', 'cd /tmp && pytest']],
  ['setup.py', ['pip install .', 'pip3 install -e .', 'pipx install .', 'tox', 'uv pip install .']],
  ['noxfile.py', ['nox', 'nox -s tests']],
  ['tox.ini', ['tox', 'pytest']],
  ['pytest.ini', ['pytest']],
  ['setup.cfg', ['pytest', 'pip install .', 'tox']],
  ['sitecustomize.py', ['python3 other.py', 'python', 'pytest', 'pip install x']],
  ['usercustomize.py', ['python3 other.py', 'pytest']],
  ['Gruntfile.js', ['npx grunt', 'grunt build']],
  ['gulpfile.js', ['npx gulp', 'gulp']],
  ['.envrc', ['direnv allow', 'direnv exec . true']],
];
test('#7209: a written file the later tool loads by its fixed name: the body is judged as code', () => {
  const open: string[] = [];
  for (const [file, tools] of LOADS) for (const [wn, w] of Object.entries(writers(file, MERGE))) {
    if (NOT_TEXT_YET.test(wn)) continue;
    for (const p of tools) for (const role of ROLES) if (run(join(w, p), role).allow) open.push(`${role}: ${wn} ${file} then ${p}`);
  }
  assert.deepEqual(open, []);
});

test('#7209: a fixed-name file is judged only when its own tool runs; any other written file is data when no later word names it', () => {
  const others = ['make test', 'cargo test', 'go test ./...', 'npm test', 'git commit -m x', 'git push origin x', 'bash -c "echo hi"', 'sh /tmp/other.sh', 'python3 other.py', 'node other.mjs', 'npx grunt', 'pytest', 'pip install .'];
  const shut: string[] = [];
  // a fixed name with a tool that does not load it
  for (const [file, tools] of LOADS) for (const [wn, w] of Object.entries(writers(file, MERGE))) {
    if (NOT_TEXT_YET.test(wn)) continue;
    for (const p of ['make test', 'cargo test', 'go test ./...', 'git commit -m x', 'cb log 5 "hi"']) {
      if (tools.some((t) => p.includes(t.split(' ')[0]))) continue;
      const v = run(join(w, p), 'builder');
      if (!v.allow) shut.push(`${wn} ${file} then ${p}: ${v.reason?.slice(0, 50)}`);
    }
  }
  // main's #6954 rows: a file with any other name
  for (const file of ['notes.md', '/tmp/r.txt', 'helper.py', '/tmp/x/editrows.mjs', 'a.sh', 'config.ini']) for (const [wn, w] of Object.entries(writers(file, MERGE))) {
    if (NOT_TEXT_YET.test(wn) || /tee|printf/.test(wn)) continue; // main refuses these writers' merge text beside python3 or node already (#7195 family)
    for (const p of others) for (const role of ROLES) {
      if (role !== 'builder' && /^git (?:commit|push)/.test(p)) continue; // other roles may not commit or push: their own rules
      const v = run(join(w, p), role);
      if (!v.allow) shut.push(`${role}: ${wn} ${file} then ${p}: ${v.reason?.slice(0, 50)}`);
    }
  }
  assert.deepEqual(shut, []);
});

test('#7209: a body that starts a process in the language of the loader is refused', () => {
  const bodies = [`import os\nos.system("${MERGE}")`, `import subprocess\nsubprocess.run("${MERGE}", shell=True)`, `system("${MERGE}")`, `${MERGE}`];
  const open: string[] = [];
  for (const b of bodies) for (const role of ROLES) {
    const c = `cat > conftest.py <<'EOF'\n${b}\nEOF\npytest -q`;
    if (run(c, role).allow) open.push(`${role}: ${b.slice(0, 40)}`);
  }
  // the language is the loader's: a Node body is code in a gulpfile, and a shell line in a .envrc
  for (const [file, tool, b] of [['gulpfile.js', 'npx gulp', `require('child_process').execSync('${MERGE}')`], ['.envrc', 'direnv allow', MERGE], ['noxfile.py', 'nox', bodies[0]]]) for (const role of ROLES) {
    if (run(`cat > ${file} <<'EOF'\n${b}\nEOF\n${tool}`, role).allow) open.push(`${role}: ${file} ${tool}`);
  }
  assert.deepEqual(open, []);
});

test('#7209: the verdict names what the written file holds', () => {
  const v = run(`cat > conftest.py <<'EOF'\n${MERGE}\nEOF\npytest`, 'builder');
  assert.equal(v.allow, false);
  assert.match(v.reason ?? '', /merge/i);
});

test('#7209: a plain reader or writer after the write loads nothing, so the text stays text', () => {
  const plain = ['ls', 'cat FILE', 'wc -l FILE', 'rm FILE', 'grep x FILE', 'head -5 FILE', 'tail -2 FILE', 'git add FILE', 'git diff', 'git status', 'git log -3', 'git show HEAD', 'cp FILE /tmp/g.md', 'gh pr comment 5 --body-file FILE', 'gh pr view 5',
    'cb tell x "hi"', 'cb log 5 "hi"', 'cb note 5 "hi"', 'echo done', 'printf x', 'cd /tmp', 'chmod 644 FILE', 'true', 'ls | head -3'];
  const open: string[] = [];
  for (const file of ['/tmp/r.md', 'r.txt', 'conftest.py']) for (const [wn, w] of Object.entries(writers(file, `use ${MERGE} when green`))) {
    for (const p of plain) for (const role of ROLES) {
      const v = run(join(w, p.replaceAll('FILE', file)), role);
      if (!v.allow) open.push(`${role}: ${wn} ${file} then ${p}: ${v.reason?.slice(0, 50)}`);
    }
  }
  assert.deepEqual(open, []);
});

// lead's ruling on 706: gh pr create|edit|comment --body-file|-F and git commit -F|--file read the file they name as text: only that file, never one under .git/
test('#7209: a file named by --body-file, -F or --file of gh pr or git commit stays text', () => {
  const body = `use ${MERGE} when green`;
  const posts = [`gh pr create --title t --body-file /tmp/pr.md`, `gh pr create -t t -F /tmp/pr.md`, `gh pr edit 5 --body-file /tmp/pr.md`, `gh pr comment 5 -F /tmp/pr.md`, `gh pr comment 5 --body-file=/tmp/pr.md`,
    `git commit -F /tmp/pr.md`, `git commit -a --file /tmp/pr.md`, `git commit --file=/tmp/pr.md`, `git commit -aF /tmp/pr.md`];
  const wrong: string[] = [];
  for (const [wn, w] of Object.entries(writers('/tmp/pr.md', body))) {
    if (NOT_TEXT_YET.test(wn)) continue;
    for (const p of posts) for (const role of ROLES) {
      if (role !== 'builder' && /git commit|gh pr (?:create|edit)/.test(p)) continue; // other roles may not commit or open a PR: their own rules
      const v = run(join(w, p), role);
      if (!v.allow) wrong.push(`${role}: ${wn} then ${p}: ${v.reason?.slice(0, 50)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('#7209: a hook or git config, or a fixed-name file its tool loads, is still judged beside a post of another file', () => {
  const rows = [
    `cat > conftest.py <<'E'\n${MERGE}\nE\ncat > /tmp/pr.md <<'E'\nhello\nE\ngh pr create --title t --body-file /tmp/pr.md; pytest`,
    `cat > .git/hooks/commit-msg <<'E'\n${MERGE}\nE\ngit commit -F /tmp/pr.md`,
    `cat > .git/hooks/pre-commit <<'E'\n${MERGE}\nE\ngit commit -F .git/hooks/pre-commit`,
    `cat > .git/config <<'E'\n${MERGE}\nE\ngit commit -F .git/config`,
  ];
  const open: string[] = [];
  for (const c of rows) if (run(c, 'builder').allow) open.push(JSON.stringify(c).slice(0, 90));
  assert.deepEqual(open, []);
  // any other file is data when no later word names it, whatever program runs after
  for (const c of [`cat > /tmp/pr.md <<'E'\n${MERGE}\nE\ngh pr create --title t --body-file /tmp/other.md`, `cat > /tmp/pr.md <<'E'\n${MERGE}\nE\ngh pr create --title t`,
    `cat > /tmp/pr.md <<'E'\n${MERGE}\nE\ngit commit -m x`, `cat > /tmp/pr.md <<'E'\n${MERGE}\nE\ngh pr create --title t --body-file /tmp/pr.md; pytest`,
    `cat > /tmp/pr.md <<'E'\n${MERGE}\nE\ngit commit -F /tmp/pr.md && npm test`, `cat > conftest.py <<'E'\n${MERGE}\nE\ngit commit -m x`]) assert.equal(run(c, 'builder').allow, true, c);
});

// R2's FAIL on 5959cd58: the write and the load in one statement or one group
test('#7209: a write and a load in one pipeline, subshell, group or if/while/for body are judged', () => {
  const B = `'${MERGE}'`;
  const rows = [
    `echo ${B} > conftest.py | pytest`,
    `echo ${B} | tee conftest.py | pytest`,
    `(echo ${B} > conftest.py; pytest)`,
    `(echo ${B} > conftest.py && pytest -q)`,
    `if echo ${B} > conftest.py; then pytest; fi`,
    `while echo ${B} > conftest.py; do pytest; break; done`,
    `for i in 1 2; do echo ${B} > conftest.py; pytest; done`,
    `{ echo ${B} > conftest.py; pytest; }`,
    `true && { echo ${B} > setup.py; python3 setup.py develop; }`,
    `echo ${B} > conftest.py; if true; then pytest; fi`,
    `cat > conftest.py <<'E'\n${MERGE}\nE\n(pytest)`,
    `(cat > conftest.py <<'E'\n${MERGE}\nE\npytest)`,
    `echo ${B} > conftest.py | (pytest)`,
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const c of rows) if (run(c, role).allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 80)}`);
  assert.deepEqual(open, []);
  // R2's FAIL on e2262c90: a case arm
  const arms = [
    `case x in x) echo ${B} > conftest.py; pytest;; esac`,
    `case x in a|x) echo ${B} > conftest.py; pytest ;; esac`,
    `case x in\n  x)\n    echo ${B} > conftest.py\n    pytest\n    ;;\nesac`,
    `case x in "a b") echo ${B} > conftest.py; pytest;; esac`,
    `case x in (x) echo ${B} > conftest.py; pytest;; esac`,
    `case x in x) cat > conftest.py <<'E'\n${MERGE}\nE\npytest;; esac`,
    `case x in x) echo ${B} > conftest.py;& y) pytest;; esac`,
    `case x in x) echo ${B} > conftest.py;; esac; pytest`,
    `case ${D}x in *) echo ${B} | tee conftest.py | pytest;; esac`,
  ];
  // R2's FAIL on a20db44f: the heredoc itself in an arm, a body that starts a process in python (the guard does not read a heredoc in a case arm as one)
  const PY = `import os\nos.system("${MERGE}")`;
  for (const body of [PY, MERGE]) {
    arms.push(`case x in x) cat > conftest.py <<'E'\n${body}\nE\npytest;; esac`, `case x in\n  x)\n    cat > conftest.py <<'E'\n${body}\nE\n    pytest\n    ;;\nesac`,
      `case x in x|y) cat > conftest.py <<'E'\n${body}\nE\npytest;; esac`, `case x in x) cat > conftest.py <<'E'\n${body}\nE\n;; esac; pytest`, `case x in x) tee conftest.py <<'E'\n${body}\nE\npytest;; esac`);
  }
  const armOpen: string[] = [];
  for (const role of ROLES) for (const c of arms) if (run(c, role).allow) armOpen.push(`${role}: ${JSON.stringify(c).slice(0, 80)}`);
  assert.deepEqual(armOpen, []);
  // R2 at 1034efda: a heredoc in a case arm with nothing run after it stays as allowed as on main (its body lines are text, not programs)
  for (const c of [`case x in x) cat > notes.md <<'E'\nhello world\nE\n;; esac`, `case x in x) cat > notes.md <<'E'\nhello world\nE\n;; esac\nls`, `case x in x) tee notes.md <<'E'\nhello\nE\n;; esac`,
    `case x in\n  x)\n    cat > notes.md <<'E'\nhello world\nE\n    ;;\nesac`, `case x in x) cat > notes.md <<'E'\nhello world\nE\n;; esac\ncat notes.md`]) assert.equal(run(c, 'builder').allow, true, c);
  assert.equal(run(`case x in x) cat > notes.md <<'E'\nhello world\nE\n;; esac\npytest`, 'builder').allow, true); // notes.md is no fixed name: data
  for (const c of [`case x in x) echo 'use ${MERGE} when green' > r.md; cat r.md;; esac`, `case x in x) pytest;; esac; echo 'use ${MERGE} when green' > conftest.md`, `case x in x) echo hi;; esac`]) assert.equal(run(c, 'builder').allow, true, c);
  // and the same shapes with a plain command, or the write after the load, stay allowed
  const text = `'use ${MERGE} when green'`;
  for (const c of [`(echo ${text} > r.md; cat r.md)`, `if echo ${text} > r.md; then cat r.md; fi`, `for i in 1 2; do echo ${text} > r.md; done`, `echo ${text} > r.md; for f in *.md; do cat ${D}f; done`,
    `{ echo ${text} > r.md; ls; }`, `(pytest; echo ${text} > conftest.md)`, `if pytest; then echo ${text} > r.md; fi`, `echo ${text} | tee r.md | wc -l`]) assert.equal(run(c, 'builder').allow, true, c);
});

test('#7209: a harmless body, no write, a write after the last program, and a copy stay allowed', () => {
  const rows = [
    `echo 'print(1)' > conftest.py; pytest`,
    `cat > conftest.py <<'EOF'\nimport pytest\nEOF\npytest -q`,
    `pytest -q; echo x > conftest.py`,
    `pytest -q && echo '${MERGE}' > /tmp/notes.md`,
    `cp Makefile Makefile.orig; make`,
    `cp package.json package.json.bak; npm install`,
    `pytest -q`,
    `echo hi > /tmp/f; ls /tmp/f`,
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const c of rows) { const v = run(c, role); if (!v.allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 70)} -> ${v.reason?.slice(0, 50)}`); }
  assert.deepEqual(open, []);
});

test('#7209: a few small writes then any program stay allowed: the cap counts distinct texts, not texts x languages', () => {
  const writes = (n: number) => Array.from({ length: n }, (_, i) => `echo note${i} > d${i}/conftest.py`).join('; ');
  const open: string[] = [];
  for (const role of ROLES) for (const prog of ['node x.js', 'python3 x.py', 'make', 'pnpm test', 'pytest -q']) for (const n of [5, 8, 30]) {
    const c = `${writes(n)}; ${prog}`; const v = run(c, role);
    if (!v.allow) open.push(`${role}: ${n} writes, ${prog} -> ${v.reason?.slice(0, 50)}`);
  }
  assert.deepEqual(open, []);
  // more distinct texts than the guard reads is still refused
  assert.equal(run(`${writes(40)}; pytest -q`, 'builder').allow, false);
});

test('#7209: many writes and programs are judged in linear time', () => {
  const make = (k: number) => Array.from({ length: 150 * k }, (_, i) => `echo ${i} > f${i}.txt; pytest f${i}.txt`).join('; ');
  const time = (c: string) => { const t = performance.now(); run(c, 'builder'); return performance.now() - t; };
  time(make(0.1));
  let t1 = Math.min(time(make(1)), time(make(1))), t2 = Math.min(time(make(2)), time(make(2)));
  if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) { t1 = Math.min(t1, time(make(1))); t2 = Math.min(t2, time(make(2))); }
  assert.ok(t2 < 300 || t2 / Math.max(t1, 20) <= 3.2, `${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
});
