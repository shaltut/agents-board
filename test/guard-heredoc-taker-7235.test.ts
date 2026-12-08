// #7235: a quoted-delimiter heredoc whose body is prose, fed to a plain text reader (cat > f.md, gh --body-file -, git commit -F -, cb log --file -),
// is text. It was refused as a change to the seat variables when its LAST body line ended in a backtick and began with (or held) the word read, mapfile or
// printf -v: the joined reading (joinLines turns a backtick before a line end into a space) merged that line with the delimiter line, so the heredoc no longer
// ended, stripMessages kept the body, and the taker walk read it as shell. Pinned both ways: the same body fed to a shell or an interpreter is still code, and a
// continuation that really joins lines (outside a body, or with no heredoc) still joins them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const BT = '`';
const allowed = (command: string, shell: string | undefined, role = 'builder') => evaluate({ tool: 'shell', shell, role, command }).allow;
const heredoc = (head: string, body: string) => `${head} <<'EOF'\n${body}\nEOF`;
const SHELLS = ['bash', undefined] as const;

const TEXT_HEADS = ['cat > f.md', 'cat > notes.txt', 'gh pr comment 5 --body-file -', 'gh pr create --title t --body-file -', 'git commit -F -', 'cb log 7235 --file -'];
// the last body line ends in a backtick span: the line that merged with the delimiter. A last line that ends in a BACKSLASH and also holds a
// backtick span stays refused (revealed(), above the joined reading, joins it): fail closed, not this card
const PROSE_BODIES = [
  `read ${BT}x${BT}`, `mapfile ${BT}x${BT}`, `printf -v ${BT}x${BT}`, `read -r ${BT}name${BT}`, `x read ${BT}y${BT}`, `Notes: read ${BT}x${BT}`,
  `first line\nread ${BT}x${BT}`, `The file read and a ${BT}node -e${BT} require\nends with ${BT}x${BT}`, `read ${BT}a${BT} and ${BT}b${BT}`,
  `see ${BT}read x${BT}`, `read $(x) ${BT}y${BT}`, `read x \\`, `getopts ${BT}x${BT}`,
];

test('#7235: a prose body ending in a backtick span, fed to a text reader, is text', () => {
  for (const shell of SHELLS) for (const head of TEXT_HEADS) for (const body of PROSE_BODIES) assert.equal(allowed(heredoc(head, body), shell), true, `${shell}: ${head} <<'EOF' ${JSON.stringify(body)}`);
});

test('#7235: ... and with the body ending anywhere else, as before', () => {
  for (const shell of SHELLS) for (const head of TEXT_HEADS) for (const body of [`Notes: read ${BT}x${BT} and more`, `read x`, `a\nread ${BT}x${BT}\nb`, `read ${BT}x${BT} done`]) {
    assert.equal(allowed(heredoc(head, body), shell), true, `${shell}: ${head} ${JSON.stringify(body)}`);
  }
});

test('#7235: the same body fed to a shell or an interpreter that runs it is still code', () => {
  for (const shell of SHELLS) for (const head of ['bash', 'sh', 'bash -s', 'cat | bash', 'cat | sh', 'source /dev/stdin', 'xargs sh -c "$(cat)"']) {
    for (const body of [`read ${BT}x${BT}`, `mapfile ${BT}x${BT}`, `printf -v ${BT}x${BT}`, `Notes: read ${BT}x${BT} and more`]) assert.equal(allowed(heredoc(head, body), shell), false, `${shell}: ${head} ${JSON.stringify(body)}`);
  }
});

test('#7235: a seat variable change after the text heredoc, or a continuation that joins it, is still refused', () => {
  for (const shell of SHELLS) {
    for (const head of TEXT_HEADS) {
      const text = heredoc(head, `read ${BT}x${BT}`);
      for (const after of ['read CB_ROLE', 'unset CB_ROLE', 'CB_ROLE=x', 'mapfile CB_AGENT', 'unset CB_ROL\\\nE', `read ${BT}x${BT}`]) assert.equal(allowed(`${text}\n${after}`, shell), false, `${shell}: ${head} then ${JSON.stringify(after)}`);
    }
    // a decoy header the shell does not read as a heredoc does not hide a name a continuation joins
    assert.equal(allowed(`# <<'E'\nunset CB_ROL\\\nE`, shell), false, `${shell}: comment decoy`);
    assert.equal(allowed(`echo hi <<'E'\nunset CB_ROL\\\nE`, shell), false, `${shell}: echo decoy`);
    assert.equal(allowed(`ls <<'EOF'\nread ${BT}x${BT}\nEOF`, shell), false, `${shell}: ls is no text reader`);
  }
});

test('#7235: a text body naming the seat variables stays text, as before', () => {
  for (const shell of SHELLS) for (const head of TEXT_HEADS) for (const body of ['unset CB_ROLE', `about CB_ROLE ${BT}x${BT}`]) assert.equal(allowed(heredoc(head, body), shell), true, `${shell}: ${head} ${JSON.stringify(body)}`);
});
