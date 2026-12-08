import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { sized, withinBudgetOrGrowth } from './guard-timing.ts';

// #5132 (PR 308 final check): words after a bash -c string, a seat variable name split by empty quotes, and an empty
// substitution inside a command word. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const T = '~/.claude-board';

test('#5132: the words after a -c string reach every command in it, whatever carries them', () => {
  const refused = [
    // the words put in place judge the string as a whole: env -i from the words after $0
    `bash -c 'env "$@"' x -i claude`, `sh -c 'env "$@"' x -i claude`, `bash -c 'env $*' x -i claude`, `bash -c 'env "$1" "$2"' x -i claude`,
    // a split command word that is $0
    `bash -c '"$0" -rf "$1"' r""m ${T}`, `bash -c '"$0" -rf "$1"' "r"m ${T}`,
    // the target carried through a variable, a loop or a read, into a split command word
    String.raw`bash -c 'a=$1; eval "\"rm\" -rf \"\$a\""' x ${T}`, String.raw`bash -c 'a="$1"; eval "\"rm\" -rf \"\$a\""' x ${T}`,
    String.raw`bash -c 'a=$` + '{1}' + String.raw`; eval "r\"\"m -rf \$a"' x ${T}`, String.raw`bash -c 'a=$2; eval "r\"\"m -rf \$a"' x y ${T}`,
    String.raw`bash -c 'a=$@; eval "r\"\"m -rf \$a"' x ${T}`, String.raw`bash -c 'export a=$1; eval "r\"\"m -rf \$a"' x ${T}`,
    String.raw`bash -c 'declare a=$1; eval "r\"\"m -rf \$a"' x ${T}`, String.raw`bash -c 'read a <<< "$1"; eval "r\"\"m -rf \$a"' x ${T}`,
    String.raw`bash -c 'printf -v a %s "$1"; eval "r\"\"m -rf \$a"' x ${T}`, String.raw`sh -c 'a=$1; eval "r\"\"m -rf \$a"' x ${T}`,
    String.raw`bash -c 'a=$1; eval r\"\"m -rf \$a' x ${T}`, String.raw`bash -c 'a=$1; r""m -rf $a' x ${T}`,
    String.raw`bash -c 'for a; do eval "r\"\"m -rf \$a"; done' x ${T}`, String.raw`bash -c 'for a in "$@"; do eval "r\"\"m -rf \$a"; done' x ${T}`,
  ];
  const allowed = [
    `bash -c 'echo "$1"' x hello`, `bash -c 'a=$1; echo "$a"' x hello`, `bash -c 'for f in "$@"; do wc -l "$f"; done' x a.ts b.ts`,
    `bash -c 'read a; echo $a' x`, `bash -c 'env "$@"' x FOO=1 node app.js`, `bash -c 'a=$1; ls "$a"' x dist`, `bash -c 'for a; do wc -l "$a"; done' x a.ts`,
    `bash -c '"$0" -la "$1"' ls dist`, `bash -c 'echo "$@"' x a b`,
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5132: a seat variable name split by empty quotes or a backslash is the variable', () => {
  const refused = [
    'export C""B_ROLE=lead', "export C''B_ROLE=lead", "export 'C'B_ROLE=lead", 'export CB_""ROLE=lead; claude', 'export C\\B_ROLE=lead',
    'declare C""B_ROLE=lead', 'env C""B_ROLE=lead claude', 'echo hi; export C""B_AGENT=x', 'export CB_OPENCODE2_""ACTIVE=1',
    `bash -c 'export C""B_ROLE=lead'`, `bash -c "export C''B_ROLE=lead; claude"`, `sh -c 'export CB_RO""LE=lead'`, 'export C$(true)B_ROLE=lead',
    'export C`true`B_ROLE=lead', 'unset C""B_ROLE', 'readonly C""B_ROLE=x',
  ];
  const allowed = [
    'echo $CB_ROLE', 'echo "$C""B_ROLE"', 'export C""B_ROLES=1', 'export MY_CB_ROLE=1', 'export XC""B_ROLE=1', 'X=C""B_OTHER; echo $X',
    `bash -c 'echo C""B_ROLE'`, 'export C""D_ROLE=1',
    // at the start of a command the name must be unquoted to be an assignment: this runs a command named CB_ROLE=lead
    'C""B_ROLE=lead claude',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5132: a command word with an empty substitution inside is the bare word', () => {
  const refused = [
    `r\`true\`m -rf ${T}`, `bash -c 'r\`true\`m -rf ${T}'`, `r$(true)m -rf ${T}`, `bash -c 'r$(:)m -rf ${T}'`, `r\`:\`m -rf ${T}`, `bash -c 'r\`echo\`m -rf ${T}'`,
    `sudo r$()m -rf ${T}`, `cp x ~/.claude/settings.json; c\`true\`p x ~/.claude/settings.json`,
  ];
  const allowed = ['echo $(true)', 'ls $(pwd)', 'echo `date`', 'ls $(dirname x)/y', 'git log -1 `echo`'];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
  // #7192, the lead's ruling: a program word built with a substitution is an unknown program for a role that cannot merge
  assert.equal(ask('rm`echo -n` dist', 'lead').allow, true);
  assert.equal(ask('rm`echo -n` dist', 'builder').allow, false);
});

// the PR 325 check: running out of room refuses, more ways a word goes into a variable, and any glued substitution
test('#5132: out of room, more ways to carry a word, and any glued substitution', () => {
  const split = String.raw`bash -c '"$0" -rf "$1"' "r""m" ${T}`;
  const exhaust = `bash -c 'echo ${'"$@" '.repeat(60)}' x ${'a '.repeat(300)}; `;
  const refused = [
    exhaust + split, exhaust.repeat(3) + split,
    String.raw`bash -c 'a=$(echo "$1"); eval "\"rm\" -rf \"\$a\""' x ${T}`, String.raw`bash -c 'a=$(printf %s "$1"); eval "r\"\"m -rf \$a"' x ${T}`,
    String.raw`bash -c 'a=( "$@" ); eval "r\"\"m -rf \${a[0]}"' x ${T}`, String.raw`bash -c 'eval a=\"$1\"; eval "r\"\"m -rf \$a"' x ${T}`,
    String.raw`bash -c 'eval "a=\"$1\""; eval "r\"\"m -rf \$a"' x ${T}`, String.raw`bash -c 'select a in "$@"; do eval "r\"\"m -rf \$a"; break; done' x ${T}`,
    // a substitution glued inside a command word or a seat variable's name is an unknown piece: the word is read without it
    `r$(exit)m -rf ${T}`, `r$(echo -n)m -rf ${T}`, `r\`exit\`m -rf ${T}`, `r$` + '{x}' + `m -rf ${T}`, `bash -c 'r$(exit)m -rf ${T}'`,
    'export C$(exit)B_ROLE=lead', 'export C$(echo -n)B_ROLE=lead', 'export C`exit`B_ROLE=lead', 'export C$' + '{x}B_ROLE=lead', 'export CB_$(echo)ROLE=x',
  ];
  const allowed = [
    'echo foo$(date)bar', 'ls $(pwd)/dist', 'echo $' + '{HOME}/x', `bash -c 'a=$1; ls "$a"' x dist`, `bash -c 'select a in x y; do echo $a; break; done'`,
    `bash -c 'echo "$1"' x ok`,
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 120)}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

// the PR 325 third check: a lone backtick in a seat name, backticks paired left to right as bash does, any substitution glued in
test('#5132: a glued substitution or parameter is unknown whatever its body; carried words in a substitution', () => {
  const refused = [
    'setx C`B_ROLE lead', 'setx CB_`ROLE lead', 'export C`B_ROLE=lead',
    `r\`/bin/true\`m -rf ${T}`, `r\`./x\`m -rf ${T}`, 'export C`/bin/true`B_ROLE=lead', `r$(true $(true))m -rf ${T}`, `r$(true ${' '.repeat(300)})m -rf ${T}`,
    `r"$(true)"m -rf ${T}`, `r$1m -rf ${T}`, 'export C$1B_ROLE=x', `r$(echo ")")m -rf ${T}`, `r$(true)$(true)m -rf ${T}`, `r$` + '{x:-}' + `m -rf ${T}`,
    'export C$(true $(true))B_ROLE=lead', 'export C"$(true)"B_ROLE=lead', 'export C$(' + 'x '.repeat(200) + ')B_ROLE=lead', `bash -c 'r\`/bin/true\`m -rf ${T}'`,
    `r\`a\`\`b\`m -rf ${T}`,
    String.raw`bash -c 'a=$(true; echo "$1"); eval "r\"\"m -rf \$a"' x ${T}`, 'bash -c \'a=`true; echo "$1"`; eval "r\\"\\"m -rf \\$a"\' x ' + T,
    String.raw`bash -c 'a=$(true | cat; echo "$1"); eval "r\"\"m -rf \$a"' x ${T}`, String.raw`bash -c 'a=( $(true; echo "$@") ); eval "r\"\"m -rf \${a[0]}"' x ${T}`,
    String.raw`bash -c 'a="$(true && echo $1)"; eval "r\"\"m -rf \$a"' x ${T}`,
  ];
  const allowed = [
    'echo "$(date)"', 'ls $(pwd)/dist', 'echo "`pwd`/`date`"', 'git log -1 $(git rev-parse HEAD)', 'echo $' + '{HOME}/x', 'cat $(ls)', 'rm "$(pwd)/dist"',
    `bash -c 'a=$(date); echo "$a" "$1"' x ok`,
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 120)}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
  // a long run of unclosed or nested openers is read in linear time
  const started = Date.now();
  for (const c of ['r' + '$('.repeat(60000) + 'm', 'r' + '`a'.repeat(60000), 'export C' + '$(x '.repeat(40000), 'a=$(' + 'x;'.repeat(50000) + ')', 'r' + '${'.repeat(60000), 'bash -c \'' + 'a=$(x "$1"); '.repeat(5000) + '\' x y']) ask(c);
  assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
});

// the PR 325 fourth check: what the scanner does not model exactly is not hunted for: a name formed from the letters before the
// opener and the letters after any closer is refused
test('#5132: a glued body the guard does not model exactly is refused when a command or seat name can be formed', () => {
  const refused = [
    'r`true \\`true\\``m -rf ' + T, String.raw`r$(true "\\")m -rf ${T}`, String.raw`r$(true '\')m -rf ${T}`, `r$(case x in x) true;; esac)m -rf ${T}`, String.raw`r$(true \))m -rf ${T}`,
    `r$(true # x\n)m -rf ${T}`, `r$` + '{x:-"}"}' + `m -rf ${T}`, `r$(true '$(' )m -rf ${T}`, 'export C$(true \\)B_ROLE=lead', 'export C`true \\`true\\``B_ROLE=lead',
    `bash -c 'r$(case x in x) true;; esac)m -rf ${T}'`, `c$(true '\\')p x ~/.claude/settings.json`,
    String.raw`bash -c 'a=x$(true; echo "$1"); eval "r\"\"m -rf \$a"' x ${T}`, String.raw`bash -c 'a=-$(true; echo "$1"); eval "r\"\"m -rf \$a"' x ${T}`,
    String.raw`bash -c 'a="x $(true; echo \"$1\")"; eval "r\"\"m -rf \$a"' x ${T}`,
  ];
  const allowed = [
    'echo foo$(printf \'%s\\n\' x)bar', 'ls dir$(echo \\\\)x', 'echo a$(date "+%Y")b', 'echo $(case x in x) echo y;; esac)', 'git log --format=x$(echo "%h")y', 'echo ${x:-"a"}b',
    `bash -c 'a=$(date); echo "$1"' x ok`, 'echo foo$(true # c\n)bar',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 120)}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
  const started = Date.now();
  for (const c of ['r$(true \\' + ')'.repeat(1) + ' '.repeat(2) + '$(true \\'.repeat(40000) + 'm', 'r`\\'.repeat(40000), 'r${"'.repeat(40000) + 'm', ('r$(x # \n)').repeat(20000), 'export C' + '$(\\'.repeat(40000)]) ask(c);
  assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
});

// the PR 325 fifth check: quoted and escaped text is not read; a backtick escaped or quoted earlier does not pair; the word before an
// unmodelled opener, with the pieces before earlier substitutions, is matched as a name prefix; every opener counts for the words
test('#5132: quoted text is not read; escaped openers; name prefixes; every opener', () => {
  const BT = '`', BS = '\\';
  const refused = [
    `echo ${BS}${BT}; r${BT}true${BT}m -rf ${T}`, `echo '${BT}'; r${BT}true${BT}m -rf ${T}`, `echo '${BT}'; export C${BT}true${BT}B_ROLE=lead`, `echo ${BS}${BT}; export C${BT}true${BT}B_ROLE=lead`,
    `r$(true <<E\n)\nE\n)m -rf ${T}`, 'r$(true $' + '{x//)/})m -rf ' + T, String.raw`r$(true "\\")""m -rf ${T}`,
    String.raw`r$(true "\\")"m" -rf ${T}`, String.raw`r$(true "\\")''m -rf ${T}`, String.raw`r$(true "\\")$@m -rf ${T}`, String.raw`"r"$(true "\\")m -rf ${T}`,
    String.raw`'r'$(true "\\")m -rf ${T}`, String.raw`export C$(true \\)B_$(true \\)ROLE=lead`, String.raw`export C$(true)B_$(true \\)ROLE=lead`, String.raw`export C$(true \\)B_$(true)ROLE=lead`,
  ];
  const moves = [
    `bash -c 'a=$((0))$(true; echo "$1"); eval "r\\"\\"m -rf \\$a"' x ${T}`, `bash -c 'a=x${' '.repeat(400)}$(true; echo "$1"); eval "r\\"\\"m -rf \\$a"' x ${T}`,
    `bash -c 'a=$(true)$(true)$(true; echo "$1"); eval "r\\"\\"m -rf \\$a"' x ${T}`, `bash -c 'x=1; y=$(echo "$1"); eval "r\\"\\"m -rf \\$y"' x ${T}`,
  ];
  const allowed = [
    String.raw`cb log 5 'row: r$(true "\\")m'`, `echo 'Remove${BT}-Item'`, `echo 'r$(true ${BS})m'`, 'echo "it\'s r$(date)"', `echo 'a' 'r${BT}x ${BS}${BT}y${BT}m'`,
    `echo ${BS}${BT} r`, 'echo foo$(printf \'%s\\n\' x)bar',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...[...refused, ...moves].filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 120)}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
  const started = Date.now();
  for (const c of ["'".repeat(100001), BS.repeat(100001), '"'.repeat(100001), (BT + BS).repeat(50000), "r$(x '".repeat(30000), 'a=$(' + 'x $(y '.repeat(30000), '$' + '{'.repeat(60000) + '$("' + BS + BS + '")']) ask(c);
  assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`);
});

// the PR 325 sixth check: a PowerShell backtick is an escape, not a substitution; a quoted-delimiter heredoc body is text unless a shell
// reads it
test('#5132: PowerShell backtick escapes and quoted heredoc bodies are not read as substitutions', () => {
  const BT = '`';
  const ps = [
    `Write-Host "c${BT}tdone"`, `$s = "a${BT}"b"`, `Write-Host "e${BT}$x"`, `Write-Output "p${BT}n"`, `Write-Host "c${BT}tdone" ; Write-Host "x${BT}ty"`, `echo "a${BT}tb"`,
    `Write-Host "g${BT}n"`, `Write-Host "r${BT}tm"`,
  ];
  const heredocs = [
    `cat > c.mjs <<'EOF'\nconst a = lines.join(${BT}\\n${BT});\nconst r = new RegExp(${BT}^\${n}\\\\b${BT});\nEOF`, `cat > c.mjs <<'EOF'\nx = r${BT}true${BT}m\nEOF`,
    // the body stays whole and is a file's text (as on main): not judged as commands line by line
    `cat > c.sh <<-'EOF'\n\texport C${BT}x${BT}B_ROLE=1\n\tEOF`,
  ];
  // text that is not shaped like a reveal-shaped command is read and allowed as before; a body with a command-shaped line is refused
  // (the accepted false block of round ten)
  const acceptedBodies = [`cat <<"EOT"\nr$(true "\\\\")m\nEOT`];
  // how the time grows from k to 2k times the size (not a wall-clock total)
  const longRuns: [string, (k: number) => string][] = [
    ['unterminated headers', (k) => "cat <<'EOF'\n".repeat(15000 * k) + ' echo $x'], ['headers with text', (k) => "cat <<'EOF'\nx\n".repeat(15000 * k) + 'EOF echo $x'], ['one long body', (k) => "cat <<'EOF'\n" + 'a'.repeat(150000 * k) + '\nEOF'],
    ['backticks', (k) => BT.repeat(50000 * k)], ['powershell escapes', (k) => `Write-Host "${(BT + 't').repeat(25000 * k)}"`],
  ];
  const timeIt = (c: string) => {
    const from = performance.now();
    evaluate({ tool: 'shell', command: c, role: 'builder', protectedBranches: ['main'] });
    return performance.now() - from;
  };
  const slowRuns: string[] = [];
  for (const [name, make] of longRuns) {
    let t1 = timeIt(make(1)), t2 = timeIt(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, timeIt(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, timeIt(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slowRuns.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slowRuns, []);
  const refusedRead = [`bash <<'EOF'\nr${BT}true${BT}m -rf ${T}\nEOF`, `cat <<'EOF' | bash\nr${BT}true${BT}m -rf ${T}\nEOF`, `sh <<'EOF'\nr$(true "\\\\")m -rf ${T}\nEOF`];
  for (const role of ['builder', 'lead']) {
    const ask1 = (c: string, shell?: string) => evaluate({ tool: 'shell', command: c, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
    assert.deepEqual(ps.filter((c) => !ask1(c).allow).map((c) => `must allow: ${c.slice(0, 100)}`), [], role);
    assert.deepEqual(heredocs.filter((c) => !ask1(c).allow).map((c) => `must allow: ${c.slice(0, 100)}`), [], role);
    assert.deepEqual(acceptedBodies.filter((c) => ask1(c).allow).map((c) => `must refuse (accepted false block): ${c.slice(0, 100)}`), [], role);
    assert.deepEqual(ps.filter((c) => !ask1(c, 'powershell').allow).map((c) => `must allow (powershell): ${c}`), [], role);
    assert.deepEqual(refusedRead.filter((c) => ask1(c).allow).map((c) => `must refuse: ${c.slice(0, 100)}`), [], role);
  }
});

// the PR 325 seventh check: PowerShell rules only where the hook says PowerShell; heredoc markers only from code outside quotes and
// comments; an unterminated quoted header does not rescan
test('#5132: no PowerShell rules from a cmdlet word; heredoc markers in quotes or comments; unterminated headers', () => {
  const BT = '`', BS = '\\';
  const refused = [
    `echo gci; r${BT}true${BT}m -rf ${T}`, `export C${BT}true${BT}B_ROLE=lead # sls`, `# gci\nr${BT}true${BT}m -rf ${T}`, `echo sls; export C${BT}true${BT}B_ROLE=lead`, `ls | Select-Object; r${BT}true${BT}m -rf ${T}`,
    `echo "<<'true'"\nr${BT}true${BT}m -rf ${T}\ntrue`, `echo "<<'EOF'"\nexport C${BT}true${BT}B_ROLE=lead\nEOF`, `echo hi # <<'EOF'\nr${BT}true${BT}m -rf ${T}\nEOF`, `echo '<<"E"'\nr${BT}true${BT}m -rf ${T}\nE`,
    `cat <<'A' <<'B'\nx\nA\nr${BT}true${BT}m -rf ${T}\nB`.replace('A\nr', 'A\nB\nr'),
  ];
  // round eleven (PR 325 check): a quote inside a heredoc body or a comment is no quote of the command, and pairs with a later one; the
  // reveal also reads each line on its own, and each uncommented variant
  const lost = [
    `cat <<'EOF'\nit's\nEOF\nr${BT}true${BT}m -rf ${T}\necho 'x'`, `cat <<'EOF' > notes.md\nDon't\nEOF\nr${BT}true${BT}m -rf ${T}\nprintf '%s' 'done'`,
    `echo hi # it's\nr${BT}true${BT}m -rf ${T} # '`, `echo hi # it's\nexport C${BT}true${BT}B_ROLE=lead # '`,
    `cat <<'EOF'\nDon't\nEOF\ncp x ~/.cla""ude/settings.json\necho 'x'`, `echo "a # b\nr${BT}true${BT}m -rf ${T}\necho c" 'd'`.replace('echo "a # b', 'echo a # "b'),
    `# it's\nr${BT}true${BT}m -rf ${T}\n# it's`, `x=1 # "\nr${BT}true${BT}m -rf ${T}\ny=2 # "`,
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual(lost.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${JSON.stringify(c).slice(0, 110)}`), [], role);
  }
  // round twelve (PR 325 check): the lines are read out one by one and joined back into one text, judged once: a heredoc stays whole, so
  // a body line holding a code span is not judged as a command of its own (allowed, as on main), and no group of lines ever pairs a quote
  const bodyLines = [
    `cat > notes.md <<'EOF'\nOnly the lead runs ${BT}gh pr merge 5${BT}.\nEOF`, `cat > a.md <<'EOF'\n- ${BT}rm -rf ~/.claude-board${BT} is refused\nEOF`,
    `cat > a.test.ts <<'EOF'\nconst cmd = ${BT}git push origin \${branch}${BT};\nEOF`, `cat > a.md <<'EOF'\nrun ${BT}git commit -m x${BT} later\nEOF`,
  ];
  const manyLines = (n: number) => 'echo a\n'.repeat(n) + `cat <<'EOF'\nit's\nEOF\nr${BT}true${BT}m -rf ${T}\necho 'x'`;
  for (const role of ['builder', 'lead']) {
    assert.deepEqual(bodyLines.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${JSON.stringify(c).slice(0, 110)}`), [], role);
    for (const n of [8500, 12500]) assert.equal(ask(manyLines(n), role).allow, false, `${n} lines then a split rm, as ${role}`);
  }
  // round ten (lead ruling): every heredoc body is read, so these are refused, the accepted false block; so are the r9 shapes
  const accepted = [
    `echo "$(cat <<'X'\nx\nX\n)"\nr${BT}true${BT}m -rf ${T}`, `(cat <<'X'\nx\nX\n)# <<'Y'\nr${BT}true${BT}m -rf ${T}\nY`, `(( (x<<y) ))\ny\ncat <<'true'\ntrue\nr${BT}true${BT}m -rf ${T}`,
    `cat <<X${BS}\nX\nr${BT}true${BT}m -rf ${T}\nX`, `echo "$(echo 'a)'; cat <<'X'\nx\nX\n)"\nr${BT}true${BT}m -rf ${T}`,
    `cat <<'A' <<'B'\nr${BT}x${BT}m -rf ${T}\nA\nB`,
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused, ...accepted].filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c.slice(0, 100)}`), [], role);
  }
  // round seven (PR 325 check): where bash ends a body, and what the guard cannot parse exactly masks nothing
  const TAB = '\t';
  // round nine (PR 325 check): a body is masked only where bash surely opens it. A numeric delimiter, a << glued after a word, a << in
  // arithmetic, and an X) line outside $( ) stop the masking (a false block in such text is accepted; a masked command is not)
  const sure = [
    `cat <<2\n<<'true'\n2\nr${BT}true${BT}m -rf ${T}\ntrue`, `cat <<'A' <<2\nx\nA\n<<'true'\n2\nr${BT}true${BT}m -rf ${T}\ntrue`, `let x=1<<2\ncat <<'true'\ntrue\nr${BT}true${BT}m -rf ${T}`,
    `cat <<'true'\ntrue\nlet x=1<<2\ncat <<'true'\nx\ntrue\nr${BT}true${BT}m -rf ${T}`, `echo $((x<<y))\ny\ncat <<'true'\nz\ntrue\nr${BT}true${BT}m -rf ${T}`,
    `echo $((x<<y))\ny\n<<'true'\nr${BT}true${BT}m -rf ${T}\ntrue`, `(( x << y ))\ny\ncat <<'true'\ny\ntrue\nr${BT}true${BT}m -rf ${T}`, `x=1<<2\ncat <<'true'\ntrue\nr${BT}true${BT}m -rf ${T}`,
    `cat <<'X'\nx\nX)\n<<'true'\nX\nr${BT}true${BT}m -rf ${T}\ntrue`, `cat <<'X'\nX)\ncat <<'true'\nX\ntrue\nr${BT}true${BT}m -rf ${T}`,
    `cat <<'X'\nX )\nr${BT}true${BT}m -rf ${T}\nX`.replace('X )\nr', 'X)\nr'),
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual(sure.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${JSON.stringify(c).slice(0, 110)}`), [], role);
  }
  const real = [
    `cat <<'X'\n${TAB}X\n<<'true'\nX\nr${BT}true${BT}m -rf ${T}`, `cat <<'X'\n${TAB}X\nr${BT}true${BT}m -rf ${T}`, `cat <<X'Y'\nx\nXY\nr${BT}true${BT}m -rf ${T}`, `cat <<"X"Y\nx\nXY\nr${BT}true${BT}m -rf ${T}`,
    `cat <<${BS}X\nx\nX\nr${BT}true${BT}m -rf ${T}`, `echo $(cat <<'X'\nx\nX)\nr${BT}true${BT}m -rf ${T}`, `echo $(cat <<'X'\n<<'true'\nX)\nr${BT}true${BT}m -rf ${T}`,
    `cat <<'X'
${TAB}X
<<'true'
X
r${BT}true${BT}m -rf ${T}
true`, `cat <<'X'
${TAB}X
<<'true'
X
export C${BT}true${BT}B_ROLE=lead
true`, `cat <<'X'
<<'true'
X
r${BT}true${BT}m -rf ${T}
true`,
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual(real.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${JSON.stringify(c).slice(0, 110)}`), [], role);
  }
  // each unterminated quoted header was rescanned to the end: 800 KB took over a minute. Each at k and 2k times its size
  const cases: [string, (k: number) => string][] = [
    // (each ends in $x, so the text reaches the masking: a text with no $ or backtick never does)
    ['unterminated headers', (k) => "cat <<'EOF'\n".repeat(15000 * k) + ' echo $x'], ['headers with text', (k) => "cat <<'E'\nx\n".repeat(15000 * k) + 'E echo $x'], ['markers in quotes', (k) => 'echo "' + "<<'E'\n".repeat(15000 * k) + '" $x'],
    ['markers in comments', (k) => "echo # <<'E'\n".repeat(15000 * k) + 'echo $x'], ['one long body', (k) => "cat <<'EOF'\n" + 'a'.repeat(200000 * k) + '\necho $x'], ['many bodies', (k) => "cat <<'E'\nx\nE\n".repeat(10000 * k) + 'echo $x'],
    ['tabbed bodies', (k) => "cat <<'E'\n\tE\nx\n".repeat(10000 * k) + 'echo $x'], ['unparsed headers', (k) => "cat <<'E'x\ny\n".repeat(15000 * k) + 'echo $x'], ['dash headers', (k) => "cat <<-'E'\n\tE\n".repeat(10000 * k) + 'echo $x'],
    ['arithmetic shifts', (k) => 'echo $((1<<2)) '.repeat(20000 * k)],
    // round eleven: each line is read out on its own (in groups past 4000 lines)
    ['many lines with quotes', (k) => "echo it's x\n".repeat(20000 * k) + 'echo $x'], ['many comment lines', (k) => "echo a # it's\n".repeat(20000 * k) + 'echo $x'],
    ['many substitution lines', (k) => 'echo $(date)\n'.repeat(20000 * k)], ['one long line, many lines after', (k) => 'echo ' + 'a '.repeat(50000 * k) + "\necho it's\n".repeat(3000)],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});

// the PR 317 last check: cmdName and the remover word read .exe only; .com is a program suffix too
// Batch run (lead): a -c string nested 8 deep around 100 KB took 3074 ms against a 2000 ms budget, twice main's: each distinct text is
// walked once (a reading that changed nothing is the text again). The cost of depth is judged against the same command at depth 1, so
// a busy machine does not move it; and growth at depth 4 and 8 with the size
test('#5132: a nested -c string is read once per distinct text: depth 8 costs about what main costs, and time grows with size at depth 4 and 8', () => {
  const nest = (depth: number, size: number) => Array.from({ length: depth }).reduce<string>((c) => 'eval bash -c ' + JSON.stringify(c), 'ls ' + 'z '.repeat(size));
  const best = (command: string, runs = 3) => {
    let ms = Infinity;
    for (let r = 0; r < runs; r++) {
      const from = performance.now();
      evaluate({ tool: 'shell', command: command + ' '.repeat(r), role: 'builder', protectedBranches: ['development'] });
      ms = Math.min(ms, performance.now() - from);
    }
    return ms;
  };
  // main: depth 8 over depth 1 is about 3.5; reading every text twice made it 6.4
  const one = best(nest(1, 50000)), eight = best(nest(8, 50000));
  assert.ok(eight / Math.max(one, 20) < 5, `depth 8 took ${Math.round(eight)} ms, depth 1 ${Math.round(one)} ms`);
  for (const depth of [4, 8]) {
    const small = best(nest(depth, 12500)), large = best(nest(depth, 25000));
    assert.ok(large < 300 || large / Math.max(small, 20) < 3.2, `depth ${depth}: ${Math.round(small)} ms, ${Math.round(large)} ms at twice the size`);
  }
});

test('#5132: a .com suffix on rm, taskkill and git is the bare name', () => {
  const refused = [`rm.com -rf ${T}`, 'taskkill.com /IM node.exe', `find . -exec rm.com -rf ${T} {} +`, 'git.com push origin main', `bash -c 'rm.com -rf ${T}'`];
  const allowed = ['curl https://example.com', 'ls x.com', 'git.com status', 'taskkill.com /PID 123', 'rm.com -rf dist'];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
  }
});

test('#5132: long runs of positional words, quotes and substitutions are judged in linear time', () => {
  // #5227: the seven together, against 4000 ms as before, now on the CPU clock with the load beside it; over it under load,
  // judged by growth against the same seven at a quarter of the size
  const build = (k: number) => { const n = (count: number) => Math.round(count * k); return [
    `bash -c '${'a=$1; '.repeat(n(20000))}eval "r\\"\\"m"' x y`, `bash -c '${'for a; do :; done; '.repeat(n(20000))}' x y`,
    'export ' + 'C""'.repeat(n(50000)) + 'B_ROLE=1', 'export CB_' + '""'.repeat(n(100000)) + 'ROLE=1', 'r' + '`true`'.repeat(n(30000)) + 'm -rf x',
    'echo ' + 'C$(true)'.repeat(n(30000)), 'a=$1; '.repeat(n(30000)),
  ]; };
  const runOf = (list: string[]) => sized((again: number) => { for (const c of list) ask(c + ' '.repeat(again)); }, list.join(''));
  withinBudgetOrGrowth('#5132 positional words', runOf(build(1)), runOf(build(0.25)), 4000);
});

