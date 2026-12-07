import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarize, mask, logTail } from '../cli/summary.ts';
import * as summary from '../cli/summary.ts';
import { freshDb } from './helpers.ts';

const fx = (n: string) => readFileSync(new URL(`./fixtures/runner/${n}`, import.meta.url), 'utf8');

test('node:test output gives counts and the failing name', () => {
  assert.equal(summarize(fx('node-test-fail.txt')).text, '1 passed, 1 failed, 1 skipped. Failing: breaks on purpose');
});

test('a mangled summary glyph still counts', () => {
  assert.equal(summarize(fx('node-test-fail.txt').replaceAll('ℹ', '?')).text, '1 passed, 1 failed, 1 skipped. Failing: breaks on purpose');
});

test('ran is null without counts and 0 when nothing ran', () => {
  assert.equal(summarize('just some text').ran, null);
  assert.equal(summarize('ℹ pass 0\nℹ fail 0\nℹ skipped 4').ran, 0);
  assert.equal(summarize(fx('node-test-fail.txt')).ran, 2);
});

test('failed counts what did not pass, null without counts (#4417)', () => {
  assert.equal(summarize('just some text').failed, null);
  assert.equal(summarize('ℹ pass 542\nℹ fail 0\nℹ skipped 4').failed, 0);
  assert.equal(summarize(fx('node-test-fail.txt')).failed, 1);
  assert.equal(summarize('ℹ pass 12\nℹ fail 0\nℹ cancelled 3').failed, 3);
  assert.equal(summarize(fx('vitest-fail.txt')).failed, 1);
});

test('named counts failing names across the whole output: an earlier block that failed is not lost (#4417 review I2)', () => {
  // two count blocks in one step (lefthook running several commands): the first failed, the last passed
  const r = summarize(['✖ x (1ms)', 'ℹ pass 1', 'ℹ fail 1', 'ok', 'ℹ pass 3', 'ℹ fail 0'].join('\n'));
  assert.equal(r.failed, 1); // #6730: the blocks add up (they were last-wins: the first block's failure showed only in named)
  assert.equal(r.named, 1); // so "no test failed" needs named 0 too
  assert.equal(summarize('ℹ pass 542\nℹ fail 0').named, 0);
  assert.equal(summarize('just some text').named, null);
});

test('afterCounts: the lines after the closing counts, else the last lines (#4417)', () => {
  // job 11551's tail: lefthook's program-script-tests, all passed, exit 1
  const lefthook = ['✔ last test (0.17ms)', 'ℹ tests 546', 'ℹ suites 25', 'ℹ pass 542', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 4', 'ℹ todo 0', 'ℹ duration_ms 116017.6063', '',
    'exit status 1                                      ', '  ────────────────────────────────────', 'summary: (done in 118.92 seconds)     ', '✗ program-script-tests (118.92 seconds)'].join('\n');
  assert.equal(summary.afterCounts(lefthook), 'exit status 1                                      \nsummary: (done in 118.92 seconds)     \n✗ program-script-tests (118.92 seconds)');
  assert.equal(summary.afterCounts('a\nb\nℹ pass 3\nℹ fail 0'), 'a\nb'); // nothing after: the last lines, not the counts
  // the reason printed before the closing block survives (review M1)
  assert.equal(summary.afterCounts(['Error: boom at teardown', 'ℹ tests 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 12.3'].join('\n')), 'Error: boom at teardown');
  assert.equal(summary.afterCounts('boom\n  12 │ code'), 'boom');
  assert.equal(summary.afterCounts(''), '');
});

test('node:test cancelled and todo counts are kept, and the cancelled tests named', () => {
  const out = ['✖ hangs (3.2ms)', "  'test did not finish before its parent and was cancelled'", 'ℹ tests 15', 'ℹ pass 12', 'ℹ fail 0', 'ℹ cancelled 3', 'ℹ skipped 0', 'ℹ todo 1'].join('\n');
  assert.equal(summarize(out).text, '12 passed, 0 failed, 3 cancelled, 0 skipped, 1 todo. Failing: hangs');
});

test('vitest output gives counts and the failing path', () => {
  assert.equal(summarize(fx('vitest-fail.txt')).text, '1 passed, 1 failed, 1 skipped. Failing: c.test.ts > suite > breaks on purpose');
});

