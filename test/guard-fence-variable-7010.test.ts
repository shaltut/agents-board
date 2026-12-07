// #7010: a fenced path held in a shell variable was written past the fence (f=.claude/settings.json; echo x >> $f): the fence
// read only the written word, $f. A variable set to a literal in the same command is read as its value, and a write target
// the shell fills in from a variable the command does not set is refused where the command names a fenced path
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') =>
  evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

test('#7010: a write through a variable that holds a fenced path is refused', () => {
  const rows = [
    'f=.claude/settings.json; echo x >> $f',
    'f=~/.claude-board/guard/core.mjs; echo x >> $f',
    'f=.claude/settings.json; echo x >> "${f}"',
    'f=.claude/settings.json && echo x > $f',
    'export f=.claude/settings.json; echo x > "$f"',
    'f=".claude/settings.json"; echo x | tee $f',
    'f=.claude/settings.json; cp /tmp/x $f',
    'f=.claude/settings.json; sed -i s/a/b/ $f',
    'd=.claude; f=$d/settings.json; echo x > $f',
  ];
  const wrong = rows.filter((c) => ask(c).allow);
  assert.deepEqual(wrong, []);
});

test('#7010: a variable that holds an ordinary path, or a read of a fenced one, stays allowed', () => {
  const rows = [
    'f=notes.txt; echo x >> $f',
    'f=.claude/skills/x.md; echo hi > $f',
    'f=.claude/settings.json; cat $f',
    'out=build.log; echo x > $out',
    'echo x >> $f',
    'echo "$HOME" > out.txt',
    'x=1; echo "$x" > out.txt',
    // R2 round 2 on PR 606: $f is never set in the command, so it is as unknown as in echo x >> $f alone. Naming a
    // fenced path elsewhere does not make it the target
    'echo .claude/settings.json; echo x >> $f',
  ];
  const wrong = rows.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason}`);
  assert.deepEqual(wrong, []);
});

const bash = (command: string) =>
  evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

// R2 on PR 606: a single-quoted value that still holds $f is literal. Filling it grows the text until the guard errors
test('#7010: a value that still names a variable is not filled', () => {
  const t0 = performance.now();
  const open = bash("p='[$p]'; echo hi");
  const ms = performance.now() - t0;
  assert.equal(open.allow, true, open.reason);
  assert.ok(ms < 500, `a self-reference that is not a write took ${Math.round(ms)} ms`);
  for (const c of ["f='x$f'; echo x > $f", "f='$f$f'; echo x > $f"]) {
    const start = performance.now();
    const got = bash(c);
    const took = performance.now() - start;
    assert.equal(got.allow, false, c);
    assert.match(got.reason ?? '', /^the fence/, `${c} :: ${got.reason}`);
    assert.ok(took < 500, `${c} took ${Math.round(took)} ms`);
  }
});

// the same fill used to walk the whole command once per assignment
test('#7010: filling many literal assignments stays linear', () => {
  let text = '';
  for (let i = 0; i < 32000; i++) text += `v${i}=1;`;
  text += 'echo $v1 > o';
  const t0 = performance.now();
  const got = bash(text);
  const ms = performance.now() - t0;
  assert.equal(got.allow, true, got.reason);
  assert.ok(ms < 2500, `32000 assignments took ${Math.round(ms)} ms`);
});

// a write target the command fills from something other than a literal, while a fenced path is named
test('#7010: a write through a variable the command fills from a non-literal is refused when a fenced path is named', () => {
  const f = '.claude/settings.json';
  const rows = [
    `for f in ${f}; do cp /tmp/x $f; done`,
    `f=$(printf %s ${f}); cp /tmp/x "$f"`,
    `read f <<< ${f}; cp /tmp/x $f`,
    `for f in ${f}; do echo x > $f; done`,
    `f=$(printf %s ${f}); echo x > "$f"`,
    `read f <<< ${f}; echo x | tee "$f"`,
    `for f in ${f}; do echo x >| $f; done`,
    `for f in ${f}; do echo x &>> $f; done`,
    `for f in ${f}; do dd if=/tmp/x of=$f; done`,
    `printf -v f %s ${f}; echo x > "$f"`,
    `mapfile -t a <<< ${f}; echo x > "$a"`,
    `read -r -d "" f <<< ${f}; cp /tmp/x "$f"`,
    // R2 round 1: through a literal, every writer form
    `f=${f}; mv /tmp/x $f`,
    `f=${f}; dd if=/tmp/x of=$f`,
    `f=${f}; ln -sf /tmp/x $f`,
    `f=${f}; echo x 1>>$f`,
    `f=${f}; echo x &>>$f`,
    `f=${f}; echo x >| $f`,
    'f=.cl; echo x > ${f}aude/settings.json',
    `f=${f}; python3 -c "open('$f','w')"`,
  ];
  const wrong = rows.filter((c) => {
    const got = bash(c);
    return got.allow || !/^the fence/.test(got.reason ?? '') ? `${c} :: ${got.reason}` : '';
  }).filter(Boolean);
  assert.deepEqual(wrong, []);
});

// R2 round 2 on PR 606: the fenced file is only read and the output goes to a variable the command never sets. The fence
// keeps reads open, and main allows these
test('#7010: a read of a fenced file whose output goes to an unset variable stays allowed', () => {
  const rows = [
    'cat .claude/settings.json > "$OUT"',
    'jq . .claude/settings.json > "$out"',
    'grep hooks .claude/settings.json | tee "$LOG"',
    'diff .claude/settings.json "$HOME/other.json" > "$r"',
    'cat .claude/settings.json; echo done > "$LOG"',
    // a loop or a read elsewhere in the command does not make an unset target its own
    'for x in a b; do cat .claude/settings.json > "$LOG"; done',
    'read n; cat .claude/settings.json > out.txt',
  ];
  const wrong = rows.filter((c) => !bash(c).allow).map((c) => `${c} :: ${bash(c).reason}`);
  assert.deepEqual(wrong, []);
});

// the target check reads each name once per segment
test('#7010: the write-target check stays linear', () => {
  for (const text of [
    `read ${'x '.repeat(50000)}; cat .claude/settings.json > "$OUT"`,
    `for f in a; do :; done; ${'echo $g > o; '.repeat(15000)}cat .claude/settings.json`,
  ]) {
    const t0 = performance.now();
    const got = bash(text);
    const ms = performance.now() - t0;
    assert.equal(got.allow, true, got.reason);
    assert.ok(ms < 2500, `${text.length} chars took ${Math.round(ms)} ms`);
  }
});
