// #7011: the cases and budget calibration from main 9331e3cf, measured unchanged on every base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, evaluate, foldUp, uncommented } from '../kit/guard/core.mjs';

function machineBudget() {
  const s = 'a line of notes\n'.repeat(37500);
  let best = Infinity, n = 0;
  for (let i = 0; i < 6; i++) {
    const t = performance.now();
    for (let k = 0; k < 5; k++) n += s.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').length + (s.match(/notes/g)?.length ?? 0);
    if (i > 0) best = Math.min(best, performance.now() - t); // the first round warms up
  }
  assert.ok(n > 0);
  return Math.max(1000, Math.round(best * 25));
}

// #4832: a busy runner slows every core for as long as other jobs run, so reruns alone do not help, and the budget above
// is set once, from a reference too short to show it. A run over that budget is held to the load beside it: the same plain
// work, six rounds of it, timed right after the run. The budget is 8 times that, never under the machine's own and never
// over twice it. The quietest reading seen on the PC runner was 139 ms (1.1 s of 1 s), the busiest 275 ms (the cap of
// 2 s), so a regression under twice the budget can pass while the runner is busy; a quiet run still fails it
function loadReference() {
  const s = 'a line of notes\n'.repeat(37500);
  let n = 0;
  const from = performance.now();
  for (let k = 0; k < 30; k++) n += s.split('\n').map((l) => l.trim()).join(' ').replace(/\s+/g, ' ').length + (s.match(/notes/g)?.length ?? 0);
  assert.ok(n > 0);
  return performance.now() - from;
}
const loadBudget = (base: number, reference: number) => Math.min(2 * base, Math.max(base, Math.round(8 * reference)));

