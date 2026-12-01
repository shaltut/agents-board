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

// PR 372 round two: a parenthesis the shell does not read as the substitution's end (escaped, quoted, a case label, in ${ }) balances nothing
test('a substitution closed only by a parenthesis the shell does not read is refused', () => {
  const subs = ['nice "$(: \\); which git)"', 'nice "$(echo \')\'; which git)"', 'nice "$(echo \\); which git)"', 'nice "$(case x in x) :; esac; which git)"', 'nice "$(echo ${x:-)}; which git)"', 'nice $(: \\); which git)', 'nice $(echo ")"; which git)', 'env "$(printf \'%s)\' a; which git)"'];
  for (const role of ROLES) for (const s of subs) assert.equal(run(role, `${s} checkout -- .claude/settings.json`).allow, false, `${role}: ${s}`);
  assert.equal(run('builder', 'nice "$(: \\); which git)" status').allow, true);
});

// PR 372 round three: a separator inside an inner double-quoted string of the substitution hides the opener
test('a separator inside an inner quoted string of a substitution is refused beside a fenced file', () => {
  const subs = ['nice "$(echo "a;b" >/dev/null; which git)"', 'nice "$(echo "a&b"; which git)"', 'nice "$(echo "a|b" | cat; which git)"', 'env "$(printf "%s" "x;y"; command -v git)"', 'nice "$(echo "a;b"\nwhich git)"', 'nice $(echo "a;b"; which git)'];
  for (const role of ROLES) for (const s of subs) assert.equal(run(role, `${s} checkout -- .claude/settings.json`).allow, false, `${role}: ${s}`);
  for (const c of ['nice "$(echo "a;b"; which git)" status', 'echo "$(date "+%a;%b")" > notes.txt']) assert.equal(run('builder', c).allow, true, c);
  const many = `nice ${'"$(a)" '.repeat(5000)}checkout -- .claude/s.json`;
  const t = process.hrtime.bigint();
  run('builder', many);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, 'many openers');
});

// PR 372 round four: a case word anywhere in the substitution means its end is not worked out
test('a bare or backticked case in a substitution in the name place is refused beside a fenced file', () => {
  const subs = ['nice $(case a in a) which git;; esac)', 'nice $( case a in a) which git;; esac)', 'env $(case a in a) which git;; esac)', 'nice $(case a in *) which git;; esac)', 'nice $(case a in a|b) which git;; esac)',
    'nice `case a in a) which git;; esac`', 'nice $({ case a in a) which git;; esac; })', 'nice $(true&&case a in a) which git;; esac)', 'nice $(true;case a in a) which git;; esac)'];
  for (const role of ROLES) for (const s of subs) assert.equal(run(role, `${s} checkout -- .claude/settings.json`).allow, false, `${role}: ${s}`);
  assert.equal(run('builder', 'nice $(case a in a) which git;; esac) status').allow, true);
});

// PR 372 round five: a letter glued before the opener; and a word that only contains case is no case
test('a substitution anywhere in the word, glued to letters, is read as an opener', () => {
  const subs = ['g$(true; echo it)', 'g$(case a in a) echo it;; esac)', '"g$(true; echo it)"', '"g$(case a in a) echo it;; esac)"', 'gi$(true; echo t)', 'x$(true&&case a in a) echo t;; esac)', 'g`true; echo it`', '"g`true; echo it`"'];
  for (const role of ROLES) for (const s of subs) for (const w of ['nice ', '']) assert.equal(run(role, `${w}${s} checkout -- .claude/settings.json`).allow, false, `${role}: ${w}${s}`);
  for (const c of ['ls .claude/settings.json "$(git rev-parse --show-toplevel)/test/cases"', 'cat testcases.json', 'cat lowercase.txt', 'echo "$(date) usecase"', 'nice g$(true; echo it) status', 'echo "$(echo showcase)" .claude/settings.json']) assert.equal(run('builder', c).allow, true, c);
});

// PR 372 round six: single-quoted pieces before the opener, and timing on the fenced line itself
test('a word that starts with single-quoted pieces still holds its opener; openers are read in linear time on a fenced line', () => {
  const subs = ['\'\'"g$(true; echo it)"', "'a'\"g$(case a in a) echo it;; esac)\"", "''g$(true; echo it)", "'x''y'\"$(true; echo it)\""];
  for (const role of ROLES) for (const s of subs) assert.equal(run(role, `nice ${s} checkout -- .claude/settings.json`).allow, false, `${role}: ${s}`);
  assert.equal(run('builder', "nice ''\"g$(true; echo it)\" status").allow, true);
  const time = (c: string) => { const t = process.hrtime.bigint(); run('builder', c); return Number(process.hrtime.bigint() - t) / 1e6; };
  for (const unit of ['$(:) ', 'g$(:) ', '`:` ', '"g$(:)" ', "''$(:) "]) {
    const k = time(`nice ${unit.repeat(6000)}checkout -- .claude/settings.json`), k2 = time(`nice ${unit.repeat(12000)}checkout -- .claude/settings.json`);
    assert.ok(k < 2500 && k2 < 2500, `${unit}: ${k} / ${k2} ms`);
  }
});

test('many separators in substitutions are judged in linear time', () => {
  for (const c of [`nice ${'"$(a; b)" '.repeat(20000)}checkout -- .claude/s.json`, `nice "$(${'a; '.repeat(60000)}which git)" checkout -- .claude/s.json`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 20));
  }
});

// PR 372 hold: a cut substitution matters only where a git call that writes can follow what closes it; reads stay open
test('a cut substitution with no git write after its closer stays a read', () => {
  const reads = ['echo "$(date; id)"; mv build/a build/b; cat opencode.json', 'x="$(date; id)" && cat opencode.json', 'echo "$(date; id)" log; cat opencode.json',
    'nice "$(true; which git)" -p status -- .claude/settings.json', 'cat opencode.json; echo `date; id` done'];
  for (const role of ROLES) for (const c of reads) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
});

test('options, a filled subcommand, a continued line and --output after the closer are still refused', () => {
  const s = 'nice "$(true; which git)"';
  const rows = [`${s} -C . checkout -- .claude/settings.json`, `${s} -C "$(pwd)" checkout -- .claude/settings.json`, `${s} --no-pager restore opencode.json`,
    `${s} "$(echo checkout)" -- .claude/settings.json`, `${s} \`echo checkout\` -- .claude/settings.json`, `${s} $SUB -- .claude/settings.json`,
    `${s} \\\n checkout -- .claude/settings.json`, `${s} "check"out -- .claude/settings.json`, `${s} diff --output=.claude/settings.json`,
    `${s} -c alias.x=checkout x -- .claude/settings.json`, `nice $(true; which git)x checkout -- .claude/settings.json`];
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
});

test('many closers are followed in linear time', () => {
  for (const unit of [') ', ') "\\" ', ') -p ', `) -C "${' '.repeat(50)}" `, ')"\\\n ']) {
    const t = process.hrtime.bigint();
    run('builder', `echo "$(a; b" ${unit.repeat(20000)} cat .claude/settings.json`);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, unit);
  }
});
