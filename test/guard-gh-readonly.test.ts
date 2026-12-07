// #6638 (Ahmed, Q4040): a reviewer, qa or investigator seat changes nothing on GitHub through gh, as with git. Their gh is an allowlist of
// reads (gh pr comment and gh pr review stay: that is how a verdict is posted); every other gh command is refused with its name. Builders,
// architects, the owner and the lead are unchanged. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES, READ_ONLY_ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const OTHERS = ROLES.filter((r) => !READ_ONLY_ROLES.includes(r));

const CHANGES = ['gh release create v1', 'gh release delete v1 -y', 'gh release edit v1 --draft=false', 'gh release upload v1 a.zip', 'gh secret set X -b y', 'gh secret delete X',
  'gh variable set X -b y', 'gh variable delete X', 'gh repo create o/r --private', 'gh repo delete o/r --yes', 'gh repo edit --visibility public', 'gh repo fork o/r', 'gh repo rename n',
  'gh repo archive o/r', 'gh repo sync', 'gh run rerun 5', 'gh run cancel 5', 'gh run delete 5', 'gh label create bug', 'gh label edit bug -c f00', 'gh label delete bug --yes',
  'gh label clone o/r', 'gh issue create -t x -b y', 'gh issue close 5', 'gh issue edit 5 --add-label x', 'gh issue delete 5 --yes', 'gh issue comment 5 -b x', 'gh issue reopen 5',
  'gh issue transfer 5 o/r', 'gh issue develop 5', 'gh pr create --fill', 'gh pr close 5', 'gh pr edit 5 --add-label x', 'gh pr ready 5', 'gh pr reopen 5', 'gh pr lock 5',
  'gh pr update-branch 5', 'gh pr revert 5', 'gh gist create f', 'gh gist edit x', 'gh gist delete x', 'gh cache delete --all', 'gh ruleset list', 'gh rs view 1',
  'gh project item-add 1 --url u', 'gh project edit 1', 'gh project delete 1', 'gh codespace create', 'gh codespace delete --all', 'gh cs ssh', 'gh auth login', 'gh auth logout',
  'gh auth refresh', 'gh auth token', 'gh config set editor vim', 'gh workflow enable ci', 'gh workflow disable ci', 'gh ssh-key add k.pub', 'gh gpg-key add k', 'gh agent-task create x',
  'gh browse', 'gh browse 5'];
const READS = ['gh pr view 5', 'gh pr view 5 --json state,headRefOid -q .state', 'gh pr list --state all -L 5', 'gh pr ls', 'gh pr diff 5 --name-only', 'gh pr checks 5 --watch', 'gh pr status', 'gh pr checkout 5', 'gh co 5', 'gh alias list', 'gh extension list', 'gh ext search x',
  'gh issue view 5 --comments', 'gh issue list -s open', 'gh issue status', 'gh run view 5 --log', 'gh run list -w ci', 'gh run watch 5 --exit-status', 'gh run download 5 -n a', 'gh workflow list --all',
  'gh workflow view ci', 'gh release list', 'gh release view v1', 'gh release download v1 -p x', 'gh repo view o/r --json name', 'gh repo clone o/r', 'gh label list', 'gh search prs x', 'gh search code y',
  'gh api repos/o/r/pulls/5', 'gh api repos/o/r/pulls/5/comments --paginate -q .[].body', 'gh api graphql -f query=\'query { viewer { login } }\'', 'gh auth status', 'gh event listen --pr 5',
  'gh browse --no-browser', 'gh browse 5 -n', 'gh --version', 'gh --help', 'gh help pr', 'gh status', 'gh pr', 'gh issue --help', 'gh pr create --help', 'gh -R o/r pr view 5', 'gh pr -R o/r view 5',
  'gh --repo o/r issue list'];
const VERDICTS = ['gh pr comment 5 -b "GO at abc"', 'gh pr comment 5 --body-file r.md', 'gh pr review 5 --approve -b ok', 'gh pr review 5 --request-changes --body-file r.md', 'gh -R o/r pr comment 5 -b x'];

test('#6638: every gh command that changes GitHub is refused for a reviewer, qa and investigator, plain, wrapped and behind -R', () => {
  const open: string[] = [];
  for (const role of READ_ONLY_ROLES) for (const c of CHANGES) {
    for (const cmd of [c, `timeout 5 ${c}`, `bash -c '${c}'`, `echo ok && ${c} | cat`, c.replace(/^gh /, 'gh -R o/r '), `$r = ${c}`, `caffeinate -i ${c}`]) {
      if (/^\$r = gh browse/.test(cmd) || /^caffeinate -i gh browse/.test(cmd)) continue; // browse changes nothing: judged where gh is a command
      if (ask(cmd, role).allow) open.push(`${role}: ${cmd}`);
    }
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6638: the reason names the command and says how a verdict is posted', () => {
  const r = ask('gh issue close 5', 'reviewer');
  assert.match(r.reason ?? '', /gh issue close/);
  assert.match(r.reason ?? '', /gh pr comment or gh pr review/);
});

test('#6638: the reads and the verdicts pass for every role', () => {
  for (const role of ROLES) for (const c of [...READS, ...VERDICTS]) assert.equal(ask(c, role).allow, true, `${role}: ${c}: ${ask(c, role).reason}`);
});

test('#6638: builders, architects, the owner and the lead are unchanged', () => {
  for (const role of OTHERS) for (const c of ['gh pr create --fill', 'gh issue create -t x -b y', 'gh issue close 5', 'gh release create v1', 'gh run rerun 5', 'gh secret set X -b y', 'gh label create bug', 'gh repo edit --visibility public']) {
    assert.equal(ask(c, role).allow, true, `${role}: ${c}: ${ask(c, role).reason}`);
  }
});

test('#6638: gh as a name, a search or a package is no gh command', () => {
  const ok = ['which gh', 'apt install gh -y', 'grep -rn gh docs/', 'rg gh src', 'command -v gh', 'echo gh', 'git log --grep gh', 'cb tell x "run gh issue create"', 'ls /usr/bin/gh'];
  for (const role of READ_ONLY_ROLES) for (const c of ok) assert.equal(ask(c, role).allow, true, `${role}: ${c}: ${ask(c, role).reason}`);
});