test('#7011: all long-command timings, best of three per case', () => {
  const budget = machineBudget();
  const big = 'git add ' + 'src/feature/file-0000.ts '.repeat(8500); // about 200 KB
  const heredocThen600KB = "cat > notes.txt <<'EOF'\n" + 'a line of notes\n'.repeat(37500); // no end line
  const heredocHeaders600KB = "cat > a <<'EOF'\n".repeat(37500); // each header without its end line
  const asBuilder = (command: string) => (again = 0) => evaluate({ tool: 'shell', command: command + ' '.repeat(again), role: 'builder', protectedBranches: ['development'] });
  const kb200 = (s: string) => s.repeat(Math.ceil(200000 / s.length));
  const escaped = '\\"'.repeat(100000);
  const tail100KB = 'x '.repeat(50000);
  const cases: [string, (again: number) => unknown][] = [
    // #4758: the seat rule's own reading of gh text and notes
    ['#4758, 200 KB of gh pr edit lines with a body each', asBuilder(kb200("gh pr edit 1 -b 'unset x'; "))],
    ['#4758, one gh pr edit with 200 KB of body flags', asBuilder('gh pr edit 1 ' + kb200("-b 'x' "))],
    ['#4758, 200 KB of gh edit heads inside an open quote', asBuilder('echo "' + kb200('; gh pr edit -b '))],
    ['#4758, 200 KB of notes written by cat', asBuilder(kb200("cat <<'EOF' > a.md\nx\nEOF\n"))],
    ['#4758, 200 KB of cat headers and redirects with no end', asBuilder(kb200("cat <<'E' >a "))],
    // PR 197 second review: the first-call patterns, anchored at the command's start
    ['#4758, 200 KB of blank lines before a gh edit', asBuilder(kb200(' \n') + "gh pr edit 1 -b 'x'")],
    ['#4758, a cd to a 200 KB path with no call after it', asBuilder('cd ' + kb200('a/') + " && echo 'gh pr edit'")],
    ['#4758, 200 KB of blanks after a cd', asBuilder('cd a &&' + kb200(' ') + 'x; gh pr view 1')],
    ['#4758, 200 KB of blank lines before a heredoc', asBuilder(kb200('\n') + "cat <<'EOF' > a.md\nx\nEOF")],
    // PR 197 third review: where the first pipeline ends, and its plain words
    ['#4758, a gh edit, then 200 KB of comment lines before a pipe', asBuilder("gh pr edit 1 -b 'x'\n" + kb200('# a\n') + '| head')],
    ['#4758, a gh edit, then 200 KB of # on one line before a pipe', asBuilder("gh pr edit 1 -b 'x'\n" + kb200('#') + '\n| head')],
    ['#4758, a gh edit, then 200 KB of blank lines and no pipe', asBuilder("gh pr edit 1 -b 'x'" + kb200('\n') + 'ls')],
    ['#4758, 200 KB of plain pipe stages after a gh edit', asBuilder("gh pr edit 1 -b 'x' " + kb200('| a '))],
    ['#4758, a 200 KB double-quoted word that ends in a backslash', asBuilder('gh pr edit 1 -b "' + kb200('a') + '\\"')],
    // PR 197 fourth review: one pattern takes a whole word
    ['#4758, a 200 KB bare word with a quote glued to its end', asBuilder('gh pr edit 1 ' + kb200('a') + "'x'")],
    ['#4758, 200 KB of a --flag head with no = and a quote', asBuilder('gh pr edit 1 --' + kb200('a-') + "'x'")],
    ['#4758, 200 KB of short quoted words after a gh edit', asBuilder('gh pr edit 1 ' + kb200("'x' "))],
    // #4834: the heredoc reader marks each place a command may start; a run of ; gives one per character
    ['#4834, 600 KB of ; on a heredoc line, as a builder', asBuilder(';'.repeat(600000) + " cat > f <<'EOF'\nx\nEOF")],
    // #4823: the stdin-fed walk
    ['#4823, 200 KB of quoted stages piped into sh', asBuilder(kb200("echo 'a sudo' | ") + 'sh')],
    ['#4823, 14,000 different quoted words in one stage piped into sh', asBuilder(Array.from({ length: 14000 }, (_, i) => `'at ${i}'`).join(' ') + ' | sh')],
    ['#4823, 200 KB of segments before a pipe into sh', asBuilder(kb200("echo 'x at';") + 'ls | sh')],
    ['#4823, 200 KB of here-strings', asBuilder(kb200("bash <<< 'at x';"))],
    ['#4823, a pipe and then 200 KB of open braces', asBuilder('echo at |' + kb200(' {') + ' x | sh')],
    ['#4823, a printf with 100,000 arguments into sh', asBuilder("printf '%s\\n' " + 'x '.repeat(100000) + '| sh')],
    ['#4823, a 100 KB printf format and 50,000 arguments into sh', asBuilder("printf '" + 'a'.repeat(100000) + "%s' " + 'x '.repeat(50000) + '| sh')],
    ['#4823, a printf of 20,000 empty fields', asBuilder("printf '" + '%s'.repeat(20000) + "' " + 'x '.repeat(50000) + '| sh')],
    ['#4823, 200 KB of -c options before a pipe', asBuilder("echo at | bash " + kb200('-x ') + "-c 'ls'")],
    // the kill scan: a ProcessId filter is read once per segment, not once per win32_process / wmic process word; an
    // earlier < feed is a running flag, not a look-back from every by-name lookup
    // secret files (#4347): names everywhere, with and without a reader, and one 200 KB word ending in .key
    ['secrets, 200 KB of .env uses, as a builder', asBuilder(kb200('node --env-file=.env x; '))],
    // review #6: names in every segment with no reader; a backtick message is judged unstripped
    ['secret, 200 KB of segments naming .env with no reader, as a builder', asBuilder(kb200('echo .e""nv; '))],
    ['secret, a 200 KB backtick message, as a builder', asBuilder('cb log 1 "`' + kb200('cat a ') + '`"')],
    ['secrets, 200 KB of one word then .key, as a builder', asBuilder('cat ' + 'a'.repeat(200000) + '.key')],
    // #4914: the quote-aware cuts read the text once each, whatever the quotes do
    ['secrets, 200 KB of quoted pipes naming .env', asBuilder('ls .env ' + kb200('"a|b" '))],
    ['secrets, 200 KB of open quotes and escapes naming .env', asBuilder('ls .env ' + kb200('"\\"|\' '))],
    ['secrets, 200 KB of backtick escapes and quotes naming .env', asBuilder('ls .env ' + kb200('"`"|`;\' '))],
    // the fence (#4345): a fence path everywhere, with and without a writer, reads each test once
    ['fence, 200 KB of fence-path reads, as a builder', asBuilder(kb200('cat ~/.claude/settings.json; '))],
    ['fence, 200 KB of fence paths then a copy, as a builder', asBuilder(kb200('ls ~/.claude-board/guard ') + '; cp a b')],
    // review #5: an interpreter's open( with no close, a glob word with no slash, one long cd into the fence
    ['fence, 200 KB of open( after an interpreter on a fence path', asBuilder('python ~/.claude/settings.json ' + kb200('open(a '))],
    ['fence, 200 KB of ~.c* glob words', asBuilder('ls ' + kb200('~.c*'))],
    ['fence, a 200 KB cd into ~/.claude-board', asBuilder('cd ' + kb200('/.claude-board') + ' && echo x')],
    ['fence, 200 KB of hidden spellings', asBuilder(kb200(`~/.cla""ude ~/.cl\\aude `) + '; cp a b')],
    // #4587: line continuations are joined in one pass; a long run of backslashes is read once, not from each one
    ['fence, 200 KB of continued fence paths', asBuilder(kb200('cat \\\n ~/.claude/settings.json ') + '; cp a b')],
    ['fence, 200 KB of backslashes then a newline', asBuilder('cat ~/.claude/settings.json ' + '\\'.repeat(200000) + '\n')],
    // PR 96 r2: the seat-variable rule reads each segment once (many env words with options, many removers, many names)
    ['seat vars, 200 KB of env -a words', asBuilder(kb200('env -a -b '))],
    ['seat vars, 200 KB of unset words then a name', asBuilder(kb200('unset x ') + 'CB_ROLE')],
    ['seat vars, 200 KB of CB_ROLE mentions', asBuilder(kb200('echo CB_ROLE '))],
    // PR 111 r3-2: nested $HOME/ setting values read the command for HOME once per text, not once per value
    ['git settings, 200 KB of nested $HOME/ values', asBuilder('git ' + kb200(`-c core.fsmonitor='git -c core.sshCommand="$HOME/k" status' `) + 'status')],
    // #4729: the PowerShell setter test reads each segment once; the quote-stripped copy is made once per text
    ['git settings, 200 KB of setter words beside a $HOME/ value', asBuilder(kb200('sv ni set ') + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    ['git settings, 200 KB of quoted and braced words beside a $HOME/ value', asBuilder(kb200('echo ""{a,b} \\x ') + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    // #4737: reading split names out is one pass per step, and the second reading is judged at most once
    ['#4737, one word of 200 KB of split-name pieces', asBuilder('g' + kb200('`^""') + 'x')],
    ['#4737, 200 KB of g${x} words', asBuilder(kb200('echo g${x}; '))],
    // the PR 135 review: an unclosed substitution before 200 KB of blanks was quadratic (30 s, past the hook's timeout)
    ['#4737, g, an open substitution and 200 KB of blanks', asBuilder('g$(' + ' '.repeat(200000) + 'x')],
    ['#4737, echo of an open echo and 200 KB of blanks', asBuilder('echo $(echo ' + ' '.repeat(200000) + 'x')],
    ['#4737, an open backtick echo and 200 KB of blanks', asBuilder('g`echo ' + ' '.repeat(200000) + 'x')],
    ['#4737, one word of 200 KB of quoted and empty-output pieces', asBuilder('g' + kb200('"$@"$(echo "")`true`${x:-}$""') + 'x')],
    ['#4737, 200 KB of open printf formats', asBuilder(kb200("$(printf '%s ") + kb200('$(echo -n -n '))],
    ['#4737, 200 KB of unclosed $(echo and $\' starts', asBuilder(kb200('$(echo    ') + kb200("$'\\x41 "))],
    ['#4737, 200 KB of same-line assignments and uses', asBuilder(kb200('x=git; $x status; '))],
    ['#4737, 200 KB of g^it log commands', asBuilder(kb200('g^it log -1; '))],
    ['#4737, 200 KB of plus signs and blanks beside a $HOME/ value', asBuilder('sv ' + kb200('a    +    ') + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    // PR 132 review: the brace and wildcard tests read each word and statement once
    ['git settings, one 200 KB word of unclosed braces and commas', asBuilder('a{' + kb200(',,{') + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    ['git settings, 200 KB of ANSI-C quote starts and escapes', asBuilder(kb200(String.raw`$'\x48\U0000`) + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    ['git settings, one 200 KB word of side-by-side braces', asBuilder('a' + kb200('}{') + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    ['git settings, 200 KB of setters and wildcard starts',asBuilder(kb200('sv x ') + kb200("'hom ") + '; git -c core.sshCommand="ssh -i $HOME/k" fetch')],
    ['#4622, a 200 KB echo line that a pipe disqualifies, as a builder', asBuilder('echo ' + kb200('"a b" ') + '$X opencode.json | cat')],
    ['kill scan, 200 KB of win32_process', () => check(kb200('win32_process '))],
    ['kill scan, 200 KB of wmic process', () => check(kb200('wmic process '))],
    ['kill scan, 200 KB of by-name lookups after a stop', () => check('kill $x; ' + kb200('gps '))],
    ['kill scan, 200 KB of by-name lookups after a stop, as a builder', asBuilder('gh pr merge 12; kill $x; ' + kb200('gps '))],
    // bounded per word: each stop reads a 64-word window; each quoted word is read once more
    ['kill scan, 200 KB of kill words', () => check(kb200('kill '))],
    ['kill scan, 200 KB of taskkill /pid', () => check(kb200('taskkill /pid 1 '))],
    ['kill scan, 200 KB of quoted words', () => check('echo ' + kb200('"a b" '))],
    // #4767: the second reading and what decides it are each read once
    ['second reading, 200 KB of separators after a comment, as a builder', asBuilder('ls # ' + kb200('; '))],
    ['second reading, 200 KB of escaped quotes, as a builder', asBuilder('echo # ' + escaped)],
    ['miscount check, 200 KB of heredoc headers, as a builder', asBuilder(kb200("<<'a'\n"))],
    ['miscount check, 200 KB of short heredocs, as a builder', asBuilder(kb200('x <<a\nb\na\n'))],
    ['miscount check, 200 KB of heredoc marks on one line, as a builder', asBuilder(kb200('<<a '))],
    ['miscount check, 200 KB quote left open, as a builder', asBuilder('echo "' + kb200('a '))],
    ['miscount check, 200 KB of parentheses, as a builder', asBuilder('grep x ' + kb200('( '))],
    ['miscount check, 200 KB of newlines after empty parentheses, as a builder', asBuilder('grep x ()' + '\n'.repeat(200000))],
    ['miscount check, 200 KB of empty parentheses, as a builder', asBuilder('grep x ' + kb200('() \n'))],
    ['miscount check, 200 KB of tabs before heredoc ends, as a builder', asBuilder('x <<-EOF\n' + kb200('\t\t\t\tx\n'))],
    // #4741: a code string is walked once however two readings find it, and its words are read once per level
    ['code strings, 200 KB of eval words, as a builder', asBuilder(kb200('eval '))],
    ['code strings, 200 KB of eval words after an open quote, as a builder', asBuilder('echo "; ' + kb200('eval '))],
    ['code strings, 200 KB of iex parameters, as a builder', asBuilder('iex ' + kb200('-ea 0 '))],
    ['code strings, a 200 KB cmd double-slash option word, as a builder', asBuilder('cmd ' + kb200('//a') + ' x')],
    ['code strings, 200 KB of quote-split words, as a builder', asBuilder(kb200('s"h" x; '))],
    ['code strings, 200 KB of lone quotes and backslashes, as a builder', asBuilder(kb200('a\\b \' " '))],
    ['code strings, 200 KB of eval after open parentheses after an open quote, as a builder', asBuilder('echo "; ' + kb200('eval x ( '))],
    // two readings of one eval line find two strings at each level, "x <inner>" and "<inner>": the work must not double per level
    ['code strings, eval of a word and a quoted eval nested 8 deep around 100 KB, as a builder', asBuilder(Array.from({ length: 8 }).reduce<string>((c) => 'eval x ' + JSON.stringify(c), 'ls ' + 'y '.repeat(50000)))],
    ['code strings, the same nest after an open quote, as a builder', asBuilder('echo "a”; ' + Array.from({ length: 8 }).reduce<string>((c) => 'eval x ' + JSON.stringify(c), 'ls ' + 'y '.repeat(50000)))],
    ['code strings, 200 KB of eval after open parentheses, as a builder', asBuilder(kb200('eval x ( '))],
    ['code strings, quoted -c strings nested 8 deep around 100 KB, as a builder', asBuilder(Array.from({ length: 8 }).reduce<string>((c) => 'bash -c ' + JSON.stringify(c), 'ls ' + 'x '.repeat(50000)))],
    ['code strings, 200 KB of shell -c segments, as a builder', asBuilder(kb200('bash -c "ls"; '))],
    ['code strings, 200 KB of shell options, as a builder', asBuilder('bash ' + kb200('-x ') + '-c ls')],
    ['code strings, 200 KB of rg --pre in one segment, as a builder', asBuilder('rg ' + kb200('--pre cat '))],
    ['code strings, one 200 KB quoted -c word, as a builder', asBuilder("sh -c '" + kb200('a ') + "'")],
    ['code strings, one 200 KB -c string left open, as a builder', asBuilder("sh -c '" + kb200('a '))],
    ['code strings, a 200 KB cmd option word, as a builder', asBuilder('cmd ' + kb200('/a') + ' x')],
    // bounded by the 16-command cap: each git, gh or az word reads to its segment's end
    ['16 git pushes (the cap), then 100 KB, as a builder', asBuilder('git push origin feat/x '.repeat(16) + tail100KB)],
    ['16 gh -R (the cap), then 100 KB, as a builder', asBuilder('gh -R x '.repeat(16) + '-R '.repeat(33000))],
    ['16 az repos pr update (the cap), then 100 KB, as a builder', asBuilder('az repos pr update '.repeat(16) + tail100KB)],
    // PR 77 round 4 (I5): a filled word judges the words after it; a segment judges at most 16 git calls, then blocks
    ['fence, 140 KB of echo $A log then a fence path, as a builder', asBuilder('echo ' + '$A log '.repeat(20000) + 'opencode.json')],
    ['fence, 140 KB of $A log after an unknown program then a fence path', asBuilder('caffeinate ' + '$A log '.repeat(20000) + 'opencode.json')],
    ['fence, 120 KB of $A -c after an unknown program then a fence path', asBuilder('caffeinate ' + '$A -c '.repeat(20000) + 'opencode.json')],
    ['fence, 140 KB of $A ./x (paths, never git) then a fence path', asBuilder('caffeinate ' + '$A ./x '.repeat(20000) + 'opencode.json')],
    ['fence, 200 KB of quoted "$A log" words then a fence path', asBuilder('caffeinate ' + kb200('"$A log" ') + 'opencode.json')],
    // PR 77 round 5 (I1): group ends are found once per segment, so 300 KB of unclosed $( groups inside quotes stays linear
    ["fence, 300 KB of unclosed $( groups in a quoted word, then a copy, as a builder", asBuilder("echo '" + '$( a '.repeat(60000) + "opencode.json'; cp /tmp/x opencode.json")],
    ["fence, 300 KB of unclosed ${ groups after a comment, then a copy, as a builder", asBuilder('echo ok # ' + '${ a '.repeat(60000) + 'opencode.json\ncp /tmp/x opencode.json')],
    ['an unterminated quoted heredoc header, then 600 KB', () => check(heredocThen600KB)],
    ['an unterminated quoted heredoc header, then 600 KB, as a builder', asBuilder(heredocThen600KB)],
    ['600 KB of unterminated quoted heredoc headers', () => check(heredocHeaders600KB)],
    ['600 KB of unterminated quoted heredoc headers, as a builder', asBuilder(heredocHeaders600KB)],
    // #4768: the shell reader walks the command once, however deep it nests
    ['#4768, 100,000 open parens then 8,000 empty heredocs, as a builder', asBuilder('( '.repeat(100000) + "\ncat > a <<'EOF'\nEOF".repeat(8000))],
    ['#4768, 200 KB of heredoc markers in comments, as a builder', asBuilder("cat > a # <<'EOF'\n".repeat(12000) + 'EOF')],
    ['#4774, 200 KB of message commands in comments', asBuilder('# cb log 1 "\n'.repeat(15000))],
    ['#4774, 200 KB of message commands in one comment', asBuilder('# ' + 'cb log 1 '.repeat(22000) + '"x"')],
    ['#4774, 200 KB of messages, one command each', asBuilder('cb log 1 "a b";'.repeat(13000))],
    ['#4777, 200 KB of block comment openers with no end', () => uncommented('echo <#x '.repeat(22000) + '# "')],
    ["#4777, 200 KB of $' with escaped ends", () => uncommented("echo $'\\' ".repeat(20000) + '# "')],
    ['#4777, 200 KB of heredoc openers with no end line', () => uncommented('cat <<EOF # "\n'.repeat(14000))],
    ['#4777, 200 KB of comments holding a quote', asBuilder("true # it's\n".repeat(17000))],
    ['#4768, 200 KB of comment lines before a heredoc, as a builder', asBuilder('#\n'.repeat(100000) + "cat > a <<'EOF'\nx\nEOF")],
    ['#4768, 200 KB of # on one line before a heredoc, as a builder', asBuilder('#'.repeat(200000) + "\ncat > a <<'EOF'\nx\nEOF")],
    // #4813: the seg/../ fold started a match after any ( and rescanned the run from each: 27 s, then ALLOW
    ['#4813, 50,000 nested substitutions, then a path', asBuilder('$('.repeat(50000) + ';' + ')'.repeat(50000) + ' ~/.claude/settings.json')],
    ['#4813, the same with nothing between', asBuilder('$('.repeat(50000) + ')'.repeat(50000) + ' ~/.claude/settings.json')],
    ['#4813, a quoted run of substitution openers after a variable', asBuilder('"$X' + '$('.repeat(50000) + '" ~/.claude/settings.json')],
    ['#4813, the fold on 200 KB of places a segment may start', () => foldUp('=(:'.repeat(70000) + '/..')],
    ['#4813, the fold on 200 KB of segments, each followed by a name', () => foldUp('a/..x/'.repeat(34000))],
    // #4802: the cut-substitution walk (cutsGitCall) and the clean-piece pattern. Nesting is spaced here; unspaced
    // nesting was slow in fencePath's .. fold, which the #4813 cases above pin
    ['#4802, 200 KB of closed $(a;) words, then a fence path', asBuilder(kb200('$(a;) ') + 'opencode.json')],
    ['#4802, 200 KB of $(a; left open, then a fence path', asBuilder(kb200('$(a;') + ' opencode.json')],
    ['#4802, 200 KB of nested closed substitutions, then a fence path', asBuilder('$( '.repeat(40000) + ';' + ' )'.repeat(40000) + ' opencode.json')],
    ['#4802, 200 KB of a filled word and an option whose bare value never closes', asBuilder(kb200('$A -C $( ') + 'opencode.json')],
    ['#4802, 200 KB of a filled word and a bare backtick value', asBuilder(kb200('$A -C ` ') + 'opencode.json')],
    ['#4798, a filled word then a 200 KB quoted word of $( starts, before a fence path', asBuilder('caffeinate $GIT "' + kb200('$( ') + '" opencode.json')],
    ['#4798, a filled word then a 200 KB quoted word of ${a:- starts', asBuilder('caffeinate $GIT "' + kb200('${a:- ') + '" opencode.json')],
    ['#4798, a filled word then a 200 KB quoted word of one open $( and plain $x words', asBuilder('caffeinate $GIT "$(' + kb200('$x y ') + '" opencode.json')],
    ['a 200 KB ordinary command', () => check(big)],
    ['a 200 KB ordinary command, as a builder with protected branches',
      () => evaluate({ tool: 'shell', command: big, role: 'builder', protectedBranches: ['development'] })],
    ['mv to /dev/null, 40,000 repeats', () => check('mv '.repeat(40000))],
    ['git reset --hard, 20,000 repeats', () => check('reset '.repeat(20000))],
    ['dd of=/dev/, 20,000 repeats', () => check('dd if= '.repeat(20000))],
    ['pipe to shell, 20,000 repeats', () => check('curl '.repeat(20000))],
    ['download piped to Invoke-Expression, 20,000 repeats', () => check('iwr '.repeat(20000))],
    ['git push --force main, 5,000 repeats', () => check('git push '.repeat(5000))],
    ['rm -rf / with 20,000 long options (was 2^n)', () => check('rm ' + '--a '.repeat(20000))],
    ['rm -rf /, an rm start in each of 20,000 option words', () => check('-rm '.repeat(20000))],
    ['role scan, 20,000 quoted words after echo', () => evaluate({ tool: 'shell', command: 'echo ' + '"a b" '.repeat(20000), role: 'reviewer' })],
    ['role scan, 5,000 git pushes in one segment', () => evaluate({ tool: 'shell', command: 'git push origin feat/x '.repeat(5000), role: 'builder' })],
    ['role scan, gh -R 20,000 repeats', () => evaluate({ tool: 'shell', command: 'gh -R '.repeat(20000), role: 'builder' })],
    // #4669: the seat-variable name takers, env -S and the fresh-environment launchers read a bounded window per word
    ['#4669, 200 KB of read words, as a builder', asBuilder(kb200('read '))],
    ['#4669, 200 KB of mapfile -t words, as a builder', asBuilder(kb200('mapfile -t '))],
    ['#4669, 200 KB of env -S words, as a builder', asBuilder(kb200('env -S x '))],
    ['#4669, 200 KB of sudo words, as a builder', asBuilder(kb200('sudo '))],
    // #4844: each command string is read once more by the env walk
    ['#5116, 200 KB of watch strings that run env, as a builder', asBuilder(kb200("watch 'env A=1 ls'; "))],
    ['#5116, 200 KB of different strings after one watch, as a builder', asBuilder('watch ' + Array.from({ length: 15000 }, (_, i) => `'ls ${i}'`).join(' '))],
    ['#5116, 200 KB of script -c strings, as a builder', asBuilder(kb200("script -qc 'env A=1 ls' x; "))],
    ['#5116, 200 KB of flock -c words in one command, as a builder', asBuilder('flock x ' + kb200("-c 'echo a b' "))],
    ['#5116, 200 KB of backticks around env, as a builder', asBuilder(kb200('echo `env A=1 ls`; '))],
    ['#5116, 200 KB of escaped watch strings, as a builder', asBuilder(kb200('watch env\\ A=1\\ ls; '))],
    ['#5116, 200 KB of different unquoted -c strings after one flock, as a builder', asBuilder('flock x ' + Array.from({ length: 18000 }, (_, i) => `-c ls${i}`).join(' '))],
    ['#5116, 200 KB of watch options before one command, as a builder', asBuilder('watch ' + kb200('-n 1 ') + 'ls')],
    ['#5116, 200 KB of watch words, as a builder', asBuilder(kb200('watch ') + 'ls')],
    ['#4844, 200 KB of bash -c strings that run env, as a builder', asBuilder(kb200("bash -c 'env A=1 ls'; "))],
    ['#4844, one -c string of 200 KB of env -S words, as a builder', asBuilder("bash -c '" + kb200('env -S x ') + "'")],
    ['#4844, 200 KB of find -exec sh -c strings in one command, as a builder', asBuilder('find . ' + kb200("-exec sh -c 'env A=1 ls' x "))],
    // #5114: the bare-word reading reads each token once, and is judged only when it changes something
    ['#5114, 200 KB of split command words, as a builder', asBuilder(kb200('e""cho a; '))],
    ['#5114, 200 KB of assignments each with an open quote, as a builder', asBuilder(kb200('a="\\ '))],
    ['#5114, one 200 KB word of quote pieces, as a builder', asBuilder(kb200('"a\'a'))],
    ['#5114, 200 KB of partly quoted words after xargs, as a builder', asBuilder('xargs ' + kb200('a"b" '))],
    ['#5114, one 200 KB path word with quote pieces, as a builder', asBuilder('/' + kb200('a/""') + '!')],
    ['#5114, one 200 KB run of backslashes in a command word, as a builder', asBuilder('"' + kb200('\\') + 'a')],
    ['#5114, one 200 KB word of $ and unpaired quotes, as a builder', asBuilder(kb200('$"a') + '!')],
    ['#5114, 200 KB of nested command strings with escaped quotes, as a builder', asBuilder(kb200('bash -c "sh -c \'e\\"\\"cho a\'"; '))],
    // PR 308 second review: command strings are lexed and unquoted a level at a time
    ['#5114, 200 KB of shell names in one line, as a builder', asBuilder(kb200('bash '))],
    ['#5114, 200 KB of eval words in one line, as a builder', asBuilder(kb200('eval ') + '"a"')],
    ['#5114, 200 KB of ssh words with spaced strings, as a builder', asBuilder(kb200('ssh h "a b"; '))],
    ['#5114, one 200 KB string of doubled quotes for PowerShell, as a builder', asBuilder('pwsh -c "' + kb200('""a ') + '"')],
    ['#5114, one 200 KB unclosed $\' string, as a builder', asBuilder("bash -c $'" + kb200('\\x'))],
    ['#5114, 200 KB of shells each taking the next as an option value, as a builder', asBuilder(kb200('bash -o ') + '-c "ls"')],
    ['#5114, 200 KB of pwsh, cmd and ssh words, as a builder', asBuilder(kb200('pwsh cmd ssh "a" '))],
    ['#5114, eval of a shell -c string nested 8 deep around 100 KB, as a builder', asBuilder(Array.from({ length: 8 }).reduce<string>((c) => 'eval bash -c ' + JSON.stringify(c), 'ls ' + 'z '.repeat(50000)))],
    // PR 308 final check: the words after a -c string put where it names them
    ['#5114, 200 KB of arguments named 30,000 times by one -c string, as a builder', asBuilder('bash -c \\"e""cho\\"\' ' + '$@ '.repeat(30000) + "' x " + 'a '.repeat(50000))],
    ['#5114, 200 KB of -c strings after one shell, each naming the words after it, as a builder', asBuilder('bash ' + kb200('-c \'e""cho "$@"\' '))],
    ['#5114, 200 KB of different -c segments with an argument each, as a builder', asBuilder(Array.from({ length: 6000 }, (_, i) => `bash -c 'echo "$1"' x ${i}`).join('; '))],
    // #5112: the fence's first look reads folder names with quotes between their letters
    ['#5112, 200 KB of half-spelled split folder names, as a builder', asBuilder(kb200('.a""g""e"" open""co\\\'\'d '))],
    ['#5112, 200 KB of long quote runs after name starts, as a builder', asBuilder(kb200('.a' + '"'.repeat(2000) + ' o' + "'".repeat(2000) + ' agents' + '\\'.repeat(2000) + ' '))],
    ['#5112, one dot and 200 KB of quotes, as a builder', asBuilder('echo .' + '"'.repeat(200000))],
    ['#4669, 200 KB of nohup then tmux, as a builder', asBuilder(kb200('nohup ') + 'tmux ls')],
    ['#4669, 200 KB of ssh -p words, as a builder', asBuilder(kb200('ssh -p '))],
    ['#4669, 200 KB of exec words in node -e, as a builder', asBuilder('node -e "' + kb200('exec ') + '"')],
    ['#4669 I1, 200 KB of local x; echo "$k=$v"; as a builder', asBuilder(kb200('local x; echo "$k=$v"; '))],
    ['#4669 I1, 200 KB of export with unclosed quotes and $x words, as a builder', asBuilder(kb200('export "$a $b= '))],
    ['#4707, 200 KB of quoted assignment values, as a builder', asBuilder(kb200('local args="--set $k=$v"; '))],
    ['#4707, 200 KB of wrapper option values, as a builder', asBuilder(kb200('xargs -a f ') + 'echo hi')],
    ['#4707, 200 KB of host assignments before SSH, as a lead', () => evaluate({ tool: 'shell', command: kb200('VPS=vps2; ') + 'ssh "$VPS" uptime', role: 'lead' })],
    ['#4669, 200 KB of bash x.sh; with a script reader, as a builder', () => evaluate({ tool: 'shell', command: kb200('bash x.sh; '), role: 'builder', readScript: () => 'echo hi\n' })],
    ['role scan, one pipe stage of 50,000 words ending in | env bash', () => evaluate({ tool: 'shell', command: "echo 'a b' | " + 'x '.repeat(50000) + '| env bash', role: 'builder' })],
    // #4742: a double quote with no close was tried again from every later \" (6 to 43 s here, past a hook's timeout)
    ['#4815, 200 KB of filled words, as a builder', asBuilder(kb200('$G '))],
    ['#4815, 200 KB of filled words each with an option value, as a builder', asBuilder(kb200('$a -C '))],
    ['#4815, 200 KB of launcher then filled words, as a builder', asBuilder(kb200('timeout $a x '))],
    ['#4815, 200 KB of filled words before a config subcommand, as a builder', asBuilder(kb200('$a config '))],
    ['#4815, 200 KB of assignments then filled pairs, as a builder', asBuilder('A=1 '.repeat(20000) + kb200('$a $b '))],
    ['#4826, 200 KB of filled words before unknown words and main, as a builder', asBuilder('A=1 '.repeat(20000) + kb200('$a p ') + ' main')],
    ['#4742, 200 KB of escaped quotes, as a builder', asBuilder('echo ' + escaped)],
    ['#4742, escaped quotes after a board message', asBuilder('cb log 1 ' + escaped)],
    ['#4742, escaped quotes after a brace', asBuilder('echo {a} ' + escaped)],
    ['#4742, escaped quotes after a fence path', asBuilder('cat ~/.claude/settings.json ' + escaped)],
    ['#4742, escaped quotes after a variable', asBuilder('echo $x ' + escaped)],
    ['#4742, escaped quotes, one per line', asBuilder('echo ' + '\\"\n'.repeat(66000))],
    ["#4742, escaped quotes with a quoted 'a' after each", asBuilder('echo ' + "\\\"'a'".repeat(40000))],
    ['#4742, escaped quotes, as a seat with a stdin', () => evaluate({ tool: 'shell', command: 'echo ' + escaped, role: 'builder', stdin: true })],
  ];

  const failed: string[] = [];
  for (const [name, run] of cases) {
    const samples: number[] = [];
    let error = false;
    for (let again = 0; again < 3; again++) {
      if (again) evaluate({ tool: 'shell', command: 'ls', role: 'builder' });
      const from = performance.now();
      try {
        run(again);
        samples.push(performance.now() - from);
      } catch {
        error = true;
      }
    }
    const best = Math.min(...samples);
    const reference = best < budget ? 0 : loadReference();
    const limit = loadBudget(budget, reference);
    const pass = !error && best < limit;
    console.log(JSON.stringify({ name, samples_ms: samples.map(Math.round), best_ms: samples.length ? Math.round(best) : null,
      budget_ms: limit, base_ms: budget, reference_ms: Math.round(reference), pass }));
    if (!pass) failed.push(name);
  }
  assert.deepEqual(failed, [], 'timing cases over budget or unable to complete');
});
