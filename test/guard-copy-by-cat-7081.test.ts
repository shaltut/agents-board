import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7081: git, gh or az copied by a reader and a write (cat /usr/bin/gh > g; chmod +x g; ./g pr merge 5), not by cp, mv or ln,
// runs under another name past every rule that names the program. Same family as #6972, which reads the copiers.
type V = { allow: boolean; kind?: string; reason?: string };
const sh = (command: string, role = 'builder'): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as V;

test('a reader of git, gh or az whose output is written to a file is refused, in every role', () => {
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    for (const c of [
      'cat /usr/bin/gh > g',
      'cat /usr/bin/gh >g',
      'cat /usr/bin/gh >> g',
      'cat /usr/bin/gh 1> g',
      'cat /usr/bin/gh &> g',
      'cat > g < /usr/bin/gh',
      'cat $(which gh) > g',
      'cat "$(command -v git)" > /tmp/g',
      'cat `which az` > z',
      'cat /usr/bin/g? > g',
      'P=/usr/bin/gh; cat "$P" > g',
      'cat /usr/bin/gh | tee g',
      'cat /usr/bin/gh | tee -a g',
      'tee g < /usr/bin/gh',
      'cat /usr/bin/gh | dd of=g',
      'dd if=/usr/bin/gh of=g',
      'dd if=/usr/bin/gh > g',
      'head -c 99999999 /usr/bin/az > z',
      'tail -c +1 /usr/bin/az > z',
      'sed "" /usr/bin/gh > g',
      'base64 /usr/bin/gh | base64 -d > g',
      'xxd -p /usr/bin/gh | xxd -r -p > g',
      'cat /usr/bin/gh | cat > g',
      'cat /usr/bin/gh > g; chmod +x g; ./g pr merge 5',
      'bash -c "cat /usr/bin/gh > g"',
      'cat /usr/bin/gh.exe > g.exe',
      'cat gh > g',
    ]) {
      const v = sh(c, role);
      assert.equal(v.allow, false, `${role}: ${c}`);
    }
  }
});

test('the refusal says what to do', () => {
  const v = sh('cat /usr/bin/gh > g');
  assert.match(v.reason ?? '', /copy.*git, gh or az.*under another name/);
  assert.match(v.reason ?? '', /cp \/usr\/bin\/gh \/tmp\//);
});

test('reading the program without writing a file stays allowed; so do copies of other files', () => {
  for (const c of [
    'cat /usr/bin/gh | head -c 4',
    'cat /usr/bin/gh > /dev/null',
    'cat /usr/bin/gh 2> err.txt',
    'cat /usr/bin/gh 2>&1 | head -c 4',
    'file /usr/bin/gh',
    'cat gh.md > out.md',
    'cat docs/git.md > g',
    'cat docs/az-notes.txt | tee out.txt',
    'echo gh > notes.txt',
    'echo x | tee git',
    'git log > out.txt',
    'cat $(git ls-files) > all.txt',
    'cat $(git rev-parse --show-toplevel)/README.md > readme.txt',
    'sed -n 1,5p README.md > head.txt',
    'dd if=in.bin of=out.bin',
    'grep gh notes.txt > hits.txt',
  ]) {
    const v = sh(c);
    assert.equal(v.allow, true, `${c}: ${v.reason}`);
  }
});

// The write check reads the whole line: it runs once per line, not once per reader (20,000 `cat a > b;` took 5x as long as before,
// each cat reading the 220 KB line again). How the time grows, not a clock total: each at k and at 2k times its size; linear work
// grows by about 2, over 3.2 on a run of 300 ms or more is not linear (as test/guard-quoted-substitution-seat.test.ts)
test('long runs of readers and writes are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['cat and a redirect', (k) => 'cat a > b; '.repeat(20000 * k)],
    ['cat into tee', (k) => 'cat a | tee b; '.repeat(7500 * k)],
    ['dd', (k) => 'dd if=a of=b; '.repeat(7500 * k)],
    ['reader words', (k) => 'cat ' + 'a '.repeat(50000 * k) + '> f'],
  ];
  const time = (command: string) => {
    const from = performance.now();
    sh(command);
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});
