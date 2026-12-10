// #6969: a reviewer on a seat with an open stdin (Codex) posted a review with gh pr comment --body-file - and a quoted
// heredoc. The body quoted a SQL lookup in Markdown backticks, starting with the word select, and the #4626 session rule
// read that text as bash's select loop (which reads the seat's stdin). A quoted heredoc body is data the shell never runs.
// A real interactive client stays refused, and so does an unquoted body whose substitutions the shell does run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'reviewer') =>
  evaluate({ tool: 'shell', command, role, stdin: true, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const BODY = 'Findings:\n\n1. The lookup `select id, status from cb.tasks where id = $1` reads the row twice.\n\nselect * from cb.jobs is fine here too.\n';

test('#6969: a quoted heredoc body fed to gh is data, whatever SQL or session words it quotes', () => {
  const rows = [
    `gh pr comment 576 --body-file - <<'REVIEW_BODY'\n${BODY}REVIEW_BODY`,
    `gh pr comment 576 --body-file - <<"REVIEW_BODY"\n${BODY}REVIEW_BODY`,
    `gh pr review 576 --comment --body-file - <<'E'\n\`psql\` and \`python\` and \`ssh host\` and \`select x in a b\`\nE`,
    `cat <<'E' > review.md\nselect 1;\nE`,
  ];
  const wrong = rows.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason}`);
  assert.deepEqual(wrong, []);
});

test('#6969: a real interactive session stays refused, also beside a quoted heredoc', () => {
  const rows = [
    'psql',
    'select x in a b; do echo $x; done',
    `gh pr comment 576 --body-file - <<'E'\nselect 1\nE\npsql`,
    `psql; gh pr comment 576 --body-file - <<'E'\nselect 1\nE`,
    // unquoted: the shell runs the substitutions in the body
    `gh pr comment 576 --body-file - <<E\n$(psql)\nE`,
    `gh pr comment 576 --body-file - <<E\n\`python\`\nE`,
    // a body whose header names a shell is that shell's commands, read as before
    `bash <<'E'\npsql\nE`,
    `sh <<'E'\nselect x in a; do :; done\nE`,
    `ssh host <<'E'\npython\nE`,
    // not closed: no body, the rest is commands
    `gh pr comment 576 --body-file - <<'E'\npsql`,
  ];
  const wrong = rows.filter((c) => ask(c).allow);
  assert.deepEqual(wrong, []);
});

// R2 on PR 580: the body is dropped only where the header's command is a known reader of data (a gh message command, cb, or
// cat/tee into a file with nothing after it). Every other header keeps the body, so a reader of stdin that is not named as a
// shell, and a file written now and run later, stay refused as they are on main
test('#6969 R2: a body that is run, by a shell the guard does not name, is kept', () => {
  const rows = [
    `tee /tmp/r.sh <<'EOF'\npsql\nEOF\nbash /tmp/r.sh`,
    `cat > /tmp/r.sh <<'EOF'\npsql\nEOF\nbash /tmp/r.sh`,
    `. /dev/stdin <<'EOF'\npsql\nEOF`,
    `source /dev/stdin <<'EOF'\npsql\nEOF`,
    `source /dev/fd/0 <<'EOF'\npsql\nEOF`,
    `. /proc/self/fd/0 <<'EOF'\npsql\nEOF`,
    `pwsh <<'EOF'\npsql\nEOF`,
    `pwsh -c - <<'EOF'\npsql\nEOF`,
    `powershell -Command - <<'EOF'\npsql\nEOF`,
    `cat <<'EOF' | . /dev/stdin\npsql\nEOF`,
    `cat <<'EOF' | source /dev/stdin\npsql\nEOF`,
    `cat <<'EOF' | pwsh -Command -\npsql\nEOF`,
    `perl <<'EOF'\nsystem("psql")\nEOF`,
    `ruby <<'EOF'\nsystem("psql")\nEOF`,
    `cat <<'EOF' | python3\nimport os; os.system("psql")\nEOF`,
  ];
  const wrong = rows.filter((c) => ask(c).allow);
  assert.deepEqual(wrong, []);
});

test('#6969 R2: the data readers stay allowed, also with options and a quoted message', () => {
  const rows = [
    `gh pr comment 576 --body-file - <<'E'\n${BODY}E`,
    `cb log 1 "x" <<'E'\nselect 1\nE`,
    `cat > q.sql <<'E'\nselect 1;\nE`,
    `tee q.sql <<'E'\nselect 1;\nE`,
  ];
  const wrong = rows.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason}`);
  assert.deepEqual(wrong, []);
});

// #7064: Ahmed's Q4040 (#6638) is the later ruling: a reviewer runs gh by an allowlist of reads plus its verdict, so it
// creates no issue. The quoted select body is still data: a builder's same command stays allowed.
test('#6969 R2: gh issue create with a quoted body is the gh allowlist\'s call, never a select loop (#7064)', () => {
  const c = `gh issue create --title "x" --body-file - <<'E'\nselect 1\nE`;
  assert.equal(ask(c).allow, false, 'a reviewer creates no issue (Q4040)');
  assert.match(ask(c).reason ?? '', /not a gh read/);
  assert.equal(ask(c, 'builder').allow, true, `a builder: ${ask(c, 'builder').reason}`);
});
