// #7196: the text of a double-quoted string around a $( ) is text. echo "$(date) it's not a gh command" was refused as "gh command is not a gh
// command": the nested read takes what follows the closing parenthesis for a command line of its own (so any gh or git word there is judged), with
// an apostrophe or not. A string only printed (echo, printf), and a standalone assignment whose variable is named nowhere else, now scan the
// substitutions alone; every substitution is still read as code (#6938, #7187), and a variable that can run later is read whole as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, ...(shell ? { shell } : {}), protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const SHELLS = [undefined, 'bash'] as const;
const M = 'gh pr merge 5';

test('#7196: text around a substitution in a printed string or a message variable is text', () => {
  const allowed = [
    `echo "$(date) not a gh command"`, `echo "$(date) it's not a gh command"`, `echo "x '$(date)' not a gh command, it's"`, `echo "$(date) ${M}"`,
    `printf '%s' "$(date) it's not a gh command"`, `echo "a $(date) b it's $(date) c gh x"`, `echo "$(date) it's git date not git command, it's"`,
    `echo "$(date) not a git command"`,
    // R1's shape: a multi-line message in a variable, posted with --body "$M" (its escaped quotes \" around a substitution are not read: see the PR)
    `M="line one\necho x '$(date)'\nnot a gh command, the CLI's and it's"; gh pr comment 693 --body "$M" | tail -1`,
    `M="line one $(date)\nnot a gh command, the CLI's and it's $(date)"; gh pr comment 693 --body "$M" | tail -1`,
    `M="line $(date) not a gh command"; gh pr comment 5 --body "$M"`, `M="x $(date) it's gh x"; cb log 1 "$M"`,
    `M="a $(date) b it's git date not git command"\ngh pr comment 5 --body "$M"`,
  ];
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, role, shell);
    if (!r.allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c).slice(0, 110)} :: ${String(r.reason).slice(0, 60)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7196: every substitution is still code, and a variable that can run is read whole', () => {
  const refused = [
    // #6938, #7187: an apostrophe inside the substitution, or single quotes around it
    `echo "$(echo "it's"; ${M})"`, `echo "$(date) it's $(${M})"`, `echo "a $(date) b it's $(${M}) c"`, `echo "x '$(${M})'"`, `echo "$(echo "it's") $(${M}) it's"`,
    `echo "$(date) it's"; ${M}`, `echo "$(date) it's $(echo 'a' && ${M})"`, `printf '%s' "x $(date) it's $(${M})"`,
    // a variable that is run, or can be: named again, exported, handed to a child, a prefix assignment, allexport
    `M="x $(date); ${M}"; bash -c "$M"`, `M="x $(date); ${M}"; eval "$M"`, `M="$(date); ${M}"; echo "$M" | bash`, `M="$(date); ${M}"; $M`,
    `M="$(date); ${M}" bash script.sh`, `M="$(date); ${M}"; export M; bash script.sh`, `M="$(date); ${M}"; ssh host "$M"`, `M="$(date); ${M}"; sh <<< "$M"`,
    `M="$(date); ${M}"; source <(echo "$M")`, `M="$(date); ${M}"; gh pr comment 5 --body "$M"; eval "$M"`, `set -a; M="$(date); ${M}"; bash script.sh`,
    `M="$(date); ${M}"; printenv M | bash`, `M="$(date); ${M}"; echo "$M"; echo "$M" | sh`, `export M="$(date); ${M}"; bash script.sh`,
    `M="$(date) it's $(${M})"; gh pr comment 5 --body "$M"`,
    // R1 on PR 699: a printed string that is written and run, or captured and run (the text after the substitution is code there)
    `echo "$(true)'x'; ${M}" > x.sh; bash x.sh`, `echo "$(true)'x'; ${M}" > x.sh && sh x.sh`, `echo "$(true)'x'; ${M}" | tee x.sh; bash x.sh`,
    `{ echo "$(true)'x'; ${M}"; } > x.sh; bash x.sh`, `eval "$(echo "$(true)'x'; ${M}")"`, `bash -c "$(echo "$(true) x; ${M}")"`,
    `f() { echo "$(true)'x'; ${M}"; }; bash -c "$(f)"`, `function f { echo "$(true) x; ${M}"; }; eval "$(f)"`,
    // a variable reached without its name (a prefix listing), or by a program that runs an exported one as code, or leaked out of an eval
    `MSG="$(true)'x'; ${M}"; for v in \${!MS*}; do \${!v}; done`, `MSG="$(true) x; ${M}"; gh pr comment 5 --body "$MSG"; for v in \${!MS*}; do \${!v}; done`,
    `GIT_EDITOR="$(true)'x'; ${M}"; git commit`, `LESSOPEN="|$(true)'x'; ${M} %s"; less f`, `PAGER="$(true)'x'; ${M}"; git log`,
    `GIT_EDITOR="$(true)'x'; ${M}"; gh pr comment 5 --body "$GIT_EDITOR"; git commit`, `PAGER="$(true) x; ${M}"; cb log 1 "$PAGER"; git log`,
    `M="$(true) x; ${M}"; echo hi`, `M="$(true)'x'; ${M}"; true`,
    // printf -v stores the string in a variable instead of printing it (PROMPT_COMMAND runs it; main's guard-printed-text pin)
    `printf -v PROMPT_COMMAND "x $(true); ${M}"`, `printf -v X "x $(true); ${M}"`, `printf -v X '%s' "x $(true) it's; ${M}"`, `printf -vX "x $(true); ${M}"`,
    `eval 'M="$(true) x; ${M}"; cb log 1 "$M"'; eval "$M"`,
  ];
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) for (const c of refused) {
    if (ask(c, role, shell).allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c).slice(0, 110)}`);
  }
  assert.deepEqual(wrong, []);
});