test('TAP output works too', () => {
  assert.equal(summarize('ok 1 - a\nnot ok 2 - b\n# pass 1\n# fail 1').text, '1 passed, 1 failed, 0 skipped. Failing: b');
});

test('other output gives the last 5 lines', () => {
  const all = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  assert.equal(summarize(all.join('\n')).text, all.slice(25).join('\n'));
});

test('prettier frames are dropped, the error line stays', () => {
  const out = ['[error] x.ts: SyntaxError: Unexpected token (1:11)', '[error] > 1 | const x = = 1;', '[error]     |           ^', '[error]   2 | const y = 2;', '[error]   3 |', 'Error occurred when checking code style in the above file.'].join('\n');
  const t = summarize(out).text;
  assert.doesNotMatch(t, /\| /);
  assert.match(t, /SyntaxError: Unexpected token \(1:11\)/);
});

test('pnpm trailer lines do not hide the tsc error', () => {
  const out = ["src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.", 'C:\\r\\x\\packages\\y:', ' ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  @syn/x@0.0.0 check: `tsc`', 'Exit status 2', ' WARN  Local package.json exists, but node_modules missing'].join('\n');
  assert.match(summarize(out).text, /TS2322/);
});

test('a failed install keeps its cause line', () => {
  const out = [' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json', 'Exit status 1'].join('\n');
  assert.match(summarize(out).text, /ERR_PNPM_OUTDATED_LOCKFILE/);
});

test('a log that is all dropped lines still gives a summary', () => {
  assert.equal(summarize(' WARN  x\nExit status 1').text, 'Exit status 1');
  assert.equal(summarize('  301 │   expect(x)\n     ╰────').text, '(no output)');
});

test('a NUL byte is stripped (the board refuses it)', () => {
  assert.doesNotMatch(summarize('a\0b').text, /\0/);
});

test('lint output drops code-frame lines, so no source reaches the board', () => {
  const out = ['  x no-unused (a.ts:1)', '  301 │   expect(x)', '     ·  ───', '     ╰────', 'Found 3 warnings and 0 errors.'].join('\n');
  const t = summarize(out).text;
  assert.doesNotMatch(t, /[│·╰─]/);
  assert.ok(t.endsWith('Found 3 warnings and 0 errors.'));
});

test('at most 5 failing names', () => {
  const out = Array.from({ length: 8 }, (_, i) => `✖ t${i + 1} (1ms)`).join('\n') + '\nℹ pass 0\nℹ fail 8';
  assert.equal(summarize(out).text, '0 passed, 8 failed, 0 skipped. Failing: t1; t2; t3; t4; t5; and 3 more');
});

test('huge output stays within 1000 characters', () => {
  assert.ok(summarize('x'.repeat(5_000_000)).text.length <= 1000);
});

const samples = [
  'ghp_' + 'a1B2c3D4e5'.repeat(3),
  'Bearer abcdefghijklmnopqrstuvwxyz123',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc_def-123',
  'postgres://u:pw@h/db',
  'password=hunter2!x',
  '--token abc123',
  'ID 1234567890',
  'mail a.person@example.org',
  '+966 55 123 4567',
];
test('mask hides what the board would refuse', async () => {
  const sql = await freshDb();
  after(() => sql.end());
  for (const x of samples) {
    const m = mask(x);
    assert.ok(m.includes('[masked]'), x);
    const [r] = await sql`select cb._sensitive(${m}) as hit`;
    assert.equal(r!.hit, null, `${x} -> ${m}`);
  }
  const keep = '1 passed, 2 failed, ok a/b.test.ts 221ms 2147483647';
  assert.equal(mask(keep), keep);
});

test('logTail reads only the end', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'cb-tail-')), 'x.log');
  writeFileSync(p, 'a'.repeat(3_000_000) + '\nthe last line\n');
  const t = logTail(p);
  assert.ok(t.length <= 1_048_576);
  assert.ok(t.endsWith('the last line\n'));
});

test('a stray "Tests" line does not hide node counts', () => {
  const r = summarize('Tests skipped: no db\nℹ pass 5\nℹ fail 0');
  assert.equal(r.text, '5 passed, 0 failed, 0 skipped.');
  assert.equal(r.ran, 5);
});

test('cut keeps masked text within 1000 characters', () => {
  const emails = Array.from({ length: 200 }, () => 'a@b.cc').join(' ');
  const out = summary.cut('no tests ran: ' + mask(emails));
  assert.ok(out.length <= 1000);
  assert.ok(out.endsWith('…'));
});

