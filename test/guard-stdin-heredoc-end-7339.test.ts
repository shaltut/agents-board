// #7339 (B7, twice): where the tool keeps a stdin open (Codex, stdin: true), python3 - <<'PY' ... PY was refused as an interactive session. The rule read the
// heredoc's end line (PY) as a command: PY is py, the Python launcher, with no script. Bash never runs an end line, so it is left out of what the session rule
// reads, for a heredoc written with a quoted delimiter (the ones the guard places with its own reader). What stays: a command AFTER the end line, a body line that is
// a session, and a << that is only text in a string. Loosening: only an end line that spells a session program, which no shell runs. Pure: asked, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, stdin: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const ALLOWED = [
  // B7's two refusals, and the same script under each delimiter that is a program name
  "python3 - <<'PY'\nprint(1)\nPY", "python3 - <<'PY'\nimport sys\nprint(sys.argv)\nPY", "python3 <<'PY'\nprint(1)\nPY", "python - <<'PY'\nprint(1)\nPY", "py - <<'PY'\nprint(1)\nPY",
  "python3 - <<'py'\nprint(1)\npy", "python3 - <<'PYTHON'\nprint(1)\nPYTHON", "python3 - <<'SCRIPT'\nprint(1)\nSCRIPT", "python3 - <<\"PY\"\nprint(1)\nPY", "python3 -u - <<'PY'\nprint(1)\nPY",
  "python3 - arg <<'PY'\nprint(1)\nPY", "cd x && python3 - <<'PY'\nprint(1)\nPY", "python3 - <<-'PY'\n\tprint(1)\n\tPY", "sh <<'PY'\necho hi\nPY", "bash <<'SCRIPT'\necho hi\nSCRIPT",
  // a command after the end line is judged as ever, and so is what the other delimiters did already
  "python3 - <<'PY'\nprint(1)\nPY\npython3 x.py", "python3 - <<'EOF'\nprint(1)\nEOF", "python3 - <<'PY'\nprint(1)\nPY\necho done",
];
const REFUSED = [
  // a session after the end line, or in the heredoc
  "python3 - <<'PY'\nprint(1)\nPY\npython3", "python3 - <<'PY'\nprint(1)\nPY\npy", "python3 - <<'PY'\nprint(1)\nPY\nssh host", "python3 - <<'PY'\nprint(1)\nPY\nscript", "python3 - <<'PY'\nprint(1)\nPY\nvim",
  "bash <<'PY'\nssh host\nPY\npy", "python3 - <<'PY'\nprint(1)\nPY\npsql",
  // the guard's own end-line check: a header it does not read as bash does keeps the line
  "echo \"<<'PY'\"\nPY", "echo '<<\"py\"'\npy", "echo \"<<'PY'\nPY\"\npy",
  // no heredoc at all
  'python3', 'python3 -', 'python3 -i', 'py', 'script', 'PY', "cat <<'X' | python3\nprint(1)\nX\npy",
];

test('#7339: with a stdin, a heredoc whose end line spells a program (PY, py, PYTHON, SCRIPT) is no interactive session', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
});

test('#7339: a session after the end line, in the body or with no heredoc is still refused with a stdin', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});

test('#7339: without a stdin (Claude) and with no role, nothing changes', () => {
  for (const c of ALLOWED) assert.equal((evaluate({ tool: 'shell', command: c, role: 'builder', shell: 'bash', protectedBranches: ['main'] } as never) as { allow: boolean }).allow, true, c);
  for (const c of ['py', 'python3', "python3 - <<'PY'\nprint(1)\nPY\npy"]) assert.equal((evaluate({ tool: 'shell', command: c, shell: 'bash', stdin: true, protectedBranches: ['main'] } as never) as { allow: boolean }).allow, true, c);
});
