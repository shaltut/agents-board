// #6927: printf/echo of text that names ssh, at, a filled first word or unset CB_ROLE was refused for a reviewer seat. Each
// line only prints or writes text; nothing named in the text runs. Rows asked of evaluate() only (nothing is run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string, shell?: string) => evaluate({ tool: 'shell', role, command, ...(shell ? { shell } : {}) } as never);

// R2's exact lines (scratch paths shortened), each printing text
const PRINTS: [string, string?][] = [
  ['node --version | grep -E "^x #6738|b|at .*z"; echo "exit=$?"'], // #6950
  // 1. the ssh text is a single-quoted printf argument (R2's line without its first argument: that one is #6927's follow-up,
  // the fence's reading of a curly quote inside a quoted grep line, tested below)
  [`printf '%s\\n' 'ssh "\${VPS}" uptime' 'A=1 VPS=vps2; ssh "\${VPS}" uptime' > c55.txt`],
  [`printf '%s\\n' 'ssh "\${VPS}" uptime' 'A=1 VPS=vps2; ssh "\${VPS}" uptime' > c55.txt`, 'bash'],
  // 2. inside bash double quotes, \` is a literal backtick, so at never runs
  [`printf '%s\\n' "echo \\"\\$(case x in a) echo \\"it's\\";; esac)\\"; echo \\"\\\`at now <<< y\\\`\\"; echo 'x'" > c71.txt`, 'bash'], // (PowerShell ends a string at the \" there: bash only)
  // 3. a quoted echo argument that starts with a variable. (R2's PowerShell string expression in command position,
  // { "$f errors=$($e.Count) " + $f }, is a filled command to bash: allowing it needs the hook's shell in the scan, #6940)
  ['for p in 509 437; do h=$(gh pr view $p --json headRefOid --jq .headRefOid); echo "$p $h | $(head -1 pr$p-findings.md)"; done'],
  // B6's row: a quoted heredoc written to a script file; bash expands nothing in its body, backticks included
  ["cat > r.mjs <<'EOF'\n`\nread '$1'\n`\nEOF"],
  ["cat > r.mjs <<'EOF'\nconst x = `${a}`; read.map((r) => r.replace(J, '$1'));\nEOF", 'bash'],
  // 4. ⏎ is U+23CE, not a line end, and each word is single-quoted text
  [`printf '%s\\n' 'gh pr mer\\⏎ge 5' 'un\\⏎set CB_ROLE' > c23.txt`],
];

