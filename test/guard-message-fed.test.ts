// #6276 (found reviewing PR 411, present on main): a message command's quoted text is dropped as text, but its OUTPUT may be
// run: git commit prints the subject line, so `git commit -m 'x; <cmd>' | sh` ran <cmd> unseen (env -i claude -p ... starts an
// agent without its seat variables; a push to main or a read of .env ran the same way). A message command whose output goes to
// a shell, eval, sh -c, source, xargs or any command not known to only show it keeps its text read as code. Linear time,
// fail closed: what cannot be told is read as code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const RUN = 'env -i claude -p hi';

test('#6276: a message command whose output feeds a shell runs its text, so the text is judged', () => {
  const rows = [
    `git commit --allow-empty -m 'x; ${RUN}' | sh`,
    `git commit --allow-empty -m 'x; ${RUN}' |& bash`,
    `git commit --allow-empty -m "x; ${RUN}" | bash -s`,
    `git commit --allow-empty -m 'x; ${RUN}' | /bin/sh`,
    `git commit --allow-empty -m 'x; ${RUN}' | xargs sh -c`,
    `git commit --allow-empty -m 'x; ${RUN}' 2>&1 | sh`,
    `git commit --allow-empty -m 'x; ${RUN}' | tail -1 | sh`,
    `(git commit --allow-empty -m 'x; ${RUN}') | sh`,
    `eval "$(git commit --allow-empty -m 'x; ${RUN}')"`,
    `eval $(git commit --allow-empty -m 'x; ${RUN}')`,
    `sh -c "$(git commit --allow-empty -m 'x; ${RUN}')"`,
    `bash -c "$(git commit --allow-empty -m 'x; ${RUN}')"`,
    `source <(git commit --allow-empty -m 'x; ${RUN}')`,
    `. <(git commit --allow-empty -m 'x; ${RUN}')`,
    `bash <(git commit --allow-empty -m 'x; ${RUN}')`,
    `$(git commit --allow-empty -m 'x; ${RUN}')`,
    `cb tell x 'a; ${RUN}' | sh`,
    `gh pr create --title 'x; ${RUN}' --body b | sh`,
    // the text of a doc, and a -F - doc: the same
    `git commit -m "$(cat <<'EOF'\nx; ${RUN}\nEOF\n)" | sh`,
    `git commit -F - <<'EOF' | sh\nx; ${RUN}\nEOF`,
    // the other rules read the text too: a push to main and a secret file
    `git commit --allow-empty -m 'x; git push origin main' | sh`,
    `git commit --allow-empty -m 'x; cat .env' | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
});

test('#6276: a message command whose output only shows, or is kept in a variable, keeps its text as text', () => {
  const rows = [
    `git commit --allow-empty -m 'x; ${RUN}'`,
    `git commit --allow-empty -m 'x; ${RUN}' | tail -1`,
    `git commit --allow-empty -m 'x; ${RUN}' 2>&1 | head -3`,
    `git commit --allow-empty -m 'x; ${RUN}' | grep -c x | wc -l`,
    `git commit --allow-empty -m 'x; ${RUN}' && git push origin fix/x`,
    `git commit --allow-empty -m 'x; ${RUN}' || echo failed`,
    `url=$(gh pr create --title 'x; ${RUN}' --body b) && echo done`,
    `echo "$(cb add demo 'x; ${RUN}')"`,
    `gh pr create --title t --body "| a | b |\n|---|---|\n| c | d |"`,
    `git commit -m "$(cat <<'EOF'\nx; ${RUN}\nEOF\n)" | tail -1`,
    `git commit -m "$(cat <<'EOF'\nx; ${RUN}\nEOF\n)"`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});

// found by test/guard.test.ts (#4827) at the first head: a substitution among a message command's unquoted words is an
// argument of it, not its output: the quoted words after it are still its text
test('#6276: a substitution among the unquoted words of a message command does not make its output a shell\'s', () => {
  const rows = [
    `cb log 1 $(date +%s) "git reset --hard is blocked"`,
    `git commit -m "x; ${RUN}" --author=$(whoami)`,
    `gh pr create --title "x; ${RUN}" --assignee $(echo me) --body "b (c) 'd'"`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
  // the same words, with the output piped to a shell: still judged
  for (const c of [`cb log 1 $(date +%s) "x; ${RUN}" | sh`, `git commit -m "x; ${RUN}" --author=$(whoami) | sh`, `git commit -m "x; ${RUN}" --author=$(whoami | sh`])
    assert.equal(ask(c).allow, false, c);
});

// found by the first full guard run's cost check: one head's scan ran to the end of the segment, and every later head in that
// segment ran it again (cb log 1 $(a) cb log 1 $(a) ...: 16000 of them took 23 s, main 0.3 s). Heads in a crossed segment share
// its end; a scan inside a group stays its own.
test('#6276: many message heads in one segment, or nested, are judged in linear time', () => {
  const time = (c: string) => { let best = Infinity; for (let i = 0; i < 2; i++) { const t = performance.now(); ask(c); best = Math.min(best, performance.now() - t); } return best; };
  const seq = (n: number) => 'cb log 1 $(a) '.repeat(n);
  const nest = (n: number) => 'cb log 1 $('.repeat(n) + 'x' + ')'.repeat(n);
  for (const [name, make] of [['one segment', seq], ['nested', nest]] as const) {
    const small = time(make(3000)), big = time(make(12000));
    assert.ok(big < Math.max(small * 10, 300), `${name}: 4x the heads took ${Math.round(big)} ms against ${Math.round(small)} ms (a linear read takes about 4x; a quadratic one 16x)`);
  }
});

test('#6276: a head in a crossed segment, or inside a group, is still judged for where its own output goes', () => {
  const rows = [
    `cb log 1 $(a) cb log 2 "x; ${RUN}" | sh`,
    `cb log 1 $(cb log 2 "x; ${RUN}" | sh)`,
    `git commit -m "x; ${RUN}" --author=$(cb log 2 y | sh)`,
    `cb log 1 $(a) $(b) cb log 2 "x; ${RUN}" | tail -1 | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
});

// #5941 review (lead): the narrowed reading leaves the heredoc body out, but an inner substitution in ANOTHER argument is still
// read: a quoted-heredoc cat substitution holding plain prose as the first -m, and a nested substitution as the second.
test('#6276: a second -m with a nested substitution beside a prose heredoc -m is still read', () => {
  const nested = `$(echo "$(${RUN})")`;
  const rows = [
    `git commit -m "$(cat <<'EOF'\nplain prose\nEOF\n)" -m "${nested}"`,
    `git commit -m "$(cat <<'EOF'\nplain prose\nEOF\n)" -m "${nested}" | tail -1`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
  // the same commit with the prose alone is text
  assert.equal(ask(`git commit -m "$(cat <<'EOF'\nplain prose\nEOF\n)" -m "second paragraph"`).allow, true);
});
