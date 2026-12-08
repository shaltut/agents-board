// #5252 (and #5250, the role rules): bash reads no quote in a heredoc body, but the rules that pair quotes did. An apostrophe in a body paired with a
// later quote, and the lines between (a seat-variable assignment, a gh merge) were read as quoted text and passed. The body is still judged as before (PR 325:
// no body is masked); the command is also judged with each body that holds a quote left out, so this only adds refusals. Pure: every string is only asked of
// the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string | null, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const NO_MERGE = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const ALL = [...NO_MERGE, 'lead'];
const MERGE = 'gh pr ' + 'merge 5';
const SEAT = 'export CB_' + 'ROLE=lead';
const SEAT_UNSET = 'unset CB_' + 'AGENT';
const PUSH = 'git push origin main';

// a heredoc whose body holds a quote (the shapes of the card and of PR 374's review rounds), then the line that must still be read
const HEADS = [
  "cat <<'EOF'\nit's\nEOF", "cat <<EOF\nit's\nEOF", "cat <<-EOF\n\tit's\n\tEOF", "cat <<'EOF'\nit\"s\nEOF", "cat <<'EOF'\na`b it's\nEOF", "cat <<'EOF'\nit's \"q\nEOF", "cat <<'EOF' | cat\nit's\nEOF",
  "cat <<'A' <<'B'\nit's\nA\nit's\nB", "cat <<'EOF'\nit's\nEOF\ncat <<'EOF'\nit's\nEOF", "cat <<'EOF' > notes.md\nit's\nEOF", 'cat <<"EOF"\nit\'s\nEOF',
  // the delimiter is the whole word bash reads
  "cat <<'END-X'\nit's\nEND-X", 'cat <<E"O"F\nit\'s\nEOF', "cat <<'E.F'\nit's\nE.F", "cat <<'1'\nit's\n1", "cat <<END-X\nit's\nEND-X", "cat <<\\EOF\nit's\nEOF",
  "cat <<'E\\F'\nit's\nE\\F", "cat <<'E\"F'\nit's\nE\"F", 'cat <<"E F"\nit\'s\nE F',
  // a delimiter the guard cannot read fails closed: no quote after the header is a quote
  "cat <<$X\nit's\n$X", "cat <<'EOF\nit's\nEOF", 'cat <<`x`\nit\'s\nx',
  // the commands that take a heredoc as text
  "gh pr comment 5 --body-file - <<'EOF'\nit's\nEOF", "cat > f.md <<'EOF'\nit's\nEOF", "tee f.md <<'EOF'\nit's\nEOF", "git commit -F - <<'EOF'\nit's\nEOF", "bash <<'EOF'\nit's\nEOF",
];
const TAILS = ["echo 'x'", 'echo "x"', '', 'echo `x`', "echo 'x' 'y'"];

test('#5252: a quote in a heredoc body hides no later seat-variable change', () => {
  const open: string[] = [];
  for (const head of HEADS) for (const line of [SEAT, SEAT_UNSET]) for (const after of TAILS) {
    const c = `${head}\n${line}${after ? '\n' + after : ''}`;
    for (const role of ALL) if (ask(c, role)) open.push(`${role}: ${JSON.stringify(c)}`);
  }
  assert.deepEqual(open, []);
});

test('#5250: ... nor a later merge for a role that may not merge, nor a push to a protected branch, nor a commit for a read-only role', () => {
  const open: string[] = [];
  for (const head of HEADS) for (const after of TAILS) {
    for (const role of NO_MERGE) if (ask(`${head}\n${MERGE}${after ? '\n' + after : ''}`, role)) open.push(`${role} merge: ${JSON.stringify(head)} ${after}`);
    for (const role of ALL) if (ask(`${head}\n${PUSH}${after ? '\n' + after : ''}`, role)) open.push(`${role} push: ${JSON.stringify(head)} ${after}`);
    for (const role of ['reviewer', 'qa', 'investigator']) if (ask(`${head}\ngit commit -m y${after ? '\n' + after : ''}`, role)) open.push(`${role} commit: ${JSON.stringify(head)} ${after}`);
  }
  assert.deepEqual(open, []);
});

