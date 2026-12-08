// #6681: cb merge-green --go merges pull requests (cb runs gh pr merge itself, so the guard sees only the cb command). Every role
// but the lead is refused it as gh pr merge is; the lead may; a dry run (no --go) stays allowed for every role. Rows asked of
// evaluate() only (nothing is run).
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const NOT_LEAD = ['builder', 'architect', 'owner', 'reviewer', 'qa', 'investigator'];

const MERGES = [
  'cb merge-green claude-board --go',
  'cb merge-green --go',
  'cb merge-green claude-board --pr 448 --go',
  'cb --go merge-green claude-board', // cb takes its options anywhere
  'cb merge-green claude-board --go=true',
  'cb merge-green claude-board "--go"',
  "cb merge-green claude-board '--go'",
  'cb "merge-green" claude-board --go',
  'cb MERGE-GREEN claude-board --GO',
  'cb merge-gr`een claude-board --go', // a PowerShell escape inside the word
  'cb merge-green claude-board @a', // a PowerShell splat may hold --go
  'cb merge-green claude-board $flag',
  'cb merge-green claude-board "$@"',
  'cb merge-green claude-board ${GO}',
  'cb $sub claude-board --go', // the subcommand from a variable
  'cb --as orch@pc merge-green claude-board --go', // a lead's name does not make this seat the lead
  'cb merge-green claude-board --go --as orch@pc',
  'cb.cmd merge-green claude-board --go',
  'node cli/cb.ts merge-green claude-board --go',
  'node C:\\w\\x\\cli\\cb.ts merge-green claude-board --go',
  'npx tsx cli/cb.ts merge-green claude-board --go',
  '& cb merge-green claude-board --go',
  'cd C:\\w\\x; cb merge-green claude-board --go',
  // the seat's own role decides, never what the command says about who it is (rv448: the board's reads take the actor as given,
  // and cb's CB_ROLE check reads the env)
  'CB_ACTOR= cb merge-green claude-board --go',
  'env -u CB_ACTOR cb merge-green claude-board --go',
  'env CB_ACTOR=orch@pc cb merge-green claude-board --go',
  "$env:CB_ACTOR='orch@pc'; cb merge-green claude-board --go=true",
  'cb.exe merge-green claude-board --go',
  'bin/cb merge-green claude-board --go',
  'C:\\w\\x\\bin\\cb.cmd merge-green claude-board --go',
  'bash -c "cb merge-green claude-board --go"',
  'pwsh -Command "cb merge-green claude-board --go"',
  // rv453: the subcommand and --go both filled in (a splat, an array, a wrapper, a substitution): the subcommand is read as
  // cli/cb.ts reads it (commandIndex), and one the shell fills in may be merge-green
  "$a = 'merge-green','--go'; cb @a",
  'cb @a',
  'a=(merge-green --go); cb "${a[@]}"',
  'f() { cb "$@"; }; f merge-green claude-board --go',
  'function f { cb @args }; f merge-green claude-board --go',
  'cb $(echo merge-green --go)',
  'cb `echo merge-green` claude-board --go',
  'cb --as orch@pc --project claude-board merge-green --go', // value-taking options are passed over, as cb does
  'cb -t 5 merge-green --go',
  'cb --as $me merge-green --go',
  'cb -- merge-green --go',
  // the program filled in (x=cb), with merge-green written, or with a filled first argument
  'x=cb; $x merge-green claude-board --go',
  "$x='cb'; & $x merge-green claude-board --go",
  "$x='cb'; . $x merge-green claude-board --go",
  '$(echo cb) merge-green claude-board --go',
  '& $x @a',
  // Start-Process (its own options take values, and -ArgumentList is a list): any merge-green and --go after the program
  "Start-Process cb -ArgumentList 'merge-green','--go'",
  "Start-Process -FilePath cb -ArgumentList 'merge-green --go' -Wait",
  'Start-Process cb -WorkingDirectory . -ArgumentList merge-green,--go',
  "saps cb 'merge-green','--go'",
  'start cb merge-green claude-board --go',
  'Start-Process cb -ArgumentList $list',
  // R2 at 0beab7e8: a PowerShell grouping expression is filled in; xargs appends words from stdin or a file; an alias
  "cb merge-green x ('--' + 'go')",
  'cb merge-green x ([char]45 + [char]45 + \'go\')',
  "cb merge-green x ([string]'--go')",
  "cb ('merge-' + 'green') x --go",
  'echo --go | xargs cb merge-green x',
  "printf '%s\\n' --go | xargs cb merge-green x",
  'xargs -a args.txt cb merge-green x',
  'xargs cb merge-green x < args.txt',
  'echo merge-green x --go | xargs cb',
  'xargs cb < args.txt',
  "shopt -s expand_aliases\nalias m='cb merge-green x --go'\nm",
  'alias m="cb merge-green x --go"; m',
  // R2 round 2 at 8c726fe6: a brace word a runner fills in; parallel appends words as xargs does; an alias of cb itself
  'cb merge-green {} --go',
  'echo 12 | xargs -I{} cb merge-green {} --go',
  'find . -name 12 -exec cb merge-green {} --go \\;',
  'parallel cb merge-green {} --go ::: 12',
  'parallel cb ::: merge-green ::: 12 ::: --go',
  'parallel -a f cb',
  'alias m=cb; m merge-green x --go',
  "alias m='cb'\nm merge-green x --go",
  'Set-Alias m cb; m merge-green x --go',
  'Set-Alias -Name m -Value cb.cmd; m merge-green x --go',
  'New-Alias m cb; m @a',
  // R2 round 3 at 5d85eb70: any brace word (cb ignores words after the project); any way of making an alias that names cb
  'cb merge-green 12 } --go',
  'cb merge-green 12 { --go',
  'cb merge-green 12 {x} --go',
  'cb merge-green {a,b} --go',
  'cb merge-green {1..2} --go',
  'echo 12 | xargs -I{x} cb merge-green {x} --go',
  "alias m='env cb'; m merge-green x --go",
  "alias m='timeout 9 cb'; m merge-green x --go",
  "alias m='command cb '; m merge-green x --go",
  'alias m=c\\b; m merge-green x --go',
  'sal m cb; m merge-green x --go',
  'nal m cb; m merge-green x --go',
  'Set-Alias -Value cb -Name m; m merge-green x --go',
  // R2 round 4 at 619ab190: bash's command hash and its alias arrays; an alias file the guard cannot read
  'hash -p /usr/local/bin/cb m; m merge-green x --go',
  'Import-Alias a.csv; m merge-green x --go',
  'ipal a.csv; m @a',
  'cd x; (cb merge-green x --go)', // a subshell is still read, now that a ( starting a word is a grouping
  'echo ok && ( cb merge-green x --go )',
];

