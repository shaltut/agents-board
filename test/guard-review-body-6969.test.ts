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
