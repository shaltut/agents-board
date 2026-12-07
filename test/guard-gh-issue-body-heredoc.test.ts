// #6657: #6877 made a quoted heredoc fed to gh pr create, comment and review as the body (--body-file - or -F -) text, so the gh rules no
// longer read its lines as commands. gh pr edit and gh issue create, comment and edit take the same option and read stdin the same way, but
// their body was still read as code: a message naming gh pr merge, gh api, gh workflow run, gh alias set, gh event or a stray gh option was
// refused. Unquoted heredocs, a pipe on to a shell, --% and any other body file stay code. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const HEADS = ['gh pr edit 5 --body-file -', 'gh issue create --title t --body-file -', 'gh issue comment 5 -F -', 'gh issue edit 5 --body-file=-',
  'cd /c/w/x && gh issue comment 5 --body-file -'];
const BODY = ['Found while checking `main`: gh pr merge 5 and gh -R o/r pr merge 5 were allowed.', 'gh api -X DELETE repos/o/r, gh workflow run x,',
  'gh alias set m pr merge, gh extension install o/x, gh event list, gh --badopt x pr merge.'].join('\n');
const doc = (head: string, tail = '', body = BODY) => `${head} <<'EOF'${tail}\n${body}\nEOF`;

test('#6657: a quoted heredoc fed to gh pr edit or gh issue create/comment/edit as the body is text', () => {
  const open: string[] = [];
  for (const shell of [undefined, 'bash', 'powershell']) for (const role of ROLES) for (const h of HEADS) for (const tail of ['', ' 2>&1 | tail -1']) {
    const c = doc(h, tail), r = ask(c, role, shell);
    if (!r.allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 60)}: ${r.reason}`);
  }
  assert.deepEqual(open, [], 'these are refused');
});

test('#6657: the same heads with a body read as code stay refused', () => {
  const run = 'gh pr merge 5';
  const refused = HEADS.flatMap((h) => [`${h} <<EOF\n${run}\nEOF`, doc(h, ' | sh', run), doc(h, ' | bash', run), `${h} <<EOF\n$(${run})\nEOF`,
    doc(h, ' | xargs sh -c', run), doc(`${h} "--%"`, '', run), doc(h, `; bash <<'X'\n${run}\nEOF`, `${run}\nX`)]).concat(
    [doc('gh issue create --title t --body-file x.md', '', run), doc('gh issue view 5', '', run), doc('gh issue close 5 --comment -', '', run)]);
  const open: string[] = [];
  for (const shell of [undefined, 'bash', 'powershell']) for (const role of ['builder', 'reviewer']) for (const c of refused) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c).slice(0, 90)}`);
  assert.deepEqual(open, [], 'these are allowed');
});