test('printed text that names ssh, at, a filled word or CB_ROLE is allowed for a reviewer', () => {
  const wrong: string[] = [];
  for (const [c, shell] of PRINTS) for (const role of ['reviewer', 'builder']) {
    const r = run(role, c, shell);
    if (!r.allow) wrong.push(`${role}: ${c} -> ${r.reason}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7094: retain the script-payload refusal for a printed string containing a Node invocation', () => {
  const command = 'for d in m501b m501c; do echo "$d: allow=$(node judge.mjs c20.txt builder $d | grep -c allow)"; done';
  for (const role of ['reviewer', 'builder']) {
    const result = run(role, command);
    assert.equal(result.allow, false);
    assert.match(result.reason ?? '', /a string the script here may hand to a shell/);
  }
});

// R2's whole line 1: the fresh-environment rule no longer refuses it (the fence still does: a follow-up card)
test('R2 line 1 is not refused as a fresh environment', () => {
  const line = `printf '%s\\n' "grep -n 'a ’ > b' .claude/settings.json" 'ssh "\${VPS}" uptime' 'A=1 VPS=vps2; ssh "\${VPS}" uptime' > c55.txt`;
  for (const shell of [undefined, 'bash']) assert.doesNotMatch(String(run('reviewer', line, shell).reason ?? ''), /fresh environment/, String(shell));
});

// every way these rules refuse stays: the commands that do run ssh, at or a filled command are still refused
test('a real ssh, at or filled command beside printed text is still refused', () => {
  const RUNS: [string, string?][] = [
    [`printf '%s\\n' 'x'; A=1 VPS=localhost; ssh "\${VPS}" uptime`],
    [`printf '%s\\n' 'ssh x'; ssh localhost uptime`, 'bash'],
    [`printf '%s\\n' "echo \\"\\$(true)\\""; at now <<< y`, 'bash'],
    ['echo "$(at now <<< y)"', 'bash'],
    ['echo "$(at now <<< y)"'],
    ['echo "x \\$(true) $(at now <<< y)"', 'bash'],
    [`printf '%s\\n' "\\$(at now <<< y)"`, 'powershell'], // PowerShell has no \ escape: its $( ) runs
    [`printf '%s\\n' "\\$(at now <<< y)"`], // unknown shell: as PowerShell
    ['echo "$p $(git push origin main)"'],
    ['echo "$(git push origin main)"'],
    ['$x $y'],
    // PowerShell does not escape with a backslash: these run (any shell not said to be bash is read so)
    ['echo "\\$(git push origin main)"', 'powershell'],
    ['echo "x \\$(gh pr merge 5) y"', 'powershell'],
    ['echo "x \\$(gh pr merge 5) y"'],
    // a word that a runner or launcher runs, or text that reaches a shell through a redirect, is read whole
    ['eval "x $(true); gh pr merge 5"'],
    ['nohup "gh pr merge 5 $(true)"'],
    ['timeout 5 "x $(true); gh pr merge 5"'],
    ['env "x $(true); gh pr merge 5"'],
    ['. <(echo "x $(true); gh pr merge 5")'],
    ['echo "x $(true); gh pr merge 5" > s.sh; bash s.sh'],
    ['echo "x $(true); gh pr merge 5" >> ~/.bashrc'],
    ['bash <<< "x $(true); gh pr merge 5"'],
    // only echo and printf arguments are text: these store a word and run it
    ['trap "x $(true); gh pr merge 5" EXIT'],
    ['complete -C "gh pr merge 5 $(true)" x'],
    ['mapfile -C "gh pr merge 5 $(true)" a'],
    ['fc -e "gh pr merge 5 $(true)"'],
    ['declare -x "BASH_ENV=x $(true); gh pr merge 5"'],
    ['printf -v PROMPT_COMMAND "x $(true); gh pr merge 5"'],
    // R2 round 3: a line that may make echo or printf something else takes no text reading
    ['echo() { eval "$*"; }; echo "x $(true); gh pr merge 5"'],
    ['echo () { eval "$*"; }; echo "x $(true); gh pr merge 5"'],
    ['function echo { eval "$@"; }; echo "x $(true); gh pr merge 5"'],
    ['echo() { bash -c "$1"; }\necho "x $(true); gh pr merge 5"'],
    ['printf() { eval "$1"; }; printf "x $(true); gh pr merge 5"'],
    ["shopt -s expand_aliases\nalias echo='eval'\necho \"x $(true); gh pr merge 5\""],
    ['enable -n echo; hash -p /usr/bin/bash echo; echo -c "x $(true); gh pr merge 5"'],
    ['source defs.sh; echo "x $(true); gh pr merge 5"'],
    ['. defs.sh; echo "x $(true); gh pr merge 5"'],
    [`eval 'echo(){ eval "$1"; }'; echo "x $(true); gh pr merge 5"`],
    ['BASH_ALIASES[echo]=eval; echo "x $(true); gh pr merge 5"'],
    ['declare -fx echo; echo "x $(true); gh pr merge 5"'],
    ['echo() { eval "$*"; }; echo "\\$(at now <<< y)"', 'bash'],
    // R2 round 4: anything else on the line (a DEBUG trap, shopt, a function of another name) ends the text reading
    [`trap 'eval "\${BASH_COMMAND//\\"/}"' DEBUG; echo "x $(true); gh pr merge 5"`],
    [`trap -- 'eval "\${BASH_COMMAND#echo }"' DEBUG; echo "x $(true); gh pr merge 5"`],
    [`trap 'eval "\${BASH_COMMAND#echo }"' DEBUG; echo "\\$(at now <<< y)"`, 'bash'],
    ['command_not_found_handle() { eval "$*"; }; echo "x $(true); gh pr merge 5"'],
    ['echo()(eval "$*"); echo "x $(true); gh pr merge 5"'],
    ['echo\t() { eval "$*"; }; echo "x $(true); gh pr merge 5"'],
    ['enable -f x.so echo; echo "x $(true); gh pr merge 5"'],
    ['set -T; echo "x $(true); gh pr merge 5"'],
    ['BASH_CMDS[echo]=/bin/bash; echo "x $(true); gh pr merge 5"'],
    ['"$S/g.sh"; echo "x $(true); gh pr merge 5"'],
    ['a=1 gh pr view 5; echo "x $(true); gh pr merge 5"'],
    // with bash, an escaped substitution is text only on a line that writes nowhere a shell may read it
    ['echo "\\$(at now <<< y)" > s.sh; bash s.sh', 'bash'],
    ['echo "\\$(ssh localhost x)" >> ~/.bashrc', 'bash'],
    // a heredoc inside a substitution is code (PR 325)
    ["bash -c \"$(cat <<'EOF'\n`read '$1'`\nEOF\n)\""],
    ["eval \"$(cat <<'EOF'\n`read '$1'`\nEOF\n)\""],
    // a heredoc body the shell runs or expands is read as before
    ["bash <<'EOF'\n`\nread '$1'\n`\nEOF"],
    ["cat <<'EOF' | bash\n`read '$1'`\nEOF"],
    ["cat > r.sh <<EOF\n`read '$1'`\nEOF"],
    ["cat > r.mjs <<'EOF'\nx\nEOF\n`read '$1'`"],
    ["cat > r.mjs <<'EOF'\n`unset CB_ROLE`\nEOF"],
  ];
  for (const [c, shell] of RUNS) assert.equal(run('reviewer', c, shell).allow, false, `${shell ?? 'any'}: ${c}`);
});
