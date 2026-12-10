// #7385: cb takes one whole argument as an option's value (util.parseArgs), so `cb --as "a b" merge-green --go` runs the merge. The guard
// split every word at blanks and commas and dropped the empty pieces, so a value that was empty or held several words moved the subcommand:
// it took the real subcommand for a value, or the value for the subcommand. One word is one value now; a value the shell fills in (a
// variable, a substitution) may be several words or none, so it is refused when --go follows. Rows asked of evaluate() only (nothing is run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (role: string, command: string, shell: 'bash' | 'powershell' = 'bash') => evaluate({ tool: 'shell', role, command, shell } as never) as { allow: boolean; reason?: string };
const MERGE = /cb merge-green --go merges pull requests/;
const NOT_LEAD = ['builder', 'architect', 'owner', 'reviewer', 'qa', 'investigator'];

// every way to write an option and its value: --x v, --x=v, -x v, -xv, with a value that is empty, holds blanks or a comma, or is quoted either way
const LONG = ['--as', '--body', '--project'], SHORT = ['-t', '-b', '-p'];
const VALUES = ['"a b"', '""', "''", '"a,b"', "'x  y'", '"a, b"', '"a\tb"', '" "'];
const TYPED: string[] = [];
for (const o of [...LONG, ...SHORT]) for (const v of VALUES) TYPED.push(`cb ${o} ${v} merge-green --go`, `cb merge-green --go ${o} ${v}`, `cb ${o} ${v} merge-green claude-board --go`);
for (const o of LONG) for (const v of VALUES) TYPED.push(`cb ${o}=${v} merge-green --go`);
// (-t"" is the word -t, which takes the next word: merge-green is its value and nothing merges, so the empty ones are not rows)
for (const o of SHORT) for (const v of VALUES) TYPED.push(...(v === '""' || v === "''" ? [] : [`cb ${o}${v} merge-green --go`]), `cb ${o}=${v} merge-green --go`);
TYPED.push('cb --as "a b" --project "c d" merge-green --go', 'cb --as "" -t "" merge-green --go', 'cb --as "x merge-green" merge-green --go',
  // the value is the whole word, the subcommand is the next one, and --go may stand before it
  'cb --as "a b" --go merge-green', 'cb --go --as "" merge-green');

test('a cb option\'s value is one whole word: empty, with blanks or a comma, it does not hide merge-green --go', () => {
  const wrong: string[] = [];
  for (const c of TYPED) for (const role of NOT_LEAD) {
    const r = ask(role, c);
    if (r.allow || !MERGE.test(String(r.reason))) wrong.push(`${role}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${TYPED.length * NOT_LEAD.length}`);
});

test('the same in PowerShell, and with the command as the text of a script a shell runs', () => {
  const ps = ['cb --as "a b" merge-green --go', "cb --as '' merge-green --go", 'cb --body "a,b" merge-green --go', 'cb --as="a b" merge-green --go', 'cb -t "a b" merge-green --go'];
  for (const c of ps) for (const role of NOT_LEAD) {
    const r = ask(role, c, 'powershell');
    assert.ok(!r.allow && MERGE.test(String(r.reason)), `${role}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  for (const body of ['cb --as "a b" merge-green --go', 'cb --as "" merge-green --go', 'cb --as="a b" merge-green --go']) {
    const script = `cat > m.sh <<'EOF'\n${body}\nEOF\nsh m.sh`;
    for (const role of NOT_LEAD) assert.equal(ask(role, script).allow, false, `${role}: ${script}`);
  }
});

test('a value the shell fills in may be several words or none: refused when --go follows, as a filled subcommand is', () => {
  for (const c of ['cb --as $ME log 1 --go', 'cb --as "$ME" log 1 --go', 'cb --as $(whoami) log 1 --go', 'cb -t $T show 1 --go', 'cb --body ${B} log 1 --go']) {
    for (const role of NOT_LEAD) {
      const r = ask(role, c);
      assert.ok(!r.allow && MERGE.test(String(r.reason)), `${role}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
    }
  }
});

test('the lead may merge behind such an option', () => {
  for (const c of TYPED.slice(0, 40)) assert.equal(ask('lead', c).allow, true, c);
});

test('what only names the command, or is another command, stays allowed behind such an option', () => {
  const rows = [
    'cb log 1 "merge-green --go is a command"', 'cb tell orch@pc "merge-green --go"', 'cb merge-green', 'cb merge-green claude-board',
    'cb --as "a b" merge-green', 'cb --as "" merge-green claude-board', 'cb --as "a b" log 1 "done"', 'cb --as "" log 1 x', 'cb -t "a,b" log 1 x',
    'cb --as="a b" log 1 "merge-green --go is a command"', 'cb --body "merge-green --go" log 1 x', 'cb --as "$ME" log 1 done', 'cb --as $ME show 1',
    'cb -t 5 log 1 "merge-green --go"', 'cb --as "a merge-green" log 1 x',
  ];
  for (const c of rows) for (const role of [...NOT_LEAD, 'lead']) assert.equal(ask(role, c).allow, true, `${role}: ${c} -> ${ask(role, c).reason}`);
});
