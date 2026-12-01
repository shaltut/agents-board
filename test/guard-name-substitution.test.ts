// #4831: a separator inside a substitution in the git NAME place (nice "$(true; which git)" checkout -- <fenced file>) must not
// split the word out of the line that names the fenced file: it is refused as the same line with one command in the
// substitution is. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('a separator in a substitution in the git name place is refused when a fenced file follows', () => {
  const subs = ['true; which git', 'echo a; command -v git', 'true\nwhich git', 'true && which git', 'true || which git', 'true | which git', '(true; which git)', 'true & which git'];
  const rows: string[] = [];
  for (const s of subs) for (const w of ['nice', 'env', 'command', 'time', 'xargs', 'caffeinate']) {
    rows.push(`${w} "$(${s})" checkout -- .claude/settings.json`, `${w} "\`${s}\`" restore opencode.json`);
  }
  rows.push(`"$(true; which git)" checkout -- .claude/settings.json`, `nice $(true; which git) checkout -- .claude/settings.json`, `nice \`true; which git\` checkout -- .codex/hooks.json`);
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
});

test('the same words with no fenced file, and a single command in the substitution, behave as before', () => {
  for (const c of ['nice "$(true; which git)" status', 'nice "$(true; which git)" checkout -- src/a.ts', 'echo "$(date; hostname)" > notes.txt', 'ls "$(cd src; pwd)"']) assert.equal(run('builder', c).allow, true, c);
  for (const c of ['nice "$(which git)" checkout -- .claude/settings.json']) assert.equal(run('builder', c).allow, false, c);
});

test('many separators in substitutions are judged in linear time', () => {
  for (const c of [`nice ${'"$(a; b)" '.repeat(20000)}checkout -- .claude/s.json`, `nice "$(${'a; '.repeat(60000)}which git)" checkout -- .claude/s.json`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 20));
  }
});
