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
    // not set in the command, and a fenced path named elsewhere in it: the target cannot be resolved
    'echo .claude/settings.json; echo x >> $f',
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
  ];
  const wrong = rows.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason}`);
  assert.deepEqual(wrong, []);
});