test('cb merge-green with --go is refused for every role but the lead, as gh pr merge is', () => {
  const wrong: string[] = [];
  for (const c of MERGES) for (const role of NOT_LEAD) {
    const r = run(role, c);
    if (r.allow || !/cb merge-green --go merges pull requests/.test(String(r.reason))) wrong.push(`${role}: ${c} -> ${r.allow ? 'allowed' : r.reason}`);
  }
  assert.deepEqual(wrong.slice(0, 5), []);
});

// changing CB_ROLE is refused by its own rule for every role, the lead too (it is what makes the pane a seat)
const ROLE_CHANGES = [
  'CB_ROLE= cb merge-green claude-board --go --as orch@pc',
  'CB_ROLE=lead CB_ACTOR=orch@pc cb merge-green claude-board --go',
  'env -u CB_ROLE cb merge-green claude-board --go',
  'env CB_ROLE=lead cb merge-green claude-board --go',
  "$env:CB_ROLE='lead'; cb merge-green claude-board --go",
];
test('a cb merge-green --go that changes CB_ROLE on its way is refused for all 7 roles', () => {
  for (const c of ROLE_CHANGES) for (const role of [...NOT_LEAD, 'lead']) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
});

test('the lead may merge on green', () => {
  for (const c of MERGES) assert.equal(run('lead', c).allow, true, c);
});

