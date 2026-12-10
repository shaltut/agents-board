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

test('#7334: escaped Markdown in a Bash message precedes a quoted Python heredoc', () => {
  const command = [
    'gh pr comment 1 --body "Document \\`names\\`" | tail -1',
    'cd "demo"; python - <<\'EOF\'',
    "text = '''It\\'s an example",
    '`label` (example)',
    "Résumé'''",
    'print(text)',
    'EOF',
    'echo done',
  ].join('\n');
  const result = ask(command, 'bash');
  assert.equal(result.allow, true, result.reason);
});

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

// #6954, lead's ruling B: other commands in the same command line do not make the written body code. The body stays data
// to the built-name rule when no other word of the command names the written file. Any mention of it keeps the
// refusal: a run of it (node or python included), the name without its extension, the name split by quotes or a
// backslash, a glob, a $ or backtick that may spell it, or a mention before the heredoc (a loop runs it after the write)
const GLUED = 'git${s:="$(id)"}';
const WRITE = (body: string) => `cat > /tmp/x/editrows.mjs <<'EOF'\n${body}\nEOF`;
test('#6954: a data heredoc written to a file stays data when no other word of the command names that file', () => {
  const shut: string[] = [];
  for (const body of [BODY, GLUED]) for (const c of [
    `${WRITE(body)}\ngit status`,
    `${WRITE(body)}\npython3 other.py`,
    `${WRITE(body)}\nnode other.mjs && cb log 1 done`,
    `git status\n${WRITE(body)}`,
    `tee /tmp/x/editrows.mjs <<'EOF'\n${body}\nEOF\ngit diff --stat`,
  ]) for (const shell of SHELLS) { const r = ask(c, shell); if (!r.allow) shut.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c)} -> ${r.reason}`); }
  assert.deepEqual(shut, []);
});

test('#6954: any other word that names the written file keeps the body judged', () => {
  const open: string[] = [];
  for (const body of [BODY, GLUED]) for (const c of [
    `${WRITE(body)}\nnode /tmp/x/editrows.mjs`,
    `${WRITE(body)}\ncd /tmp/x && node editrows.mjs`,
    `${WRITE(body)}\nbash /tmp/x/editrows.mjs`,
    `${WRITE(body)}\nnode /tmp/x/editrows`,
    `${WRITE(body)}\nnode /tmp/x/EditRows.mjs`,
    `${WRITE(body)}\nnode /tmp/x/edit''rows.mjs`,
    `${WRITE(body)}\nnode /tmp/x/edit\\rows.mjs`,
    `${WRITE(body)}\nnode /tmp/x/*.mjs`,
    `${WRITE(body)}\nnode /tmp/x/edit?ows.mjs`,
    `${WRITE(body)}\nnode /tmp/x/{editrows,b}.mjs`,
    `${WRITE(body)}\nnode "$F"`,
    `${WRITE(body)}\nnode \`ls /tmp/x | head -1\``,
    `${WRITE(body)}\nbash <<'X'\nnode /tmp/x/editrows.mjs\nX`,
    `node /tmp/x/editrows.mjs\n${WRITE(body)}\ngit status`,
    `tee /tmp/x/a1.txt /tmp/x/editrows.mjs <<'EOF'\n${body}\nEOF\nnode /tmp/x/editrows.mjs`,
    // a written name the guard cannot know: a glob (bash expands a redirect target that matches one file)
    `cat > /tmp/x/edit*.mjs <<'EOF'\n${body}\nEOF\ngit status`,
  ]) for (const shell of SHELLS) if (ask(c, shell).allow) open.push(`${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});
