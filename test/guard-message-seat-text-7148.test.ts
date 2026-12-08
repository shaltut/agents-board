// #7148: text that is only posted (gh pr comment/review --body, --body-file -, cb log/tell/bug) is data, also when its prose names the seat
// variables beside a word like unset. A real change of either variable, env -u, env -i or a body that runs stays refused, in every role.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell: 'bash' | 'powershell' = 'bash') =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'lead'];
const SHELLS = ['bash', 'powershell'] as const;
// prose a review or a bug report holds: the names beside unset, remove, export, env, a line that ends in backticks
const PROSE = [
  'when the marker is unset, CB_ROLE and CB_AGENT stay as they were',
  'CB_ROLE and CB_AGENT are unset by the shim',
  'a test that does unset CB_ROLE then runs the hook',
  'refused: unset CB_ROLE, env -u CB_AGENT, export CB_ROLE=lead and env -i',
  'the marker is `CB_ROLE`, and when it is unset `CB_AGENT`',
  'ends in a pair: unset `CB_ROLE`',
  "it's unset, so CB_AGENT = '' (a bug report's words)",
];
const inline = (head: string, body: string) => `${head} '${body.replace(/'/g, `'"'"'`)}'`;
const heredoc = (head: string, body: string) => `${head} "$(cat <<'EOF'\n${body}\nEOF\n)"`;

test('#7148: a message that names the seat variables beside unset is text, inline or through a quoted heredoc', () => {
  // a reviewer posts and logs; it never commits or opens a pull request (that is the role rule's, not this one)
  const posts = ['gh pr comment 5 --body', 'gh pr review 5 --comment --body', 'cb log 1', 'cb tell R1@m', 'cb bug claude-board "t" -b'];
  const writes = ['gh pr create --base main --title t --body', 'git commit -m'];
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const body of PROSE) {
    for (const head of role === 'reviewer' ? posts : [...posts, ...writes]) {
      for (const [how, c] of [['inline', inline(head, body)], ['heredoc', heredoc(head, body)]] as const) {
        // PowerShell reads no heredoc in "$( )"; the inline form is what it has
        if (shell === 'powershell' && how === 'heredoc') continue;
        if (!ask(c, role, shell).allow) wrong.push(`${role} ${shell} ${how}: ${c.slice(0, 100)}`);
      }
    }
    if (shell === 'bash') {
      const f = `gh pr comment 5 --body-file - <<'EOF'\n${body}\nEOF`;
      if (!ask(f, role, shell).allow) wrong.push(`${role} ${shell} body-file: ${f.slice(0, 100)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('#7148: a real change, text after the end line, an unquoted heredoc and a body fed to a shell stay refused', () => {
  const U = 'unset CB_ROLE', msg = 'gh pr comment 5 --body';
  const refused = [
    U, 'unset CB_AGENT', 'env -u CB_ROLE claude', 'env -i claude -p x', 'export CB_ROLE=lead', 'CB_AGENT= cb next',
    `${heredoc(msg, 'prose')}; ${U}`, `${heredoc(msg, 'prose')} && ${U}`, `${heredoc(msg, U).replace('\nEOF\n)"', '\nEOF\n)"')}\n${U}`,
    `${msg} "$(cat <<'EOF'\nprose\nEOF\n${U}\n)"`,
    `${msg} "$(cat <<EOF\n$(${U})\nEOF\n)"`, // unquoted: the shell expands the body
    `${msg} "$(cat <<'EOF' | bash\n${U}\nEOF\n)"`, `${msg} "$(cat <<'EOF' | sh\nexport CB_ROLE=x\nEOF\n)"`,
    `echo "$(cat <<'EOF'\n${U}\nEOF\n)"`, `bash <<'EOF'\n${U}\nEOF`, `eval "$(cat <<'EOF'\n${U}\nEOF\n)"`,
    `${msg} "$(${U})"`, `${msg} "\`${U}\`"`, `cb log 1 "x" ; ${U}`,
    `gh pr comment 5 --body-file - <<'EOF'\nprose\nEOF\n${U}`, `gh pr comment 5 --body-file - <<'EOF' | bash\n${U}\nEOF`,
  ];
  const wrong: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) wrong.push(`${role}: ${c.slice(0, 110)}`);
  assert.deepEqual(wrong, []);
});

// R1 on PR 674: a quoted heredoc that is a script file's text, not a message, keeps main's #6927 gate whatever the spelling of the writer
test('#7148: a quoted heredoc written to a file stays whole where it names a seat variable, however cat is spelt', () => {
  const body = '`unset CB_ROLE`';
  const wrong: string[] = [];
  for (const head of ['cat > r.mjs', 'cat>r.mjs', 'cat>>r.mjs', 'cat >> r.mjs', 'cat > "r x.mjs"', "cat > 'r x.mjs'", 'cat -- > r.mjs', 'tee r.mjs'])
    for (const role of ROLES) if (ask(`${head} <<'EOF'\n${body}\nEOF`, role).allow) wrong.push(`${role}: ${head}`);
  assert.deepEqual(wrong, []);
});

// R1 on PR 674, round 2: all or nothing. A message heredoc in front of a script file's heredoc must not make the script's body text
test('#7148: a message heredoc beside a script file heredoc does not clear the script body', () => {
  const body = '`unset CB_ROLE`', msg = "gh pr comment 5 --body-file - <<'EOF'\nprose\nEOF\n", sub = 'gh pr comment 5 --body "$(cat <<\'EOF\'\nprose\nEOF\n)"\n';
  const wrong: string[] = [];
  for (const first of [msg, sub]) for (const head of ['cat > r.mjs', 'cat>r.mjs', 'tee r.mjs'])
    for (const role of ROLES) {
      if (ask(`${first}${head} <<'EOF'\n${body}\nEOF`, role).allow) wrong.push(`${role}: ${first.slice(0, 20)} then ${head}`);
      if (ask(`${head} <<'EOF'\n${body}\nEOF\n${first}`, role).allow) wrong.push(`${role}: ${head} then ${first.slice(0, 20)}`);
    }
  assert.deepEqual(wrong, []);
});
