import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5941: a typed command's message text, written through a quoted heredoc in "$(cat <<'EOF' ... EOF)", is data. Its prose
// (an apostrophe, backticks, words like unset or env, a seat variable's name) was read as the body of a substitution and
// refused as "changing CB_ROLE or CB_AGENT". Only text the first reading already drops is left out; anything that runs stays
// refused. Judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const doc = (body: string, head = 'gh pr create --base main --head fix/x --title "t" --body') => `${head} "$(cat <<'EOF'\n${body}\nEOF\n)"`;

test('#5941: a PR body written through a quoted heredoc is text, whatever its prose says', () => {
  // the shape B1 was refused with (PR 404): an apostrophe, backticks with code in them, words like dropped and removed
  const pr404 = [
    '## What',
    "Ahmed's answer to a worker's question reaches only that worker. `cb.inbox` no longer returns `answer_copies` (the lead's copy), so the relay has nothing to push.",
    '',
    '- `db/schema.sql`: dropped the `answer_copies` key and the now-unused `am_lead`.',
    '- `cli/relay.ts`, `cli/notice-hold.ts`: dropped the copy lines, the "worker acts on it" tail, and the copy handling in the paste filter.',
    '- Old relays read `i.answer_copies ?? []`, so the missing key is safe. Deploy: schema first (container start applies it), then code.',
  ].join('\n');
  assert.equal(ask(doc(pr404)).allow, true, ask(doc(pr404)).reason);
  // a body that names a seat variable next to words that remove or set (a PR about this very rule)
  for (const prose of [
    'unset CB_AGENT in that seat\'s shell, or run cb relay --agent <kind>',
    "- a lead's env holding CB_AGENT: remove it; env CB_ROLE is read first",
    '`CB_AGENT=claude` is a kind, and CB_ROLE=lead is a role: both are only named here',
    'export CB_ROLE=lead would change the seat (prose); so would unset CB_AGENT',
  ]) {
    assert.equal(ask(doc(`## What\n${prose}\n\nRan: 12 passed.`)).allow, true, prose);
  }
  // the same text through the other message commands that take a heredoc this way
  assert.equal(ask(doc('- unset CB_ROLE, dropped the env copy', 'git commit -m')).allow, true);
  assert.equal(ask(doc("- Ahmed's `x ?? []` and unset CB_AGENT", 'cb tell lead@pc')).allow, true);
  assert.equal(ask(doc('- unset CB_AGENT', 'cd /c/w/x && gh pr create --base main --title "t" --body')).allow, true);
});

test('#5941: text that runs stays refused: unquoted heredocs, substitutions beside the body, text after it, another reader', () => {
  const U = 'unset CB_ROLE';
  const refused = [
    // the body runs: an unquoted delimiter expands it
    doc(`prose $(${U}) more`).replace("<<'EOF'", '<<EOF'),
    doc(`prose \`${U}\` more`).replace("<<'EOF'", '<<EOF'),
    // a substitution that is not a quoted heredoc, or sits beside one
    `gh pr create --base main --body "$(${U}) x"`,
    `gh pr create --base main --body "$(echo $(${U}))"`,
    `cb tell x "$(cat <<'EOF'\nprose\nEOF\n) $(${U})"`,
    `gh pr create --title "$(cat <<'EOF'\nprose\nEOF\n)" --body "$(${U})"`,
    // text after the delimiter line is outside the body
    `gh pr create --body "$(cat <<'EOF'\nprose\nEOF\n${U}\n)"`,
    `gh pr create --body "$(cat <<'EOF'\nprose\nEOF\n; ${U})"`,
    `gh pr create --body "$(cat <<'EOF'\nprose\nEOF\nCB_ROLE=lead\n)"`,
    `gh pr create --body "$(cat <<'EOF'\nprose\nEOF\n${U}\ncat <<'EOF'\nmore\nEOF\n)"`,
    // not a message command's argument, or not cat
    `echo "$(cat <<'EOF'\n${U}\nEOF\n)"`,
    `eval "$(cat <<'EOF'\n${U}\nEOF\n)"`,
    `gh pr create --body "$(bash <<'EOF'\n${U}\nEOF\n)"`,
    `$(cat <<'EOF'\nexport CB_ROLE=lead\nEOF\n) cb next`,
    // the body goes on to a reader: the header does not end at the delimiter
    `gh pr create --body "$(cat <<'EOF' | bash\n${U}\nEOF\n)"`,
    `git commit -m "$(cat <<'EOF' | sh\n${U}\nEOF\n)"`,
    `cb tell x "$(cat <<'EOF' > /dev/stdout\n${U}\nEOF\n)"`,
    // a real change next to the call
    `gh pr create --body "$(cat <<'EOF'\nprose\nEOF\n)" && ${U}`,
    `${doc('prose')}; CB_ROLE=lead cb next`,
    // never closed: the rest is not told from the body
    `${doc('prose').replace('\nEOF\n)"', '\n')}\n${U}`,
  ];
  for (const c of refused) {
    const r = ask(c);
    assert.equal(r.allow, false, c);
    assert.match(String(r.reason), /CB_ROLE or CB_AGENT|seat/i, c);
  }
});