test('a huge whitespace line is linear', () => {
  const t = Date.now();
  summarize(' '.repeat(1_000_000) + 'x');
  summarize('FAIL' + ' '.repeat(1_000_000) + 'x');
  assert.ok(Date.now() - t < 1000);
});

// #6697: a test run that skipped every test, or found no test file, is "nothing ran" whatever the tool
test('nothing ran: all skipped and no test file found, for node:test, vitest and jest (#6697)', () => {
  const vAll = ' Test Files  1 skipped (1)\n      Tests  3 skipped (3)\n   Start at  10:00:00\n   Duration  1.2s';
  assert.deepEqual([summarize(vAll).ran, summarize(vAll).skipped, summarize(vAll).none], [0, 3, false]);
  assert.equal(summarize('ℹ tests 4\nℹ pass 0\nℹ fail 0\nℹ skipped 4').skipped, 4);
  const vNone = 'filter: tests/nope.test.ts\ninclude: tests/**/*.test.ts\nNo test files found, exiting with code 0';
  assert.equal(summarize(vNone).none, true);
  assert.equal(summarize(vNone).ran, 0);
  const jNone = 'No tests found, exiting with code 0\nRun with `--passWithNoTests` to exit with code 0';
  assert.equal(summarize(jNone).none, true);
  const jAll = 'Test Suites: 1 skipped, 0 of 1 total\nTests:       3 skipped, 3 total\nSnapshots:   0 total\nTime:        0.5 s';
  assert.deepEqual([summarize(jAll).ran, summarize(jAll).skipped, summarize(jAll).text], [0, 3, '0 passed, 0 failed, 3 skipped.']);
  const jSome = 'Tests:       1 failed, 2 skipped, 4 passed, 7 total';
  assert.deepEqual([summarize(jSome).ran, summarize(jSome).failed, summarize(jSome).text], [5, 1, '4 passed, 1 failed, 2 skipped. Failing: ']);
  assert.equal(summarize(' Tests  2 passed | 3 skipped (5)').ran, 2, 'some ran: not nothing');
  assert.equal(summarize('lint: all good').none, false, 'output with no counts is not a test run');
});

test('the words for a run where nothing ran (#6697)', () => {
  assert.equal(summary.nothingRan({ ran: 0, skipped: 3, none: false }), 'nothing ran: all 3 skipped (a test that needs a database or a setting skips without it: does this recipe provide it?).');
  assert.equal(summary.nothingRan({ ran: 0, skipped: 1, none: false }), 'nothing ran: all 1 skipped (a test that needs a database or a setting skips without it: does this recipe provide it?).');
  assert.equal(summary.nothingRan({ ran: 0, skipped: 0, none: true }), 'nothing ran: no test file was found (check the file names and the recipe\'s folder).');
  assert.equal(summary.nothingRan({ ran: 0, skipped: 0, none: false }), 'nothing ran: no test ran.');
  assert.equal(summary.nothingRan({ ran: 2, skipped: 3, none: false }), null);
  assert.equal(summary.nothingRan({ ran: null, skipped: 0, none: false }), null, 'no counts: not a test run');
});
// #6697 (lead): a workspace run (pnpm -r) where one package ran tests and another found no test file is a pass
test('one package with counts and another with no test file is not "nothing ran" (#6697)', () => {
  const plain = ' RUN  v3.2.4 packages/a\n ✓ a.test.ts (5 tests)\n Test Files  1 passed (1)\n      Tests  5 passed (5)\n\n RUN  v3.2.4 packages/b\nNo test files found, exiting with code 0';
  assert.equal(summary.nothingRan(summarize(plain)), null);
  assert.equal(summarize(plain).text, '5 passed, 0 failed, 0 skipped.');
  const noneFirst = 'No test files found, exiting with code 0\n Test Files  1 passed (1)\n      Tests  5 passed (5)';
  assert.equal(summary.nothingRan(summarize(noneFirst)), null);
  // The counted package takes precedence over a workspace package with no files.
  const prefixed = 'packages/a test:       Tests  5 passed (5)\npackages/b test: No test files found, exiting with code 0\npackages/b test: Done';
  assert.equal(summary.nothingRan(summarize(prefixed)), null);
  const node = 'ℹ tests 5\nℹ pass 5\nℹ fail 0\nNo test files found, exiting with code 0';
  assert.equal(summary.nothingRan(summarize(node)), null);
});

