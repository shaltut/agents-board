// #7006: a quoted heredoc body is text bash never expands. Written to a file by cat or tee, or read by a gh/cb message,
// a JS body with template expressions was refused by the built-name rule as a name built with a substitution.
// Ruling B: only those. A cat or tee with no file target keeps its body read (the terminal sees it), so the
// positional-words pin stays refused. An unquoted body, a quoted one any other command reads, and a file run after
// it is written stay judged (R2 on PR 580: fail closed).
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
const ask = (command: string, shell?: string, role = 'builder') => evaluate({ tool: 'shell', command, role, shell } as never) as Verdict;
const SHELLS = ['bash', undefined];
// the body line that was refused: a JS template string quoting a shell line with a heredoc and ${ } in double quotes
const BODY = [
  "const T = '`';",
  'const rows = {',
  '  ok: `python3 x.py <<\'E\'\\nprint("a ${T}x${T}")\\nE`,',
  '};',
].join('\n');

test('#7006: a quoted heredoc body that cat or tee writes to a file, or a message reads, is data to the built-name rule', () => {
  const shut: string[] = [];
  for (const c of [
    `cat > /tmp/x/p.mjs <<'EOF'\n${BODY}\nEOF`,
    `cat <<'EOF' > /tmp/x/p.mjs\n${BODY}\nEOF`,
    `tee /tmp/x/p.mjs <<"EOF"\n${BODY}\nEOF`,
    `tee -a /tmp/x/p.mjs <<"EOF"\n${BODY}\nEOF`,
    `cb log 1 <<'EOF'\n${BODY}\nEOF`,
    `gh pr comment 5 --body-file - <<'EOF'\n${BODY}\nEOF`,
  ]) for (const shell of SHELLS) { const r = ask(c, shell); if (!r.allow) shut.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c.slice(0, 50))} -> ${r.reason}`); }
  assert.deepEqual(shut, []);
});

test('#7006: a cat or tee with no file target keeps the heredoc body read', () => {
  const open: string[] = [];
  for (const c of [
    `cat <<'EOF'\n${BODY}\nEOF`,
    `cat <<"EOF"\n${BODY}\nEOF`,
    `tee <<'EOF'\n${BODY}\nEOF`,
    `cat > $OUT <<'EOF'\n${BODY}\nEOF`,
    `cat > /dev/stdout <<'EOF'\n${BODY}\nEOF`,
    `cat <<"EOT"\nr$(true "\\\\")m\nEOT`,
  ]) for (const shell of SHELLS) if (ask(c, shell).allow) open.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c.slice(0, 60))}`);
  assert.deepEqual(open, []);
});

test('#7006: an unquoted body, a body another command reads, and a file run after it is written stay judged', () => {
  const B = 'g${x}it push -f origin feat';
  const open: string[] = [];
  for (const c of [
    `cat > /tmp/x/p.sh <<EOF\n$(${B})\nEOF`,
    `bash <<'EOF'\n${B}\nEOF`,
    `python3 x.py <<'EOF'\n${B}\nEOF`,
    `cat > /tmp/x/p.mjs <<'EOF'\n${BODY}\nEOF\nnode /tmp/x/p.mjs`,
    `${B}`,
  ]) for (const shell of SHELLS) if (ask(c, shell).allow) open.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});