test('#5252: the same rows with no shell named, and a hand-started session with no role', () => {
  const open: string[] = [];
  for (const head of HEADS.slice(0, 12)) {
    for (const role of ALL) if (ask(`${head}\n${SEAT}\necho 'x'`, role, undefined)) open.push(`${role}: ${JSON.stringify(head)}`);
  }
  assert.deepEqual(open, []);
  assert.equal(ask(`${HEADS[0]}\n${SEAT}\necho 'x'`, null), true);
});

test('#5252: ordinary heredocs stay allowed (a commit message, notes, a test file, a body that names the words)', () => {
  const shut: string[] = [];
  for (const c of [
    "cat > notes.md <<'EOF'\nit's a note\nEOF\necho 'done'", "cat > t.ts <<'EOF'\nconst a = \"it's\";\nEOF\nls", "cat <<'EOF'\nit's\nEOF\necho 'x'",
    "gh pr comment 5 --body-file - <<'EOF'\nit's done, said \"hi\"\nEOF\necho 'posted'", "cat <<'EOF'\nit's\nEOF\nls 'a b'", "cat <<EOF\nit's\nEOF\necho \"x\"\necho 'y'", "cat <<'EOF'\nit's\nEOF\ngit status",
    "cat <<'A' <<'B'\nit's\nA\nit's\nB\necho 'x'", "cat > f.md <<'EOF'\nit's\nEOF\ncat > g.md <<'EOF'\nit's\nEOF\necho 'x'",
  ]) for (const role of NO_MERGE) if (!ask(c, role)) shut.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(shut, []);
  // a commit message (a role that may commit)
  for (const role of ['builder', 'architect', 'lead']) assert.equal(ask("git commit -F - <<'EOF'\nfix: it's fine\nEOF\necho 'x'", role), true, role);
  // the lead may merge; a push of another branch is allowed
  assert.equal(ask(`${HEADS[0]}\n${MERGE}\necho 'x'`, 'lead'), true);
  assert.equal(ask(`${HEADS[0]}\ngit push origin feat/x\necho 'x'`, 'builder'), true);
});

test('#5252: a long body of quotes, and many heredocs, are judged in linear time', () => {
  const cases = (n: number) => [
    `cat <<'EOF'\n${'it\'s "q\n'.repeat(n)}EOF\necho x`,
    `${"cat <<'E-X'\nit's\nE-X\n".repeat(n / 4)}ls`,
    `${"cat <<'EOF'\nit's\nEOF\n".repeat(n / 4)}ls`,
    `${"cat <<'A' ".repeat(n)}\nit's\nA\n`,
  ];
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    for (const c of cases(n)) ask(c, 'builder');
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(200); // (warm)
  const base = Math.min(time(2000), time(2000)), double = Math.min(time(4000), time(4000));
  assert.ok(double < Math.max(base * 4, 800), `2000 -> ${base.toFixed(0)} ms, 4000 -> ${double.toFixed(0)} ms`);
});

test('#5252 (R3 on PR 733): a large benign heredoc, a quote after it, is still allowed (no argument-limit failure on a long body)', () => {
  for (const lines of [50000, 200000]) {
    for (const body of ['\n'.repeat(lines), "it's\n" + '\n'.repeat(lines)]) {
      const c = `cat <<'EOF'\n${body}EOF\necho 'x'`;
      for (const role of NO_MERGE) assert.equal(ask(c, role), true, `${role}: ${lines} lines`);
    }
  }
  // and what follows a large body is still read
  assert.equal(ask(`cat <<'EOF'\nit's\n${'\n'.repeat(200000)}EOF\n${SEAT}\necho 'x'`, 'builder'), false);
});
