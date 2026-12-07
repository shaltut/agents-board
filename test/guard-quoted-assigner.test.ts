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
  const refused = ['export ${R}_ROLE=lead', 'declare -n r=$x', 'declare -n r=CB_ROLE', 'local ${R}_ROLE=1', 'echo "$(export CB_ROLE=lead)"'];
  const differ: string[] = [];
  for (const command of refused) for (const script of [false, true]) {
    const got = ask(command, script);
    if (got.allow || !/CB_ROLE or CB_AGENT/.test(got.reason ?? '')) differ.push(`${script ? 'script' : 'typed'} allowed or other: ${command} → ${got.reason ?? 'allow'}`);
  }
  assert.deepEqual(differ, []);
});
