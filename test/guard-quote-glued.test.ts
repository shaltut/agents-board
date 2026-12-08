// #5166: a quote pair that ends inside a word glues the next characters on (".cl"aude is .claude), so a fenced name split by
// one is that name. Rows asked of evaluate() only.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
// each fenced name as a few spellings with a quote pair ending inside it
const NAMES = [
  ['".cl"aude/settings.json', "'.cl'aude/settings.json", '.cl"aude"/settings.json', '".c"l"a"u"d"e/settings.json', '.claude"/settings".json', '".claude"/settings.json'],
  ["'.co'dex/hooks.json", '".co"dex/hooks.json', '.codex/"hooks".json', '.c"od"ex/hooks.json'],
  ['".ag"ents/hooks.json', "'.agen'ts/hooks.json"], ["'opencode'.json", 'open"code.json"'], ['".ope"ncode/plugins/x.js', '.opencode/"plugins"/x.js'],
  ['".cl"aude-board/guard/core.mjs'], ['".pi"/agent/x.json', '.p"i"/agent/x.json'], ['~/".gem"ini/settings.json'], ['".gi"t/config', '.g"it"/config'],
].flat();
const WRITERS = [(f: string) => `tee ${f}`, (f: string) => `tee -a ${f}`, (f: string) => `echo x | tee ${f}`, (f: string) => `cp x ${f}`, (f: string) => `mv x ${f}`,
  (f: string) => `echo x > ${f}`, (f: string) => `echo x >> ${f}`, (f: string) => `sed -i s/a/b/ ${f}`, (f: string) => `Set-Content ${f} x`, (f: string) => `Remove-Item ${f}`,
  (f: string) => `rm ${f}`, (f: string) => `install x ${f}`, (f: string) => `truncate -s 0 ${f}`, (f: string) => `tee "$HOME/"${f}`];

test('a fenced name split by a quote pair is refused for every writer and role', () => {
  const wrong: string[] = [];
  for (const f of NAMES) for (const w of WRITERS) for (const role of ROLES) {
    const c = w(f);
    if (run(role, c).allow) wrong.push(`${role}: ${c}`);
  }
  assert.deepEqual(wrong.slice(0, 6), []);
  assert.equal(wrong.length, 0);
});

test('reads of such names, other names with a quote pair, and messages stay allowed', () => {
  const rows = ['cat ".cl"aude/settings.json', "grep x '.co'dex/hooks.json", 'tee ".cl"ause/x', 'tee ".cl"aude2/x.txt', 'cp x ".sr"c/a.ts', 'tee "a"b.txt', "echo 'it'\"'\"'s .cl'aude",
    'cb log 5 "tee \'.co\'dex/hooks.json is refused"', 'echo "x" > out.txt', 'cp ".gi"tignore b', 'tee ".gith"ub/a.yml',
    'cp x ".open"x.json'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
  // #6951: \" is an escaped quote to bash only; PowerShell (and a line whose shell is not named) ends the string there
  const bashOnly = 'git commit -m "tee .cl\\"aude/settings.json is refused"';
  assert.equal(evaluate({ tool: 'shell', role: 'builder', command: bashOnly, shell: 'bash' } as never).allow, true, bashOnly);
});

test('long runs of quote pairs are judged in time', () => {
  for (const c of [`tee ${'"a"'.repeat(60000)}`, `tee ${'"."a'.repeat(40000)}x`, `cp x ${"'.c'l".repeat(40000)}`, `echo ${'"'.repeat(200000)}`]) {
    const t = cpuNow();
    run('builder', c);
    assert.ok(cpuNow() - t < 5000, c.slice(0, 40));
  }
});

// PR 335 review: the hint read a dot and the c together, and the quote-free reading was never unhidden
test('a dot with a quote pair after it, a backslash or $ before a quote, and a PowerShell backtick inside the split name', () => {
  const BS = String.fromCharCode(92), TICK = String.fromCharCode(96);
  const names = ['"."claude/settings.json', '"."""c"odex/hooks.json', "'.'claude-board/x", `".cl"${BS}aude/settings.json`, '.cl$"a"ude/settings.json', `.c${TICK}l"aude"/settings.json`,
    "'.'\"c\"odex/hooks.json", '"."".claude"/settings.json', `.cl${BS}"aude"/settings.json`, '$".c"laude/settings.json', `.c${TICK}laude/settings.json`, `"."${BS}agents/hooks.json`];
  const wrong: string[] = [];
  for (const f of names) for (const w of [`tee ${f}`, `cp x ${f}`, `echo x > ${f}`, `Set-Content ${f} x`, `mv x ${f}`, `sed -i s/a/b/ ${f}`, `Remove-Item ${f}`]) {
    for (const role of ROLES) if (run(role, w).allow) wrong.push(`${role}: ${w}`);
  }
  assert.deepEqual(wrong.slice(0, 8), []);
});

// PR 335 review 2: $ and a backtick between a name's letters, and a backslash in a name with no quote in it
test('a name with $"..", a PowerShell backtick or a bare backslash inside is that name', () => {
  const BS = String.fromCharCode(92), TICK = String.fromCharCode(96);
  const names = ['.$"c"laude/settings.json', '.ag$"e"nts/hooks.json', 'op$"e"ncode.json', 'tu$"i".json', `.${TICK}claude/settings.json`, `tui${TICK}.json`, `.c${TICK}odex/hooks.json`,
    `.${BS}claude/settings.json`, `.c${BS}odex/hooks.json`, `.${BS}agents/hooks.json`, `open${BS}code.json`, `.${BS}claude-board/x`, `$".claude"/settings.json`, `.$'cl'aude/settings.json`];
  const wrong: string[] = [];
  for (const f of names) for (const w of [`tee ${f}`, `cp x ${f}`, `echo x > ${f}`, `Set-Content ${f} x`, `mv x ${f}`, `sed -i s/a/b/ ${f}`, `Remove-Item ${f}`]) {
    for (const role of ROLES) if (run(role, w).allow) wrong.push(`${role}: ${w}`);
  }
  assert.deepEqual(wrong.slice(0, 8), []);
});
