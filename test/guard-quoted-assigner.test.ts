// #7046: the word local inside a quoted string is text. Matching it as an assigner made that string's closing
// quote open another, so a later parameter was read as a name the guard cannot read. A real assigner stays refused.
// Pure: every string is only asked of the guard, none is run. The script is not copied in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, script = false) => evaluate({
  tool: 'shell', command: script ? 'bash run.sh' : command, role: 'builder', shell: 'bash', protectedBranches: ['main'],
  readScript: script ? (p: string) => (p.endsWith('run.sh') ? command : null) : undefined,
}) as { allow: boolean; reason?: string };

const MIN = 'echo "local x"\necho "$id"\n';
// the 36-47 window reduced to these four lines, and no fewer: a quoted local, then a later parameter
const WINDOW = [
  'echo "mode: local (X=1)"',
  '[ "${QN:-0}" -gt 100 ] && LEAN=1 && echo "lean: $QN jobs queued"',
  'job() { local tag=$1; shift; local n out id',
  'for n in 1 2 3; do out=$(cb run "$@" --sha $H); id=$(echo "$out" | tr -d x); [ -n "$id" ] && break; done',
].join('\n') + '\n';

test('#7046: a quoted local, then a later parameter, is not a seat-variable change', () => {
  for (const command of [MIN, WINDOW]) for (const script of [false, true]) {
    const got = ask(command, script);
    assert.equal(got.allow, true, `${script ? 'script' : 'typed'}: ${got.reason}`);
  }
});

test('#7046: a real assigner of a name the guard cannot read stays refused', () => {
  const refused = ['export ${R}_ROLE=lead', 'declare -n r=$x', 'declare -n r=CB_ROLE', 'local ${R}_ROLE=1', 'echo "$(export CB_ROLE=lead)"',
    // R2 on 626: a quoted program a shell runs is code, so its assigners count
    `sh -c 'n=CB_ROLE; export "$n"=lead; cb whoami'`, `bash -c 'n=CB_ROLE; declare -x "$n"=lead; cb whoami'`, `ssh host 'export "$n"=v'`,
    `bash -c "n=CB_ROLE; export \\"\\$n\\"=lead"`, `sh -c "echo 'local x'; export \\"\\$n\\"=lead"`];
  const differ: string[] = [];
  for (const command of refused) for (const script of [false, true]) {
    const got = ask(command, script);
    if (got.allow || !/CB_ROLE or CB_AGENT/.test(got.reason ?? '')) differ.push(`${script ? 'script' : 'typed'} allowed or other: ${command} → ${got.reason ?? 'allow'}`);
  }
  assert.deepEqual(differ, []);
});

// each quoted string is read once per level, so twice the text stays well under four times the time
test('#7046: many quoted assigners, and quotes nested in quotes, are read in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['quoted locals', (k) => 'echo "local x"; '.repeat(6000 * k) + 'echo "$id"'],
    ['quoted programs', (k) => `sh -c 'local x; echo "local y"'; `.repeat(4000 * k)],
    ['nested quotes', (k) => 'echo "local ' + `'local "x" ' `.repeat(6000 * k) + '"'],
  ];
  const time = (command: string) => { const from = performance.now(); ask(command); return performance.now() - from; };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    const t1 = time(make(1)), t2 = time(make(2));
    const line = `${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms, ${(t2 / Math.max(t1, 20)).toFixed(2)}x`;
    console.log(line);
    if (t2 >= 2000 || (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2)) slow.push(line);
  }
  assert.deepEqual(slow, []);
});
