// #7505: the word alias, hash or Alias: as data was read as an alias made for cb when a cb statement was piped on and a $ stood in the line
// (aliasMerge refuses an alias word, a cb word and a filled word together). Two shapes of data: a commit message that names cb and holds the
// required <noreply@...> trailer beside a search for the word piped on (the commit statement was kept for the < and > inside its quotes, and
// its cb word met the search's alias word), and an assignment F=$(grep -l "Alias:" ... | tr ...)
// (a read-only search inside a substitution, piped on to plain filters). Whatever can make an alias, a redirect outside quotes, a pipe into a
// program, a nested substitution and a plain variable holding alias stay refused.
// Pure: strings are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string) => (evaluate({ tool: 'shell', role, command, shell: 'bash', psTool: false, freshShell: true, protectedBranches: ['main'], cwd: '/tmp/w', hosts: [] } as never) as { allow: boolean; reason?: string }).allow;
const SEATS = ['builder', 'reviewer', 'qa'];

test('#7505: a commit message that names cb and holds a <trailer>, beside a piped search for the word alias, is data', () => {
  const rows = [
    'git commit -q -m "cb <x>"; echo $S; grep -l "Alias:" t | wc -l',
    'git commit -q -m "alias for cb <x>"; echo $S; grep -l "Alias:" t | tr a b | cut -c1-9',
    'git commit -q -m "text that names cb\n\nCo-Authored-By: X <noreply@example.com>" && git push -q origin HEAD:b 2>&1 | tail -1; S=$(git rev-parse HEAD); echo $S; grep -l "squad trust\\|Alias:\\|New-Alias" test/guard*.test.ts | tr \'\\n\' \' \' | cut -c1-900',
  ];
  const shut: string[] = [];
  for (const c of rows) if (!ask(c, 'builder')) shut.push(c.slice(0, 80));
  assert.deepEqual(shut, []);
});

test('#7505: a read-only search in a substitution, piped on to plain filters, is data beside a piped cb command', () => {
  const rows = [
    `F=$(grep -l "squad trust\\|Alias:\\|New-Alias\\|Set-Alias" test/guard*.test.ts | tr '\\n' ' '); cb run guard --files a.ts $F --wait 2>&1 | tail -1 | cut -c1-400`,
    `cd w && F=$(grep -l "hash" t | tr '\\n' ' '); echo $F | cut -c1-600; cb run guard --files a.ts $F --wait 2>&1 | tail -1`,
    `F=$(rg -l 'alias' kit | sort | head -3); cb show 5 $F | tail -3`,
    `F=$(grep -rl "alias" kit | wc -l); cb show 5 $F | head`,
    `F=$(grep -l "Alias:" t); cb run guard $F | tail -1`,
  ];
  const shut: string[] = [];
  for (const role of SEATS) for (const c of rows) if (!ask(c, role)) shut.push(`${role}: ${c.slice(0, 80)}`);
  assert.deepEqual(shut, []);
});

test('#7505: what can make an alias, or run what the search printed, stays refused', () => {
  const rows = [
    // a redirect or a program after the search, an alias made outside it, a nested substitution
    'git commit -m "x" > alias.sh; cb run guard $F | tail -1',
    'git commit -m "x" 2> alias.log; cb run guard $F | tail -1',
    'git commit -m "x" < alias.txt; cb run guard $F | tail -1',
    `F=$(grep -l "alias" t | tr a b > f); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | sh); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | tr a b | sh); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | tr a b; alias m=cb); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" $(echo t)); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" \`echo t\`); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | sort -o out); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | tr a b); alias m=cb; cb run guard $F | tail -1`,
    `F=$(alias m=cb); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | xargs cb merge-green --go); cb run guard $F | tail -1`,
    `F=$(grep -l "alias" t | tr a b); cb merge-green $F --go | tail -1`,
    'git commit -m "x"; alias m=cb; cb run guard $F | tail -1',
    // R2 on PR 853: what the search prints runs when it is a command word, or the name is run later (expand_aliases is on in the tool shell)
    '$(grep -ho "alias m=cb" notes.md | head -1)\nm merge-green --go',
    'F=$(grep -ho "alias m=cb" notes.md | head -1); $F; m merge-green --go',
    'F=$(grep -ho "alias m=cb" notes.md | head -1)\neval $F\nm merge-green --go',
    'F=$(grep -ho "alias m=cb" notes.md | head -1); env $F; m merge-green --go | tail -1',
    'echo $(grep -ho "alias m=cb" notes.md | head -1); F=x; eval $(grep -ho "alias m=cb" notes.md | head -1); m merge-green --go',
    // a variable that holds the word alias may be run as a command
    'F=Alias:; cb run guard $F | tail -1',
    'F=alias; $F m=cb; cb run guard x | tail -1',
  ];
  const open: string[] = [];
  for (const c of rows) if (ask(c, 'builder')) open.push(c.slice(0, 80));
  assert.deepEqual(open, []);
});

// the reading is bounded: many assignments and uses are not weighed past a cap, so the text is read in linear time
test('#7505: many search substitutions are read in bounded time', () => {
  const t0 = Date.now();
  const many = Array.from({ length: 4000 }, (_, i) => `F${i}=$(grep -l "alias" t | tr a b); echo $F${i}`).join('\n') + '\ncb run guard $F0 | tail -1';
  ask(many, 'builder');
  assert.ok(Date.now() - t0 < 3000, 'took ' + (Date.now() - t0) + ' ms');
});
