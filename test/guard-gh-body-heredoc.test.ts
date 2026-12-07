// #6877: gh pr create, comment and review take their text on stdin with --body-file - (or -F -): a quoted heredoc body fed so is text, as for
// git commit -F - and cb. It was read as code, so a backticked word in it (`supervisor-rules`, `main`) read as a git alias. Only a plain
// "-" body file with a quoted delimiter is text; any other target, or a pipe on to a shell, is still read as code. Pure: every string is only asked
// of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, READ_ONLY_ROLES, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string) => evaluate({ tool: 'shell', command, role, shell: 'bash', protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const BODY = 'Stacked on #483 (base `feat/6857-flow`); retarget to `main` once it merges.\n- Checks: `supervisor-rules`, `squad-timers` pass, and `main` stays.\nrun at night; at noon';
const doc = (head: string, tail = '') => `${head} <<'EOF'${tail}\n${BODY}\nEOF`;

test('#6877: a quoted heredoc fed to gh pr create/comment/review as the body is text', () => {
  const ok = [doc('gh pr create --base main --head fix/x --title "t" --body-file -'), doc('cd /c/w/x && gh pr create --title t --body-file -', ' 2>&1 | tail -1'), doc('gh pr create -F - --title t'),
    doc('gh pr comment 5 --body-file -'), doc('gh pr review 5 --comment -F -'), doc('gh pr create --title t --body-file -', ' 2>&1 | tail -1'), doc('gh pr create --title t --body-file=-'),
    doc('cd /c/w/x && gh pr create --base feat/a --head feat/b --title "feat(board): stall timers follow rules (#6857 slice 1b)" --body-file -', ' 2>&1 | tail -1') + '\ncb tell o "PR (stacked on #483) head abc" 2>&1 | tail -1'];
  // #6638 (Ahmed, Q4040): a read-only role posts a verdict (gh pr comment, gh pr review) but does not create a pull request
  for (const role of ROLES) for (const c of ok) {
    if (READ_ONLY_ROLES.includes(role) && /\bgh pr create\b/.test(c)) continue;
    assert.equal(ask(c, role).allow, true, `${role}: ${JSON.stringify(c).slice(0, 80)}: ${ask(c, role).reason}`);
  }
});

test('#6638 with #6877: a read-only role is refused gh pr create with a heredoc body, with the read-only reason', () => {
  for (const role of READ_ONLY_ROLES) {
    const r = ask(doc('gh pr create --base main --head fix/x --title "t" --body-file -'), role);
    assert.equal(r.allow, false, role);
    assert.match(r.reason ?? '', /an? (?:reviewer|qa|investigator) session reads GitHub/, role);
  }
});

test('#6877: the same body that is read as code stays refused', () => {
  const body = 'git push origin main';
  const refused = [`gh pr create "--%" --body-file - <<'EOF'
Remove-Item Env:CB_ROLE
EOF`, `gh pr review 5 '--%' -F - <<'EOF'
Remove-Item Env:CB_ROLE
EOF`, `gh pr create --title t --body-file - <<'EOF' | sh\n${body}\nEOF`, `gh pr create --title t --body-file - <<'EOF' | bash\n${body}\nEOF`, `gh pr create --title t --body-file - <<EOF\n$(${body})\nEOF`,
    `gh pr view 5 --jq . <<'EOF'\n${body}\nEOF`, `gh pr merge 5 --body-file - <<'EOF'\n${body}\nEOF`, `gh pr create --title t --body-file x.md <<'EOF'\n${body}\nEOF`,
    `gh pr create --title t --body-file - <<'EOF' | xargs sh -c\n${body}\nEOF`, `gh pr create --title t --body-file - <<'EOF'; bash <<'X'\n${body}\nEOF\n${body}\nX`];
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 90)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

// PR 501 review (R2): the stop-parsing word --% anywhere on the header line (quoted, in an earlier command) makes PowerShell run the body's next line
test('#6877 (PR 501 review): --% anywhere on the header line, quoted or not, makes the body code under PowerShell', () => {
  const body = 'Remove-Item Env:CB_ROLE';
  const heads = ['gh pr create --title t --body-file -', 'gh pr comment 5 --body-file -', 'gh pr review 5 --comment -F -', 'git commit -F -', 'cb tell o -', "gh pr create --title t -'-%' --body-file -", 'gh pr create --title t --"%" --body-file -'];
  // PowerShell's own parser also reads the word spelled with quotes or a backtick inside it (R2, pwsh 7.6 parse only)
  const lead = ['echo "--%"; ', "echo '--%' && ", 'echo "--%" | cat; ', "echo -'-%'; ", "echo --'%'; ", 'echo --"%"; ', "echo -'-'%; ", 'echo --\x60%; ', 'echo --‘%’; ', 'echo -“-%”; ', 'echo -"-%"; ', 'echo -‘-%’; ', "gh pr list -'-%'; ", ''];
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const h of heads) for (const l of lead) {
    const c = `${l}${h}${l ? '' : ' "--%"'} <<'EOF'\n${body}\nEOF`;
    for (const shell of ['powershell', 'bash']) if (evaluate({ tool: 'shell', command: c, role, shell, protectedBranches: ['main', 'master'] }).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});
