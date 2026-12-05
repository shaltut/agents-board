// #6602: an unknown option before a gh subcommand makes gh (cobra) read the NEXT word as its value, so gh pr -t x merge 5 and
// gh --subject pr pr merge 5 run gh pr merge past the merge rule, which looked for merge right after pr. Before the subcommand (and
// before the second word of pr, alias, extension, workflow, repo) only -R/--repo/--hostname, -h/--help and --version are read; any
// other option is refused for every role but the lead, wherever the command stands. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string) => evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');

const STRAY = ['gh pr -t x merge 5', 'gh pr --subject x merge 5', 'gh pr --body x merge 5', 'gh pr -b x merge 5 --squash', 'gh --subject pr pr merge 5',
  'gh -t pr pr merge 5', 'gh -t pr event subscription create', 'gh -x alias set m "pr merge"', 'gh alias -x set m "pr merge"', 'gh extension -x install o/gh-merge',
  'gh ext -x exec merge 5', 'gh workflow -x run merge.yml', 'gh repo -x sync o/fork -b main --source u/r', 'gh --foo=bar pr merge 5', 'gh pr --foo=bar merge 5',
  'gh -- pr merge 5', 'gh pr -- merge 5'];

test('#6602: an unknown option before the gh subcommand, or before its second word, is refused for every role but the lead', () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const c of STRAY) for (const wrap of [(x: string) => x, (x: string) => `timeout 5 ${x}`, (x: string) => `bash -c '${x}'`, (x: string) => `echo ok && ${x} | cat`]) {
    const cmd = wrap(c);
    if (ask(cmd, role).allow) open.push(`${role}: ${cmd}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6602: the lead is not held by it, and gh as it is used (options after the subcommand, -R and --repo before it) still passes for every role', () => {
  assert.equal(ask('gh pr -t x merge 5', 'lead').allow, true);
  const ok = ['gh pr view 5 --json state', 'gh pr -R o/r view 5', 'gh -R o/r pr view 5', 'gh --repo o/r pr view 5', 'gh --repo=o/r pr view 5', 'gh -R=o/r pr view 5',
    'gh pr checks 5 --watch', 'gh pr list -L 5 --state open', 'gh pr diff 5 --name-only', 'gh run view 5 --log', 'gh run rerun 5', 'gh --version', 'gh --help', 'gh pr --help',
    'gh api repos/o/r/pulls/5 -q .title', 'gh issue list -s open', 'gh search prs x --limit 3', 'gh repo view o/r --json name', 'gh workflow list --all', 'gh extension list',
    'gh pr checkout 5', 'gh co 5', 'gh status', 'echo gh pr -t x merge 5'];
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role).allow, true, `${role}: ${c}: ${ask(c, role).reason}`);
});

test('#6602: gh pr merge itself, and the merge written after known options, stay refused', () => {
  for (const role of NON_LEAD) for (const c of ['gh pr merge 5', 'gh pr -R o/r merge 5', 'gh --repo o/r pr merge 5', 'gh -R o/r pr merge 5 --squash']) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
});