test('a merge keeps the existing refusal for computed alias targets and alias-table writes, including for the lead', () => {
  for (const setup of ['Set-Alias -Name m -Value (Get-Command cb).Source', 'Set-Item alias:m cb',
    'New-Item -Path alias:m -Value cb', 'BASH_CMDS[m]=/usr/local/bin/cb', 'BASH_ALIASES[m]=cb']) {
    for (const role of [...NOT_LEAD, 'lead']) {
      const refusal = run(role, setup);
      assert.equal(refusal.allow, false, setup);
      assert.deepEqual(run(role, setup + '; m merge-green x --go'), refusal, role + ': ' + setup);
    }
  }
});

test('a dry run (no --go), and text that only names the command, stay allowed for every role', () => {
  const rows = [
    'cb merge-green claude-board',
    'cb merge-green',
    'cb merge-green claude-board --pr 448',
    'cb merge-green claude-board --json',
    'cb help merge-green',
    'cb log 6681 "cb merge-green claude-board --go merges: the lead runs it"',
    'cb tell orch@pc "ready: cb merge-green claude-board --go"',
    'gh pr comment 448 --body "the lead runs cb merge-green claude-board --go"',
    'cb jobs --go', // --go on another cb command merges nothing
    'cb run test --sha abcdef1 --wait',
    // rv453: a filled word that is not where the subcommand is read, or the value of a value-taking option, is no merge
    'cb log 6681 $note',
    'cb --as $me log 6681 "done"',
    'cb --as $me merge-green claude-board', // a filled value of --as cannot be --go
    'cb run test --sha $(git rev-parse HEAD) --wait',
    'cb tell orch@pc "merge-green --go"',
    "Start-Process cb -ArgumentList 'log','1','x'",
    '& $exe --version',
    'x=cb; $x log 6681 done',
    'echo 6681 | xargs cb show', // xargs into another subcommand
    "alias m='cb merge-green x'",
    'cb log 6681 (Get-Date)',
    'parallel cb show ::: 1 2',
    'alias m=cb; m log 6681 done',
    'Set-Alias m cb; m merge-green x',
    'alias ll="ls -l"; ll merge-green --go',
    'hash -r; git status',
    'Import-Alias a.csv; m log 6681 done',
  ];
  for (const role of [...NOT_LEAD, 'lead']) for (const c of rows) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  // a role that commits may name it in a commit message
  for (const role of ['builder', 'architect', 'lead']) assert.equal(run(role, 'git commit -m "guard: cb merge-green --go is a merge"').allow, true, role);
});

test('a long cb command is judged in time', () => {
  for (const c of [`cb merge-green ${'x '.repeat(100000)}`, `cb ${'merge-green '.repeat(30000)}`, `cb merge-green ${'$a '.repeat(50000)}`,
    // rv453: many cb words, each read for its subcommand; long option runs; Start-Process; a filled program
    'cb merge-green '.repeat(30000), 'cb '.repeat(100000), `cb ${'--as x '.repeat(50000)}merge-green --go`, `Start-Process ${'cb '.repeat(50000)}`,
    '$x merge-green '.repeat(30000), `${'cb --as '.repeat(50000)}`]) {
    const t = cpuNow();
    run('builder', c);
    assert.ok(cpuNow() - t < 5000, c.slice(0, 40));
  }
});

// rv453: the value-taking options the guard passes over to find the subcommand are pinned to cli/cb.ts's OPTIONS
import { readFileSync } from 'node:fs';
import { CB_VALUE_OPTIONS } from '../kit/guard/core.mjs';
test('the guard\'s list of cb options that take a value is cli/cb.ts\'s', () => {
  const src = readFileSync(new URL('../cli/cb.ts', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const OPTIONS = {'), src.indexOf('} as const;', src.indexOf('const OPTIONS = {')));
  const want = new Set<string>();
  // each option's keys in any order (R2: a short written before type must not drop out)
  for (const m of block.matchAll(/'?([\w-]+)'?:\s*\{([^{}]*)\}/g)) {
    if (!/\btype:\s*'string'/.test(m[2])) continue;
    want.add(`--${m[1]}`);
    const short = /\bshort:\s*'(\w)'/.exec(m[2]);
    if (short) want.add(`-${short[1]}`);
  }
  assert.ok(want.size > 40, `read ${want.size} options from cli/cb.ts`);
  assert.deepEqual([...CB_VALUE_OPTIONS].sort(), [...want].sort());
});
