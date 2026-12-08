// #4948: a variable whose value git runs as a command (GIT_SSH_COMMAND, GIT_PAGER, GIT_EDITOR, GIT_ASKPASS, ...), set for the rest of
// the command by an export, a declare -x, $env: or Set-Item in a statement of its own, is judged as the prefix form is
// (GIT_PAGER='git push origin main' git log): a value that pushes a protected branch is refused. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command, protectedBranches: ['main'] } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('a lasting setter of a command-running variable holding a push to a protected branch is refused', () => {
  const names = ['GIT_SSH_COMMAND', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_ASKPASS', 'GIT_SEQUENCE_EDITOR', 'GIT_EXTERNAL_DIFF', 'GIT_PROXY_COMMAND', 'PAGER', 'EDITOR'];
  const rows: string[] = [];
  for (const n of names) {
    rows.push(`export ${n}='git push origin main'; git fetch`, `export ${n}="git push origin main"; git log`, `declare -x ${n}='git push origin main'; git log`, `export A=1 ${n}='git push origin main'; git log`,
      `${n}='git push origin main'; export ${n}; git log`, `$env:${n}='git push origin main'; git log`, `Set-Item env:${n} 'git push origin main'; git log`, `export ${n}=git\\ push\\ origin\\ main; git log`);
  }
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
});

test('ordinary values and text that only mentions the setter stay allowed', () => {
  const rows = [`export GIT_PAGER=less; git log`, `export GIT_EDITOR='vim'; git commit`, `export GIT_SSH_COMMAND='ssh -i k'; git fetch`, `export GIT_EDITOR='git push origin feature'; git commit`,
    `git commit -m "export GIT_PAGER='git push origin main'"`, `export GIT_PAGER=cat; git log`, `$env:GIT_EDITOR='code --wait'; git commit`, `export PATH=$PATH:/x; git status`];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

// PR 373 round two: every assignment of such a name counts, whatever stands in front of it; and the seat's own protected list
test('assignments in any spelling are judged, and the seat\'s own protected branches count', () => {
  const v = `'git push origin main'`;
  const rows = [`export -- GIT_EDITOR=${v}; git commit`, `export 'GIT_EDITOR=git push origin main'; git commit`, `export G\\IT_EDITOR=${v}; git commit`, `export "GIT_EDITOR"=${v}; git commit`, `{ export GIT_EDITOR=${v}; }; git commit`,
    `builtin export GIT_EDITOR=${v}; git commit`, `command export GIT_EDITOR=${v}; git commit`, `eval "export GIT_EDITOR=${v}"; git commit`, `export GIT_EDITOR=vim; GIT_EDITOR=${v}; git commit`,
    `GIT_EDITOR=vim; GIT_EDITOR=${v}; export GIT_EDITOR; git commit`, `set -a; GIT_EDITOR=${v}; git commit`, `set -o allexport; GIT_EDITOR=${v}; git commit`, `GIT_EDITOR=${v}; git commit`, `git_editor=${v}; git commit`];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
  const dev = (c: string) => evaluate({ tool: 'shell', role: 'builder', command: c, protectedBranches: ['development'] } as never);
  assert.equal(dev(`export GIT_EDITOR='git push origin development'; git commit`).allow, false);
  assert.equal(dev(`GIT_EDITOR='git push origin development' git commit`).allow, false);
  assert.equal(dev(`export GIT_EDITOR='git push origin feature'; git commit`).allow, true);
  assert.equal(run('builder', `export A=1; ${Array.from({ length: 70 }, (_, i) => `GIT_EDITOR=v${i}`).join('; ')}; git commit`).allow, false);
});

test('glued quoted and bare parts count as one complete setter value', () => {
  for (const word of ["cat' -n '", '"ca"t', "''cat' -n '"]) {
    const setters = Array.from({ length: 65 }, (_, i) => 'GIT_EDITOR=' + word + i);
    assert.equal(run('builder', setters.slice(0, 64).join('; ')).allow, true);
    assert.match(run('builder', setters.join('; ')).reason ?? '', /more than 64 different values/);
  }
});

test('many setters are judged in linear time', () => {
  for (const c of [`${"export GIT_PAGER='less'; ".repeat(10000)}git log`, `export ${"A=1 ".repeat(40000)}GIT_PAGER=cat`, `${'export '.repeat(30000)}x`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 30));
  }
});

// PR 373 round three: quoted whole assignments are read in linear time (growth at k and 2k)
test('quoted assignment openers are read in linear time', () => {
  const time = (c: string) => { const t = process.hrtime.bigint(); run('builder', c); return Number(process.hrtime.bigint() - t) / 1e6; };
  for (const unit of ["'GIT_EDITOR=x\\", "'GIT_EDITOR=x\ ", `"GIT_PAGER=x\ `, `echo '`, "'GIT_EDITOR=x' ", "'GIT_SSH_COMMAND="]) {
    const k = time(`echo ${unit.repeat(6000)}`), k2 = time(`echo ${unit.repeat(12000)}`);
    assert.ok(k2 < 2500 && k < 2500, `${unit}: ${k} / ${k2} ms`);
  }
  // an accepted cost: a quoted export of one of these names that pushes is refused wherever it stands
  assert.equal(run('builder', `echo 'export GIT_EDITOR=\"git push origin main\"' >> notes.md`).allow, false);
  assert.equal(run('builder', `echo 'GIT_EDITOR=vim' >> notes.md`).allow, true);
});

// PR 373 round four: a quoted setter whose close is past the read window is refused, not judged on the window
test('a quoted setter value longer than the window is refused for every role', () => {
  const long = `export 'GIT_EDITOR=${' '.repeat(2100)}touch HIT'; git commit --allow-empty`;
  for (const role of ['builder', 'lead', 'architect', 'reviewer', 'qa', 'investigator', 'designer']) assert.equal(run(role, long).allow, false, role);
  assert.equal(run('builder', `export 'GIT_EDITOR=${' '.repeat(100)}vim'; git commit`).allow, true);
});
