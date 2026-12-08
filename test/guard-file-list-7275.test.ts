import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const paths = [
  'test/guard-agy.test.ts',
  'test/guard-assignment-speed-7233.test.ts',
  'test/guard-backtick-desync.test.ts',
  'test/guard-backtick-fresh-env.test.ts',
  'test/guard-bash-line-join.test.ts',
  'test/guard-bash-name-case-7247.test.ts',
  'test/guard-bash-quote-redirect.test.ts',
  'test/guard-bash53-funsub.test.ts',
  'test/guard-built-setter-name.test.ts',
  'test/guard-caps.test.ts',
  'test/guard-carried-assignment.test.ts',
  'test/guard-case-external.test.ts',
  'test/guard-codex.test.ts',
  'test/guard-cursor.test.ts',
  'test/guard-dq-subst-apostrophe.test.ts',
  'test/guard-even-backslash-eol.test.ts',
  'test/guard-exe-suffix.test.ts',
  'test/guard-fed-quoted-push.test.ts',
  'test/guard-fence-agents.test.ts',
  'test/guard-fence-comma.test.ts',
];
const list = '/scratch/ch7260-aa';
for (const [label, files] of [
  ['literal paths', paths.join(' ')],
  ['list file', '$(cat "$S/ch7260-aa")'],
]) {
  test('#7275: reported builder guard accepts ' + label, () => {
    const reads: string[] = [];
    const result = evaluate({
      tool: 'shell', shell: 'bash', role: 'builder', cwd: '/repo', freshShell: true,
      command: 'cd /workspace && S=/scratch && cb run guard --pr 732 --files ' + files + ' --card 7260 2>&1 | tail -1',
      readScript(path: string) {
        reads.push(path);
        return path === list ? paths.join('\n') + '\n' : null;
      },
    });
    console.log({ label, reads, result });
    assert.equal(result.allow, true, result.reason);
  });
}
