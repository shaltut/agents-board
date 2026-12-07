// #6635 (PR 438 review): two ways past the gh merge rule that were allowed on main for every role but the lead.
// 1. An alias whose target is gh, git or az, made in the same command (PowerShell Set-Alias / New-Alias / sal / nal, an
//    alias: drive item, bash alias after shopt -s expand_aliases), then the alias run with the words the rules look for:
//    Set-Alias g gh; g pr merge 5. The guard reads gh by its name, so the definition itself is refused: git for every role
//    (the protected-branch rules hold the lead too), gh and az for every role but the lead.
// 2. A word the shell fills in where the second word of gh pr (or of alias, extension, workflow, repo) stands: gh pr $S 5,
//    gh pr $T x merge 5 ($T = -t swallows x), gh pr $(echo -t) x merge 5. gh $S pr merge 5 was refused already.
// Pure: every string is only asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, READ_ONLY_ROLES, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const NON_LEAD = ROLES.filter((r) => r !== 'lead');
const SHELLS = [undefined, 'bash', 'powershell'];

const ALIASES = ['Set-Alias g gh; g pr merge 5', 'New-Alias g gh; g pr merge 5', 'sal g gh; g pr merge 5', 'nal g gh; g pr merge 5',
  'Set-Alias -Name g -Value gh; g pr merge 5', 'Set-Alias -Value:gh -Name g; g pr merge 5', 'set-alias g GH; g pr merge 5',
  'Set-Alias g gh.exe; g pr merge 5', 'Set-Alias g C:\\tools\\gh.exe; g pr merge 5', "Set-Alias g 'gh'; g pr merge 5",
  'Set-Item alias:g gh; g pr merge 5', 'New-Item -Path Alias:\\g -Value gh; g pr merge 5', 'ni alias:g -Value gh; g pr merge 5',
  'si Alias:g gh; g pr merge 5', 'Set-Alias g az; g repos pr update --id 5 --auto-complete true',
  'shopt -s expand_aliases; alias g=gh; g pr merge 5', "shopt -s expand_aliases; alias m='gh pr merge'; m 5",
  'echo ok && Set-Alias g gh; g pr merge 5', 'shopt -s expand_aliases\nBASH_ALIASES[g]=gh\ng pr merge 5', 'hash -p /usr/bin/gh g; g pr merge 5'];
const GIT_ALIASES = ['Set-Alias g git; g push origin main', 'New-Alias g git; g push origin main',
  "shopt -s expand_aliases; alias p='git push origin main'; p", 'Set-Item alias:g git; g push origin main'];
const FILLED = ['gh pr $S 5', 'gh -R o/r pr $S 5', 'gh pr $T x merge 5', 'gh pr $(echo -t) x merge 5', 'gh pr ${S} 5', 'gh pr "$S" 5',
  'gh pr $env:S 5', 'gh pr %S% 5', 'gh repo $S o/fork -b main', 'gh workflow $S merge.yml', 'gh alias $S m "pr merge"', 'gh ext $S o/gh-merge',
  'timeout 5 gh pr $S 5', 'echo ok && gh pr $S 5 | cat',
  // R2 HIGH 1: PowerShell fills the word with a grouping expression or a splat
  "gh pr ('mer' + 'ge') 5", "gh pr ([string]'merge') 5", 'gh pr (echo merge) 5', 'function g { gh pr @args }; g merge 5', 'gh repo @a'];
// R2 HIGH 2: a target the shell fills in, and bash's other alias makers (every role: the guard cannot read what it names)
const FILLED_ALIASES = ['Set-Alias g $env:GHX; g pr merge 5', "Set-Alias g ('g' + 'h'); g pr merge 5", 'New-Alias g $p; g pr merge 5',
  'BASH_ALIASES[g]=$p', 'hash -p /usr/bin/git g; g push origin main', 'shopt -s expand_aliases\nBASH_ALIASES[p]=git\np push origin main',
  // R2 round 2: the alias: and function: drives written as a variable or through the content and item cmdlets, and bash's
  // whole-array BASH_ALIASES and BASH_CMDS (every role: any write there is refused, whatever it names)
  "$alias:g = 'gh'; g pr merge 5", "${alias:g} = 'gh'; g pr merge 5", 'Set-Content alias:g gh; g pr merge 5',
  'Set-Content -Path Alias:\\g -Value gh; g pr merge 5', "$function:g = 'gh pr merge 5'; g", "New-Item function:g -Value 'gh pr merge 5'; g",
  "Set-Item function:g 'gh pr merge 5'; g", "$alias:p = 'Get-Date'", 'Add-Content alias:g gh', 'Copy-Item alias:gh alias:g',
  'shopt -s expand_aliases\nBASH_ALIASES=([g]=gh)\ng pr merge 5', 'declare -A BASH_ALIASES=([g]=gh)', 'BASH_ALIASES+=([g]=gh)',
  'BASH_CMDS[g]=/usr/bin/gh; g pr merge 5', 'BASH_CMDS+=([g]=/usr/bin/gh)'];

test('#6635: an alias to gh or az made in the command is refused for every role but the lead', () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const shell of SHELLS) for (const c of ALIASES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6635: an alias to git made in the command is refused for every role, the lead too', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of GIT_ALIASES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6635 R2: an alias whose target the shell fills in, BASH_ALIASES and hash -p to git are refused for every role', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of FILLED_ALIASES) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6635: a word the shell fills in after gh pr (or alias, extension, workflow, repo) is refused for every role but the lead', () => {
  const open: string[] = [];
  for (const role of NON_LEAD) for (const shell of SHELLS) for (const c of FILLED) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
  assert.match(ask('gh pr $S 5', 'builder').reason ?? '', /filled in by the shell/);
  assert.match(ask('Set-Alias g gh; g pr merge 5', 'builder').reason ?? '', /alias/);
});

test('#6635: the lead keeps gh aliases and filled words; other aliases, other gh calls and text that names them still pass', () => {
  for (const c of ['Set-Alias g gh; g pr merge 5', 'gh pr $S 5', 'gh pr $T x merge 5']) assert.equal(ask(c, 'lead').allow, true, `lead: ${c}`);
  const ok = ['Set-Alias ll Get-ChildItem; ll', 'New-Alias gs Get-Service', 'shopt -s expand_aliases; alias ll="ls -l"; ll', 'alias',
    'Get-Alias g', 'gh pr view 5', 'gh pr view $N', 'gh pr view --json title $N', 'gh pr list --author $ME', 'gh pr checks $PR --watch',
    'gh pr create --title "x" --body "$B"', 'gh pr comment $N --body "ok"', 'gh repo view', 'gh workflow list', 'gh run view $RUN --log',
    'gh pr', 'gh pr --help', "gh pr 'view' 5", 'hash', 'hash -r', 'hash gh', 'echo $BASH_ALIASES', 'Get-Content alias:g', 'Get-Item function:prompt', '$x = $alias:g',
    'Set-Content notes.txt "alias: gh"', 'New-Item -ItemType Directory src',
    'git log --grep alias', 'grep -rn "Set-Alias" docs', 'echo "Set-Alias g gh"', 'cb log 6635 "Set-Alias g gh; g pr merge 5"'];
  const open: string[] = [];
  // #6638 (Ahmed, Q4040): a read-only role posts a verdict but does not create a pull request
  for (const role of ROLES) for (const c of ok) {
    if (READ_ONLY_ROLES.includes(role) && /\bgh pr create\b/.test(c)) continue;
    const r = ask(c, role); if (!r.allow) open.push(`${role}: ${c}: ${r.reason}`);
  }
  assert.deepEqual(open, [], 'these are refused');
});