// Reporter lines captured from pnpm 10.32.1 -r run test and Turbo 2.5.8 run test --ui=stream.
for (const [runner, lines] of Object.entries({
  pnpm: ['packages/a test:       Tests  2 passed (2)', 'packages/b test:       Tests  3 skipped (3)', 'packages/c test: No test files found, exiting with code 0'],
  turbo: ['@fixture/c:test: No test files found, exiting with code 0', '@fixture/b:test:       Tests  3 skipped (3)', '@fixture/a:test:       Tests  2 passed (2)'],
})) {
  test(`#6737: ${runner} counts packages and recognizes a standalone no-files result`, () => {
    assert.equal(summarize(lines.join('\n')).text, '2 passed, 0 failed, 3 skipped.');
    assert.equal(summarize(lines.find(l => l.includes('No test files'))!).none, true);
  });
}

test('#6737: interleaved node:test totals keep both packages’ cancelled and todo counts', () => {
  const lines = ['a:test: # pass 1', 'b:test: # pass 2', 'a:test: # fail 0', 'b:test: # fail 0',
    'a:test: # cancelled 1', 'b:test: # cancelled 2', 'a:test: # skipped 0', 'b:test: # skipped 0',
    'a:test: # todo 3', 'b:test: # todo 4'];
  const result = summarize(lines.join('\n'));
  assert.equal(result.ran, 3);
  assert.equal(result.failed, 3);
  assert.match(result.text, /7 todo/);
});

test('#6737: keep the package name on an error after its counts', () => {
  const text = 'packages/a test:       Tests  2 passed (2)\npackages/a test: post-test failed';
  assert.equal(summary.afterCounts(text), 'packages/a test: post-test failed');
  assert.equal(summarize('app:lint: no matching files').text, 'app:lint: no matching files');
});
// #6730: the count blocks add up, within a tool and across tools, so mixed output never reads as "nothing ran"
test('count blocks add up: two node:test blocks, two vitest runs, node:test then vitest, vitest then jest (#6730)', () => {
  const node2 = 'ℹ pass 2\nℹ fail 0\nℹ skipped 0\nok\nℹ pass 0\nℹ fail 0\nℹ skipped 3';
  assert.deepEqual([summarize(node2).ran, summarize(node2).skipped, summary.nothingRan(summarize(node2))], [2, 3, null]);
  const vit2 = '      Tests  4 passed (4)\n RUN  v3 packages/kb\n      Tests  3 skipped (3)';
  assert.equal(summarize(vit2).text, '4 passed, 0 failed, 3 skipped.');
  const mixed = 'ℹ pass 5\nℹ fail 0\nℹ skipped 0\n      Tests  3 skipped (3)';
  assert.equal(summarize(mixed).text, '5 passed, 0 failed, 3 skipped.');
  assert.equal(summary.nothingRan(summarize(mixed)), null, 'node:test ran 5: not "nothing ran: all 3 skipped"');
  const vj = '      Tests  1 failed | 2 passed (3)\n FAIL  a.test.ts > breaks\nTests:       4 passed, 4 total';
  assert.deepEqual([summarize(vj).ran, summarize(vj).failed, summarize(vj).text], [7, 1, '6 passed, 1 failed, 0 skipped. Failing: a.test.ts > breaks']);
  const allSkipped = 'ℹ pass 0\nℹ fail 0\nℹ skipped 1\n      Tests  2 skipped (2)';
  assert.equal(summary.nothingRan(summarize(allSkipped)), 'nothing ran: all 3 skipped (a test that needs a database or a setting skips without it: does this recipe provide it?).');
});

test('jest warning headers are not failing test names (#6730)', () => {
  assert.match(summarize('✖ Validation Warning: example (1ms)\nℹ pass 0\nℹ fail 1').text, /Failing: Validation Warning: example/);
  const out = ['● Validation Warning:', '  Unknown option "foo"', '● Deprecation Warning:', '  old option', '● suite › breaks', 'Tests:       1 failed, 2 passed, 3 total'].join('\n');
  assert.equal(summarize(out).text, '2 passed, 1 failed, 0 skipped. Failing: suite › breaks');
  assert.equal(summarize(['● Validation Warning:', 'Tests:       2 passed, 2 total'].join('\n')).named, 0);
});
