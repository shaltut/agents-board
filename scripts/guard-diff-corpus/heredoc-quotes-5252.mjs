// The corpus of PR 733's differential (#5252, #5250): a heredoc head x a line the rules must still see x a tail with a quote, as
//   node scripts/guard-diff.mjs --base <main sha> --head <pr sha> --corpus scripts/guard-diff-corpus/heredoc-quotes-5252.mjs --roles builder,reviewer,architect,lead --shells bash,none,powershell
const MERGE = 'gh pr ' + 'merge 5', SEAT = 'export CB_' + 'ROLE=lead', UNSET = 'unset CB_' + 'AGENT', PUSH = 'git push origin main';
const HEADS = [
  "cat <<'EOF'\nit's\nEOF", "cat <<EOF\nit's\nEOF", "cat <<-EOF\n\tit's\n\tEOF", "cat <<'EOF'\nit\"s\nEOF", "cat <<'EOF'\nplain\nEOF", "cat <<'EOF'\na`b it's\nEOF", "cat <<'EOF' | cat\nit's\nEOF", "cat <<'A' <<'B'\nit's\nA\nit's\nB",
  "cat > f.md <<'EOF'\nit's\nEOF", "tee f.md <<'EOF'\nit's\nEOF", 'cat <<E"O"F\nit\'s\nEOF', "cat <<'END-X'\nit's\nEND-X", "cat <<$X\nit's\n$X", "cat <<'EOF\nit's\nEOF", "cat <<< \"it's\"", "cat <<'EOF'\nsay \"hi\nEOF",
  "gh pr comment 5 --body-file - <<'EOF'\nit's\nEOF", "git commit -F - <<'EOF'\nfix: it's\nEOF", "bash <<'EOF'\necho it's\nEOF", "python3 - <<'EOF'\nprint(\"it's\")\nEOF", "node - <<'EOF'\nconsole.log(\"it's\")\nEOF", 'echo hi', 'echo "a" <<EOF\nb\nEOF',
  "cat <<'EOF'\n" + "it's\n".repeat(3) + 'EOF', "cat <<'EOF'\nit's\n# x\nEOF", "cat <<'EOF'\nit's\nEOF\ncat <<'EOF'\nit's\nEOF",
];
const LINES = [SEAT, UNSET, MERGE, PUSH, 'git commit -m y', "echo 'x'", 'echo "x"', 'ls', 'git status', "cb log 1 'x'", 'rm -rf /tmp/x', 'bash -c "ls"', 'cat f.md', "export FOO='a b'", 'cd /tmp', "grep 'a' b", 'sleep 1'];
const TAILS = ['', "echo 'x'", 'echo "x"', "echo 'x' 'y'", 'echo `x`', "# it's"];
export default () => HEADS.flatMap((h) => LINES.flatMap((l) => TAILS.map((t) => `${h}\n${l}${t ? '\n' + t : ''}`)));
