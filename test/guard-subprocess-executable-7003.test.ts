import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7003 (found reviewing PR 510): subprocess's executable= keyword names the program and the list's first element becomes argv[0],
// so subprocess.run(["push", "-f", "origin", "feat"], executable="/usr/bin/git") runs git with argv push -f origin feat: a force
// push. The list was read as push -f origin feat and the path as a separate string. With executable=, the program joins the front of
// the list without its first element, wherever the keyword stands. Pure: each string is only asked of the guard, never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const Q = "'";
const py = (code: string) => `python3 -c ${Q}import subprocess; ${code}${Q}`;

test('#7003: executable= puts the program in front of the list; the list\'s first element is argv zero', () => {
  const refused = [
    py(`subprocess.run(["x", "push", "-f", "origin", "feat"], executable="/usr/bin/git")`),
    py(`subprocess.run(["x", "push", "-f", "origin", "feat"], executable="/usr/bin/git", check=True)`),
    py(`subprocess.run(executable="/usr/bin/git", args=["x", "push", "-f", "origin", "feat"])`),
    py(`subprocess.Popen(["x", "push", "origin", "main"], executable="/usr/bin/git")`),
    py(`subprocess.check_call(["x", "pr", "merge", "5"], executable="/usr/bin/gh")`),
    `python3 -c "import subprocess; subprocess.run(['x', 'push', '-f', 'origin', 'feat'], executable='/usr/bin/git')"`,
    `python3 - <<${Q}E${Q}\nimport subprocess\nsubprocess.run(\n    ["x", "push", "-f", "origin", "feat"],\n    executable="/usr/bin/git",\n)\nE`,
  ];
  for (const c of refused) assert.equal(ask(c).allow, false, c);
});

test('#7003: a harmless list with executable=, and the same lists without it, stay allowed', () => {
  const allowed = [
    py(`subprocess.run(["x", "status", "--short"], executable="/usr/bin/git")`),
    py(`subprocess.run(["x", "-la"], executable="/bin/ls")`),
    py(`subprocess.run(["git", "status", "--short"])`),
    py(`subprocess.run(["x", "log"], executable="/usr/bin/git", check=True)`),
  ];
  for (const c of allowed) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
  assert.equal(ask(py(`subprocess.run(["x", "pr", "merge", "5"], executable="/usr/bin/gh")`), 'lead').allow, true, 'a lead merges');
});
