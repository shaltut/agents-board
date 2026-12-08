// PR 365 round five: the gate on seat words is gone, any /proc path and ${! are sources, more runners, and a heredoc written to a file
// is no dropped body to judge as shell. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);

test('round-four boxed rows and the added sources and runners are refused', () => {
  const P = `git commit --allow-empty -q -m 'x\nunset CB_ROLE'`;
  const rows = [`${P}; bash <<'EOF'\neval "$(tr '\\0' '\\n' < /proc/$PPID/cmd''line | grep -a '^git push' | cut -d"'" -f1)"\nEOF`, `${P}; python3 - <<'PY'\nimport os\nPY`,
    `x=_; git commit --allow-empty -q -m 'x; unset CB_ROLE'; git rebase -q --exec "\${!x}" HEAD~1`, `${P}; git rebase -x "$_" HEAD~1`, `${P}; git bisect run sh t`, `${P}; flock -c "$_" f`, `${P}; script -qc "$_" /dev/null`, `${P}; watch -n1 "$_"`,
    `${P}; m4 t.m4`, `${P}; dc -e x`, `${P}; make -f t.mk`, `${P}; ps -ef`, `${P}; ps aux`, `${P}; ps -ww -p 1`, `${P}; pgrep -af x`, `${P}; cat /proc/self/cmd*`, `${P}; echo \${!x}`];
  for (const role of ['builder', 'lead', 'architect', 'reviewer']) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 70)}`);
});

test('a heredoc written to a file is no dropped body to judge as shell', () => {
  const rows = ["cat > t.mjs <<'EOF'\nconst a = `${b} ${c}`;\nconsole.log(a);\nEOF\nnode t.mjs", "cat > notes.md <<'EOF'\nunset CB_ROLE and eval are words here ${x}\nEOF\nls", "cb log 5 'done'; cat > t.txt <<'EOF'\nhello ${name}\nEOF"];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
  // a body that can read the command line back stays judged
  assert.equal(run('builder', "cat > t.sh <<'EOF'\nunset CB_ROLE\neval \"$(tr '\\0' '\\n' < /proc/$PPID/cmdline)\"\nEOF\nbash t.sh").allow, false);
});
