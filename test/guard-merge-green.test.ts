// #6681: cb merge-green --go merges pull requests (cb runs gh pr merge itself, so the guard sees only the cb command). Every role
// but the lead is refused it as gh pr merge is; the lead may; a dry run (no --go) stays allowed for every role. Rows asked of
// evaluate() only (nothing is run).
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
  ];
  for (const role of [...NOT_LEAD, 'lead']) for (const c of rows) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  // a role that commits may name it in a commit message
  for (const role of ['builder', 'architect', 'lead']) assert.equal(run(role, 'git commit -m "guard: cb merge-green --go is a merge"').allow, true, role);
});

test('a long cb command is judged in time', () => {
  for (const c of [`cb merge-green ${'x '.repeat(100000)}`, `cb ${'merge-green '.repeat(30000)}`, `cb merge-green ${'$a '.repeat(50000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});
