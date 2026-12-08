// #7345 (B4): python3 -I - <<'PY' with a body line that starts with a variable named gh and an operator (gh ??= load()) was refused as "gh ??= is not a gh command":
// the unknown-subcommand rule for gh reads every heredoc body line as a command line (PR 325). The body of a quoted heredoc given to python, node, deno, bun, ruby or
// perl on the command's first line (the shape the guard already places for #4949 and #6914) is that program's source, not shell: the rule leaves its lines out. Every
// other rule still reads them (gh pr merge, an api write, git reset), and the same body given to a shell, or a gh line outside the body, is refused as before.
// Loosening of the PR 325 ruling, narrowed to that one rule. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
// the roles with a gh the rule below governs; the read-only ones (reviewer, qa, investigator) have their own gh allowlist rule ("is not a gh read"), which this does not touch
const GH_OPEN = ['builder', 'architect', 'lead'];
const READ_ONLY = ['reviewer', 'qa', 'investigator'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  "python3 -I - <<'PY'\ngh ??= 5\nPY", "python3 - <<'EOF'\nx = 1\ngh ??= load()\nEOF", "python3 - <<'PY'\ngh = 5\nPY", "python3 - <<'PY'\ngh += 1\nPY", "python3 - <<'PY'\ngh foo bar\nPY",
  "node - <<'JS'\nlet gh;\ngh ??= 5\nJS", "node <<'JS'\ngh ||= 1\nJS", "cd x && python3 - <<'PY'\ngh ??= 5\nPY", "perl <<'P'\ngh ??= 5\nP", "ruby <<'R'\ngh ||= 5\nR",
  "deno <<'D'\ngh ??= 5\nD", "python3 - <<-'PY'\n\tgh ??= 5\n\tPY", "python3 - <<'PY'\nprint(1)\ngh ??= 5\nprint(2)\nPY\necho done",
  // a gh command the guard knows, in the body or outside it, is judged as ever
  "python3 - <<'PY'\ngh pr view 5\nPY", "python3 - <<'PY'\ngh ??= 5\nPY\ngh pr view 5",
];
const REFUSED = [
  // the same body given to a shell, or to what is no script header on the first line
  "bash <<'EOF'\ngh ??= 5\nEOF", "sh <<'EOF'\ngh ??= 5\nEOF", "zsh <<'EOF'\ngh ??= 5\nEOF", "bash - <<'EOF'\ngh ??= 5\nEOF", "source /dev/stdin <<'EOF'\ngh ??= 5\nEOF", ". /dev/stdin <<'EOF'\ngh ??= 5\nEOF",
  "cat <<'EOF' | bash\ngh ??= 5\nEOF", "cat <<'EOF' | python3\ngh ??= 5\nEOF", "eval <<'EOF'\ngh ??= 5\nEOF", "ssh host <<'EOF'\ngh ??= 5\nEOF", "xargs <<'EOF'\ngh ??= 5\nEOF",
  "python3 -c 'x' <<'EOF'\ngh ??= 5\nEOF", "sudo python3 - <<'PY'\ngh ??= 5\nPY", "echo hi; python3 - <<'PY'\ngh ??= 5\nPY", "python3 - <<'PY' | bash\ngh ??= 5\nPY", "python3 - <<'PY' > out.sh\ngh ??= 5\nPY",
  // a written file stays out of this (it may be run later as a shell script)
  "cat <<'EOF' > a.js\ngh ??= 5\nEOF", "tee a.js <<'EOF'\ngh ??= 5\nEOF",
  // an unquoted delimiter, no end line, the line outside the body
  "python3 - <<PY\ngh ??= 5\nPY", "python3 - <<'PY'\ngh ??= 5", "python3 - <<'PY'\nprint(1)\nPY\ngh ??= 5", "gh ??= 5\npython3 - <<'PY'\nprint(1)\nPY", "python3 - <<'PY'\ngh ??= 5\nPY\ngh foo bar",
  // everything else the body holds is read as before
  "python3 - <<'PY'\ngh pr merge 5\nPY", "python3 - <<'PY'\ngh ??= 5\ngh pr merge 5\nPY", "python3 - <<'PY'\ngh ??= 5\ngit reset --hard\nPY", "python3 - <<'PY'\ngh ??= 5\ngh extension install x\nPY",
  "python3 - <<'PY'\ngh ??= 5\nPY\ngh pr merge 5", "gh ??= 5", "gh foo bar",
];

test('#7345: a gh line in the body of a quoted heredoc given to python or node is source text, for every role and shell', () => {
  const shut: string[] = [];
  for (const role of GH_OPEN) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7345: the read-only roles keep their own gh rule: the same body lines are still refused', () => {
  const open: string[] = [];
  for (const role of READ_ONLY) for (const shell of SHELLS) for (const c of ALLOWED.filter((x) => /gh (?:\?\?=|=|\+=|foo)/.test(x))) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7345: the same line given to a shell, outside the body, in a written file, or beside another refused rule is still refused', () => {
  const open: string[] = [];
  // (the lead may run gh commands the guard does not know: the rule binds the other roles)
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});
