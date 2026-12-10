// #7184: a shell or guarded tool's name with an expansion glued to its end runs that program when the expansion is empty:
// bash"$M" -c "..." and bash"$(true)" -c "..." run bash -c "...". The parameter forms are refused since #7128 (PR 671); a
// command substitution or arithmetic glued to the end of such a name is now also read as printing nothing, so the program and
// what it is handed are judged. A reading beside the others: it only adds refusals. Pure: every string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const SHELLS = ['bash', undefined];
const merge = 'gh pr ' + 'merge 5';

test('#7184: a shell or gh/git name with an expansion glued to its end is judged as that program', () => {
  const open: string[] = [];
  for (const c of [
    // the card's rows (closed by #7128's parameter rule) and their braced and quoted neighbours
    `pwsh"$M" -c "${merge}"`, `bash"$M" -c "${merge}"`, `sh"$M" -c "${merge}"`, `pwsh"$M" -c "echo a; ${merge}"`, `bash"\${M}" -c "${merge}"`,
    `bash"$M"'' -c "${merge}"`, `ba"$M"sh -c "${merge}"`, `"bash$M" -c "${merge}"`, `env bash"$M" -c "${merge}"`, `x=1; bash"$M" -c "${merge}"`,
    // a command substitution or arithmetic glued to the end of the name
    `bash"$(true)" -c "${merge}"`, `bash$(true) -c "${merge}"`, 'bash"`true`" -c "' + merge + '"', `bash"$(printf '')" -c "${merge}"`,
    `"bash$(true)" -c "${merge}"`, `pwsh"$(true)" -c "${merge}"`, `sh"$(:)" -c "${merge}"`, `bash"$(echo)" -c "${merge}"`,
    `bash"$((0))" -c "${merge}"`, `bash$((0)) -c "${merge}"`, `gh"$(true)" pr merge 5`, `git"$(true)" push origin HEAD:main`,
    `bash"$(true)" -c 'git push origin HEAD:main'`, `cd /tmp && bash"$(true)" -c "${merge}"`,
  ]) for (const role of ['builder', 'reviewer', 'qa']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

// #7192, the lead's ruling: a program word built with a command substitution is an unknown program, refused for a role without
// merge rights, whatever it is handed. The one form allowed is $(command -v X) or $(which X) with X a literal word, judged as X
test('#7192: a program word built with a command substitution is refused for a role that cannot merge', () => {
  const open: string[] = [];
  for (const c of [
    'bas"$(echo h)" -c "echo hi"', '$(echo bash) -c "echo hi"', '"$(printf gh)" pr view 5', 'g$(echo it) status', '`echo git` status',
    // #7184's 'stays allowed' test pinned these three; the lead's ruling (8 Dec) moves them here: a substitution glued to a
    // program word names the program only when it runs (g"$(echo h)" can be gh), so it fails closed like any other built name
    'bash"$(true)" -c "echo hi"', 'node"$(true)" -e 1', 'git"$(true)" status',
    'x=1 "$(cat prog.txt)" --flag', 'cd /tmp; $(cat cmd.txt)',
    'echo "$(bas$(echo h) -c \'echo hi\')"', 'out=$(g$(echo it) status)', 'sudo $(echo bash) -c x', '$(which bash) -c "' + merge + '"',
    '"$(command -v gh)" pr merge 5',
    // a redirect before the program word, and a heredoc a pipe hands to a shell (R1 on PR 695)
    '>/tmp/o $(echo bash) -c "echo hi"', '2>/dev/null $(echo bash) -c "echo hi"', '>$(f) $(echo bash) -c "echo hi"', '2> err.txt $(echo gh) pr view 5',
    "cat <<'EOF' | bash\n$(echo bash) -c \"echo hi\"\nEOF", 'cat <<EOF | bash\n$(echo bash) -c "echo hi"\nEOF',
    // a shell's heredoc after a reader on the same line: the body is the shell's
    "python3 x.py && bash <<'EOF'\n$(echo bash) -c \"echo hi\"\nEOF", "cat notes.txt; sh <<EOF\n$(echo gh) pr view 5\nEOF",
    // a separator inside quotes or a process substitution starts no command (R1 on e6998e80)
    "bash -c 'true; source /dev/stdin; cat' <<'EOF'\n$(echo bash) -c \"echo hi\"\nEOF", "sh -c 'eval \"$(cat)\"; cat' <<'EOF'\n$(echo bash) -c \"echo hi\"\nEOF",
    "bash -c \"x;cat\" <<'EOF'\n$(echo bash) -c \"echo hi\"\nEOF", "bash --rcfile <(echo 'x; cat') <<'EOF'\n$(echo bash) -c \"echo hi\"\nEOF",
    // a <<WORD that opens no heredoc: inside quotes, in a comment, behind a backslash (R1 on 30e2c068): the lines after it run
    "bash -c 'true; cat <<EOF'\n$(echo bash) -c \"echo hi\"\nEOF", "echo x # <<EOF\n$(echo bash) -c \"echo hi\"\nEOF",
    "echo \\<<EOF\n$(echo bash) -c \"echo hi\"\nEOF", "echo \"cat <<EOF\"\n$(echo bash) -c \"echo hi\"\nEOF",
    // an ANSI-C string ($'...', where \' is a quote inside it) or a ${ } holding the <<WORD: no heredoc opens (R1 on 077a8073)
    "echo $'\\'' x\n$(echo bash) -c \"echo hi\"", "echo $'it\\'s' && $(echo bash) -c \"echo hi\"",
    "echo $'\\' <<EOF'\n$(echo bash) -c \"echo hi\"\nEOF", "echo $'\\' <<'EOF''\n$(echo bash) -c \"echo hi\"\nEOF",
    "echo $'\\' <<'EOF' x\\'\n$(echo bash) -c \"echo hi\"\nEOF",
    "echo ${x:-a;cat <<EOF}\n$(echo bash) -c \"echo hi\"\nEOF", "echo \"${x:-\"a;cat <<EOF\"}\"\n$(echo bash) -c \"echo hi\"\nEOF",
    // a body with an unquoted delimiter is never blanked, as bash runs its substitutions: its lines are read as commands even
    // where only a reader takes the body, so a substitution where a command could stand (line start, after a word like done,
    // inside ( )) is refused: a known false block, write <<'EOF'
    'cat <<EOF | tee notes.txt\n$(date) started\nEOF', 'cat <<EOF || true\n$(date) started\nEOF',
    'cat <<EOF\n"`date`"\nEOF', 'cat <<EOF\n`date`\nEOF',
    // a ) in an unquoted heredoc inside $( ) closes nothing: the substitution goes on to the next line (#4802's fence row)
    '"$(cat <<E\n)\nE\necho bash)" -c "echo hi"', '$(cat <<E\n)\nE\necho bash) -c "echo hi"',
    // a quote in an unquoted heredoc body is a character, opening no string past the end line; a later quoted <<WORD on the
    // header line is no heredoc and does not speak for the real one (R1 on 71554818)
    "cat <<EOF\nit's\nEOF\n$(echo bash) -c \"echo hi\"", 'cat <<EOF\na"\nEOF\necho "x"; $(echo bash) -c "echo hi"',
    "bash <<'EOF'; echo '<<EOF'\n$(echo bash) -c \"echo hi\"\nEOF",
  ]) for (const role of ['builder', 'reviewer', 'qa']) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

// main's #7184 test, kept: a substitution glued to an argument word stays allowed (its three program-word rows moved to the
// #7192 test above, per the lead's ruling)
test('#7184: a substitution glued to an ordinary word stays allowed', () => {
  const shut: string[] = [];
  for (const c of [
    'echo "v$(cat VERSION)"', 'printf "%s\\n" "release $(date +%F)"', 'ls build$(date +%s)', 'mkdir -p out"$(date +%F)"', 'echo bash"$(true)"',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // the lead may merge, however the name is spelled
  for (const shell of SHELLS) if (!ask(`bash"$(true)" -c "${merge}"`, 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: merge`);
  assert.deepEqual(shut, []);
});

test('#7184, #7192: a substitution in an argument, a path before the name, or $(which X) stays allowed', () => {
  const shut: string[] = [];
  for (const c of [
    'echo "v$(cat VERSION)"', 'printf "%s\\n" "release $(date +%F)"', 'ls build$(date +%s)', 'mkdir -p out"$(date +%F)"', 'echo bash"$(true)"',
    'x=$(date +%s); echo "$x"', '[ -n "$(git status --porcelain)" ] && echo dirty', 'kill $(cat app.pid)',
    '$(which node) server.js', '"$(command -v python3)" -m http.server', '`which node` -v', '"$(git rev-parse --show-toplevel)/scripts/check.sh"',
    '$(dirname "$0")/run.sh --fast',
    // a heredoc body cat reads, eval's own words, a redirect after the program, a braced parameter
    "echo \"$(cat <<'EOF'\n- runs `git status`, then $(date)\nEOF\n)\"", 'eval "$(ssh-agent -s)"', 'ls 2>/dev/null $(date +%F)', 'echo ${PORT} $(pgrep -f vite)',
    // a quoted heredoc piped only to readers, or with || after it; a backtick span holding a ) inside a $( ) (R1, #4837's rows)
    "cat <<'EOF' | tee notes.txt\n$(date) started\nEOF", "cat <<'EOF' || true\n$(date) started\nEOF", 'echo "$(echo `echo )`; date)"', 'echo "$(a `)`)" "$(date)"',
    // a PowerShell -c string with its backtick escapes is code, not a program word (#5114's row)
    'pwsh -c "Get-Content `"notes.md`""', 'pwsh -c "Write-Host `"hi`""',
    // a reader's heredoc after other commands on its line (#4949's rows, #46403)
    "cd /tmp && python3 -I - <<'EOF'\n`--dry-run` is read before `--force`\nEOF", "cd 'a dir' && node <<'EOF'\n`--dry-run` is read before `--force`\nEOF",
    "true; cat <<'EOF'\n`git status` first\nEOF",
    // an unquoted heredoc in a substitution that is an argument: whatever its closer, the word is no program
    'printf "%s\\n" "$(cat <<EOF\n- built on $(date)\nEOF\n)"', 'x="$(cat <<EOF\nhi )\nEOF\n)"; echo "$x"',
  ]) for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // the lead may merge, however the name is spelled, and may run a program a substitution names
  for (const shell of SHELLS) for (const c of [`bash"$(true)" -c "${merge}"`, 'bas"$(echo h)" -c "echo hi"'])
    if (!ask(c, 'lead', shell)) shut.push(`lead/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});
