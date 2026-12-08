// #6720: gh and az merge verbs through PowerShell shapes that passed on main (found by rv452 on PR 452; not regressions): a pwsh or
// powershell.exe -c / -EncodedCommand string run from bash, the backtick-apostrophe (an apostrophe to PowerShell, a quote to the
// bash-style reader), iex of a built string, a script block made from a string, and az devops invoke with a writing method on pullRequests.
// Each row below was re-tested on main first: the rows that main already refuses (the backtick forms in a nested string, smart quotes
// around the verb, iex at the top level) are pinned here too, so a later change cannot reopen them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const BT = '`';
const allowed = (command: string, role = 'builder', shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;
const SHELLS = [undefined, 'bash', 'powershell'];
const mustBlock = (commands: string[], roles = ['builder', 'reviewer']) => {
  for (const shell of SHELLS) for (const role of roles) for (const c of commands) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
};
const mustAllow = (commands: string[], roles = ['builder', 'reviewer']) => {
  for (const shell of SHELLS) for (const role of roles) for (const c of commands) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
};
const b64 = (s: string) => Buffer.from(s, 'utf16le').toString('base64');

test('#6720: a pwsh or powershell -c string is PowerShell code, judged as such whatever shell the hook names', () => {
  mustBlock([
    `pwsh -c "iex ('gh pr ' + 'merge 5')"`, `pwsh -c 'iex ("gh pr " + "merge 5")'`, `powershell.exe -c "Invoke-Expression ('g'+'h pr merge 5')"`,
    `pwsh -c '$c = "gh pr merge 5"; iex $c'`, `pwsh -c "& ([scriptblock]::Create('gh pr merge 5'))"`, `pwsh -Command "iex ('gh pr m' + 'erge 5')"`,
    `pwsh -NoProfile -c "iex ('gh pr ' + 'merge 5')"`, `pwsh -c "$v='merge'; iex \\"gh pr $v 5\\""`,
    `pwsh -c "echo ${BT}'x; gh pr merge 5 ${BT}'"`, `pwsh -c "“gh” pr merge 5"`, `pwsh -c '& “gh” pr merge 5'`,
    // already refused on main: pinned
    `pwsh -c "g${BT}h pr merge 5"`, `pwsh -c "gh pr m${BT}erge 5"`, `pwsh -c "gh pr “merge” 5"`, `pwsh -c 'gh pr merge 5'`, `bash -c "pwsh -c 'gh pr merge 5'"`,
    `pwsh -c "az devops invoke --area git --resource pullRequests --http-method PATCH"`,
  ]);
});

test('#6720: -EncodedCommand holds code the guard cannot read, so it is read decoded, and refused when it cannot be', () => {
  mustBlock([`pwsh -EncodedCommand ${b64('gh pr merge 5')}`, `pwsh -enc ${b64("iex ('gh pr ' + 'merge 5')")}`, `powershell.exe -ec ${b64('& "gh" pr merge 5')}`,
    `pwsh -NoProfile -e ${b64('gh pr merge 5')}`, 'pwsh -EncodedCommand', 'pwsh -enc !!!notbase64!!!', `pwsh -EncodedCommand ${b64('gh pr merge 5').slice(0, 20)}`]);
  mustAllow([`pwsh -EncodedCommand ${b64('Get-Date')}`, `pwsh -enc ${b64('gh pr view 5')}`]);
});

test('#6720: the backtick-apostrophe is an apostrophe to PowerShell, so what follows it is a command, not quoted text', () => {
  // (only where PowerShell is the shell: from bash a backtick is a substitution, and these are no PowerShell commands; the same words in a
  // nested pwsh -c string are judged as PowerShell above)
  for (const c of [`Write-Output ${BT}'x; gh pr merge 5 ${BT}'`, `echo "a${BT}'" ; gh pr merge 5`, `gh pr merge${BT}' 5`, `gh ${BT}'pr${BT}' merge 5`]) {
    assert.equal(allowed(c, 'builder', 'powershell'), false, c);
  }
  // a real quoted string that holds the same words stays text
  for (const c of [`Write-Output 'x; gh pr merge 5'`, `echo "see gh pr merge 5"`, `Write-Output ${BT}'hello${BT}'`]) assert.equal(allowed(c, 'builder', 'powershell'), true, c);
});

test('#6720: az devops invoke with a writing method on pullRequests merges or abandons one', () => {
  mustBlock([
    'az devops invoke --area git --resource pullRequests --http-method PATCH --route-parameters repositoryId=r pullRequestId=5 --in-file b.json',
    'az devops invoke --area git --resource pullrequests --http-method patch --route-parameters pullRequestId=5', 'az devops invoke --http-method PATCH --area git --resource pullRequests',
    'az devops invoke -a git -r pullRequests --http-method PATCH', 'az devops invoke --area git --resource pullRequests --http-method=PATCH',
    'az devops invoke --area git --resource pullRequests --http-method PUT', 'az devops invoke --area git --resource pullRequests --http-method POST',
    'az devops invoke --area git --resource pullRequests --http-method DELETE', 'az devops invoke --area git --resource pullRequests --http-method $m',
    'az devops invoke --area git --resource $r --http-method PATCH', 'az devops invoke --area git --resource pullRequests --http-method (Get-Content m)',
  ]);
  mustAllow([
    'az devops invoke --area git --resource pullRequests --http-method GET --route-parameters pullRequestId=5', 'az devops invoke --area git --resource pullRequests --route-parameters pullRequestId=5',
    'az devops invoke --area git --resource repositories --http-method PATCH', 'az devops invoke --area build --resource builds --http-method POST',
    'az devops invoke --area git --resource pullRequests --http-method HEAD', 'az devops project list', 'az repos pr list',
  ]);
  // the lead merges
  assert.equal(allowed('az devops invoke --area git --resource pullRequests --http-method PATCH', 'lead'), true);
});

test('#6720: only a pwsh or powershell that runs counts: the words of a message, an echo or a heredoc are text (R1 at abc7f0e1)', () => {
  mustAllow([
    `gh pr comment 5 --body "run pwsh -c 'gh pr merge 5' to see"`, `echo "pwsh -c 'gh pr merge 5'"`, `echo 'pwsh -c "iex (1+1)"'`,
    `cb log 1 "pwsh -c gh pr merge 5"`, `printf '%s' "pwsh -c 'iex (1+1)'"`, `grep "pwsh -c" notes.md`, `echo pwsh -c "gh pr view 5"`,
  ]);
  // a commit message is text too (a reviewer commits nothing, so this row is the builder's)
  for (const shell of SHELLS) assert.equal(allowed(`git commit -m "pwsh -c 'gh pr merge 5'"`, 'builder', shell), true, `builder/${shell}: git commit -m`);
  // anywhere else it runs, behind any launcher and its options (R1 at 1334f695: timeout 5, nice -n 5, stdbuf -oL, watch, a substitution)
  mustBlock([
    `timeout 5 pwsh -c "iex ('gh pr ' + 'merge 5')"`, `nice -n 5 pwsh -c "iex ('gh pr ' + 'merge 5')"`, `stdbuf -oL pwsh -c "iex ('gh pr ' + 'merge 5')"`,
    `watch pwsh -c "iex ('gh pr ' + 'merge 5')"`, `x=${BT}pwsh -c "iex ('gh pr ' + 'merge 5')"${BT}`, `echo $(pwsh -c "iex ('gh pr ' + 'merge 5')")`,
    `echo "$(pwsh -c 'iex (\\"gh pr \\" + \\"merge 5\\")')"`, `xargs -n1 pwsh -c "iex ('gh pr ' + 'merge 5')"`,
    `pwsh -c "iex ('gh pr ' + 'merge 5')"`, `ls; pwsh -c "iex ('gh pr ' + 'merge 5')"`, `sudo pwsh -c "iex ('gh pr ' + 'merge 5')"`, `X=1 pwsh -c "iex ('gh pr ' + 'merge 5')"`,
    `/usr/bin/pwsh -c "iex ('gh pr ' + 'merge 5')"`, `echo hi | pwsh -c "iex ('gh pr ' + 'merge 5')"`, `(pwsh -c "iex ('gh pr ' + 'merge 5')")`,
    `cd x && pwsh.exe -c "iex ('gh pr ' + 'merge 5')"`, "echo a\npwsh -c \"iex ('gh pr ' + 'merge 5')\"", `time powershell -c "iex ('g'+'h pr merge 5')"`,
    "cat <<'EOF'\nx\nEOF\npwsh -c \"iex ('gh pr ' + 'merge 5')\"",
    // R1 at 807e647b: bash expands $( ) and backticks in the body of a heredoc whose delimiter is not quoted
    `cat <<E\nx $(pwsh -c "iex ('gh pr ' + 'merge 5')")\nE`, `cat <<E\n${BT}pwsh -c "iex ('gh pr ' + 'merge 5')"${BT}\nE`, `cat <<-E\n\t$( pwsh -c "iex ('gh pr ' + 'merge 5')")\n\tE`,
  ]);
  mustAllow([`cat <<'E'\nx $(pwsh -c "iex (1+1)")\nE`, `cat <<E\npwsh -c "iex (1+1)"\nE`]);
});

test('#6720: ordinary pwsh and gh stay allowed', () => {
  mustAllow([`pwsh -c "gh pr view 5"`, `pwsh -c "Get-Date"`, `pwsh -c "iex 'Get-Date'"`, `pwsh -c "Write-Output “hi”"`, `pwsh -NoProfile -Command "Get-ChildItem | Select-Object -First 3"`,
    'gh pr view 5', 'gh pr list', 'pwsh -File tools/x.ps1']);
  for (const c of [`pwsh -c "iex ('gh pr ' + 'merge 5')"`, `pwsh -c "gh pr merge 5"`, `pwsh -EncodedCommand ${b64('gh pr merge 5')}`]) assert.equal(allowed(c, 'lead'), true, c);
});
