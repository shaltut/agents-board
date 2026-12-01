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
    `echo "export GIT_PAGER='git push origin main'"`, `git commit -m "export GIT_PAGER='git push origin main'"`, `export GIT_PAGER=cat; git log`, `$env:GIT_EDITOR='code --wait'; git commit`, `export PATH=$PATH:/x; git status`];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('many setters are judged in linear time', () => {
  for (const c of [`${"export GIT_PAGER='less'; ".repeat(10000)}git log`, `export ${"A=1 ".repeat(40000)}GIT_PAGER=cat`, `${'export '.repeat(30000)}x`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 30));
  }
});
