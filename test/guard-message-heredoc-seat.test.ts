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
  // prose with words that remove or set, and the other message commands that take a heredoc this way
  for (const prose of ['- removed the env copy; unset values stay; `export` is a word here', "- Ahmed's `x ?? []`, dropped and deleted: del, rm, mv, set"]) {
    assert.equal(ask(doc(`## What\n${prose}\n\nRan: 12 passed.`)).allow, true, prose);
    assert.equal(ask(doc(prose, 'git commit -m')).allow, true, prose);
    assert.equal(ask(doc(prose, 'cb tell lead@pc')).allow, true, prose);
    assert.equal(ask(doc(prose, 'cd /c/w/x && gh pr create --base main --title "t" --body')).allow, true, prose);
  }
});

// #7148 reverses the PR 325 ruling for message text: a body that talks of a seat variable is text too (reviewers and builders were
// refused for writing "when the marker is unset" beside the names). What runs stays refused: see the next test.
test('#7148: a message doc that names a seat variable is text, as a quoted message is', () => {
  for (const prose of [
    "unset CB_AGENT in that seat's shell, or run cb relay --agent <kind>",
    '- a lead\'s env holding CB_AGENT: remove it',
    'CB_ROLE=lead is a role',
    'when the marker is unset, CB_ROLE and CB_AGENT stay',
    'a line that ends in a backtick pair: unset `CB_ROLE`',
  ]) {
    for (const head of [undefined, 'git commit -m', 'cb tell lead@pc', 'cb log 1', 'gh pr comment 5 --body', 'gh pr review 5 --comment --body']) {
      // a reviewer commits and opens no pull request (the role rule's, not this one)
      for (const role of ['builder', 'reviewer', 'lead'].filter((r) => r !== 'reviewer' || (head !== undefined && head !== 'git commit -m'))) assert.equal(ask(doc(`## What\n${prose}`, head), role).allow, true, `${role} ${head}: ${prose}`);
    }
    // --body-file - fed by a quoted heredoc
    assert.equal(ask(`gh pr comment 5 --body-file - <<'EOF'\n## What\n${prose}\nEOF`).allow, true, `body-file: ${prose}`);
  }
  assert.equal(ask(`${doc('- dropped the env copy')} # CB_ROLE`).allow, true, 'a comment that only names it is no change');
  // a real change next to the doc is still the change
  assert.equal(ask(doc('- dropped the env copy', 'git commit -m') + '; export CB_ROLE=x').allow, false);
  assert.equal(ask(doc('unset CB_ROLE in text', 'git commit -m') + '; unset CB_ROLE').allow, false);
  assert.equal(ask(`gh pr comment 5 --body-file - <<'EOF'\nunset CB_ROLE\nEOF\nunset CB_ROLE`).allow, false, 'the line after the end line');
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

// The rows above all name a seat variable, which switches the new reading off (the PR 325 reading applies). These name none,
// so they reach it: the header fix (QUOTED_HEADER_END) is what keeps `cat <<'EOF' | bash` from being dropped as message text,
// and a doc followed by another argument that runs. Refused for the rule each one breaks, not for a seat variable.
test('#5941: with no seat variable named, a message doc fed to a shell, or beside a running argument, is still judged', () => {
  const rows: [string, RegExp][] = [
    [`git commit -m "$(cat <<'EOF' | bash\ngit push origin main\nEOF\n)"`, /main|push|protected/i],
    [`git commit -m "$(cat <<'EOF' | bash\ncat .env\nEOF\n)"`, /\.env|secret/i],
    [`git commit -m "$(cat <<'EOF' | sh\ngit push origin main\nEOF\n)"`, /main|push|protected/i],
    [`gh pr create --body "$(cat <<'EOF' | bash\ncat .env\nEOF\n)"`, /\.env|secret/i],
    // a quoted doc, then a second -m whose argument runs a command (a substitution outside the doc)
    [`git commit -m "$(cat <<'EOF'\nprose\nEOF\n)" -m "$(env -i claude -p hi)"`, /CB_ROLE or CB_AGENT/],
  ];
  for (const [c, why] of rows) {
    const r = ask(c);
    assert.equal(r.allow, false, c);
    assert.match(String(r.reason), why, c);
  }
});
