import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7489: bash reads a variable named in an arithmetic context as an expression, and the subscript of a[...] is expanded there, so a command
// substitution in the variable's text runs: L='a[$(cmd)]'; echo $((L)). The guard read the quoted text as data. The rule (R2's review, the
// lead's ruling): a name read in $(( )), $[ ], (( )), let, declare -i, [[ -eq ]], a subscript, ${x:L} or ${!name} that the command gives
// anything but a plain number is refused, whatever the text is: n=$(cat f) too, since the guard cannot tell what a command prints (#7515: but wc -l < f, grep -c, grep -n | cut -d: -f1 print one number, by their shape).
// A name the command never gives text is runtime data and allowed.
const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const MERGE = 'gh pr merge 5';
const S = `L='a[$(${MERGE})]'`; // a quoted string: data to the shell until arithmetic reads it

const refused = [
  `${S}; echo $((L))`, `${S}; echo $((L+1))`, `${S}; echo $(( 1 + L ))`, `${S}; N=5; echo $((N+L))`, `${S}; echo "$((L))"`, `${S}; printf '%d' $((L))`,
  `${S}; echo $[L]`, `${S}; (( L ))`, `${S}; (( L > 1 )) && echo big`, `${S}; for ((i=0;i<L;i++)); do :; done`, `${S}; let L+1`, `${S}; let "x = L"`,
  `${S}; declare -i x=L`, `${S}; typeset -i x=L`, `${S}; [[ L -eq 1 ]]`, `${S}; if [[ L -gt 0 ]]; then echo y; fi`, `${S}; echo \${a[L]}`, `${S}; arr[L]=1`,
  `${S}; echo \${!L}`, `${S}; sed -n "$((L))p" f`,
  `L='a[\`${MERGE}\`]'; echo $((L))`, // a backtick pair
  `L="a[\\$(${MERGE})]"; echo $((L))`, // an escaped $ in double quotes
  `${S}; N=L; echo $((N))`, `${S}; N='1+L'; echo $((N))`, // through another variable
  `L='a[$(git push origin main)]'; echo $((L))`,
  // the other ways a name is given the text (R2's seven forms), and the other ways it is read
  `L=$'a[\\x24(${MERGE})]'; echo $((L))`, String.raw`L=a\[\$\(gh\ pr\ merge\ 5\)\]; echo $((L))`, `L=$(printf 'a[$(${MERGE})]'); echo $((L))`, `L=$(echo 'a[$(${MERGE})]'); echo $((L))`,
  `read -r L <<<'a[$(${MERGE})]'; echo $((L))`, `printf -v L 'a[$(${MERGE})]'; echo $((L))`, `L='a['; L+='$(${MERGE})]'; echo $((L))`,
  `${S}; x=abc; echo \${x:L}`, `${S}; x=abc; echo \${x:1:L}`, `${S}; echo $(($L))`, `${S}; echo $((\${L}))`, `${S}; x=$((L)); echo $x`, `${S}; for ((i=L;i<3;i++)); do :; done`,
  `${S}; let x=L`, `${S}; declare -i x; x=L`, `${S}; typeset -i x y; y=2; x=L`, `${S}; [[ 1 -lt L ]]`, `${S}; if ((L)); then echo y; fi`,
  // the lead's ruling: any text that is not a plain number, a command's output too (the guard cannot tell what a command prints)
  `n=$(wc -l f); echo $((n+1))`, `n=$(cat f); echo $((n))`, `n=\`wc -l f\`; (( n > 3 ))`, `read -r n; echo $((n))`, `read n <f; let n+1`, `mapfile -t n < f; echo $((n))`,
  `for i in $(seq 1 3); do echo $((i*2)); done`, `for i in 1 'a[$(date)]'; do echo $((i)); done`, `L='a[$(date)]'; echo $((L))`, `L='a[1]'; echo $((L))`,
  // R2's rows on 2033759d: a printed word is still a command's output; a child shell reads the name from the environment
  `L=$(printf '%s' 'a[$(${MERGE})]'); echo $((L))`, `printf -v L '%s' 'a[$(${MERGE})]'; echo $((L))`, `printf -v n '%s' "$(cat f)"; echo $((n))`,
  `${S}; export L; bash -c 'echo $((L))'`, `${S} bash -c 'echo $((L))'`, `L=$(cat f); sh -c 'echo $((L+1))'`, `n=$(cat f); eval 'echo $((n))'`, `${S}; export L; bash -lc 'let L+1'`,
  // names that name names settle at any depth, not three (R2: bash 5.2 runs the 4-deep chain)
  `a=b; b=c; c=d; d='a[$(gh pr merge 5)]'; echo $((a))`, `a=b; b=c; c=d; d=e; e='a[$(gh pr merge 5)]'; echo $((a))`, `d='a[$(gh pr merge 5)]'; c=d; b=c; a=b; echo $((a))`,
  `a=b; b=c; c=d; d=e; e=f; f=g; g=$(cat f); echo $((a+1))`, `x=$(cat f); a=$x; b=a; c=b; d=c; e=d; echo $((e))`, `a=b; b=c; c=d; d=e; e=f; f=g; g=h; h=i; i=j; j=$(cat f); declare -i k=a`,
  // no assignment is skipped for being the 65th, and no word of a for list for being late (the scan reads every one)
  `${Array.from({ length: 70 }, (_, i) => `v${i}=1`).join('; ')}; w='a[$(gh pr merge 5)]'; echo $((w))`, `${Array.from({ length: 70 }, (_, i) => `v${i}=1`).join('; ')}; w=$(cat f); echo $((w+1))`, `for i in ${Array.from({ length: 20 }, (_, i) => i).join(' ')} 'a[$(gh pr merge 5)]'; do echo $((i)); done`,
  // a read of another name is as safe as that name: unsafe when it holds text, as before for a never-assigned one
  `x=$(cat f); declare -i n=$x`, `x=$(cat f); n=$x; echo $((n))`, `x=$(cat f); n="$x"; echo $((n))`, `x='a[$(gh pr merge 5)]'; n=$x; echo $((n))`, `x='a[$(gh pr merge 5)]'; declare -i n=\${x}`,
  `declare -i x; x=$(cat f)`, `declare -i n=$(wc -l f)`, `n=$(cat f); [[ $n -gt 3 ]]`, `n=$(cat f); echo \${a[n]}`,
];
// a number, or text no arithmetic reads
const allowed = [
  `L=5; echo $((L))`, `L='1+2'; echo $((L))`, `L=5; N=L; echo $((N+1))`, `n=$#; echo $((n+1))`, `i=0; i=$((i+1)); echo $i`, `n=\${#arr[@]}; echo $((n-1))`, `n=$RANDOM; echo $((n%6))`,
  `for i in 1 2 3; do echo $((i*2)); done`, `declare -i n=3; echo $((n+1))`, `declare -i x; x=2+3; echo $x`, `L=5; (( L > 1 )) && echo big`, `x=1; [[ $x -eq 1 ]]`,
  `${Array.from({ length: 70 }, (_, i) => `v${i}=1`).join('; ')}; echo $((v1+v69))`, `for i in ${Array.from({ length: 20 }, (_, i) => i).join(' ')}; do echo $((i)); done`,
  `a=b; b=c; c=d; d=5; echo $((a))`, `a=b; b=c; c=d; d=e; e=7; echo $((a+1))`, `a=b; b=c; c=d; d=x; echo $((a))`,
  `declare -i n=$x`, `n=$x; echo $((n))`, `n="$x"; echo $((n+1))`, `n=\${x}; echo $((n))`, `declare -i n="$x"; n+=1`,
  `printf -v n '%d' 5; echo $((n+1))`, `L=5; export L; bash -c 'echo $((L))'`, `bash -c 'echo $((N))'`, `bash -c 'echo $((1+2))'`, `echo 'plain $((x))'`, `echo $((N))`, `echo $((N+1))`, `echo $((RANDOM%3))`, `x=abc; echo \${x:2}`, `x=abc; echo \${x:-L}`, `L=5; x=abc; echo \${x:L}`,
  // text that nothing reads as arithmetic
  `${S}; echo L`, `${S}; echo "$L"`, `${S}; echo '$((L))'`, `${S}; test "$L" -eq 1`, `${S}; [ "$L" -eq 1 ]`, `${S}; echo \${LL}`, `${S}; echo $((M))`, `${S}; echo $((LL))`,
  `echo 'a[$(${MERGE})]'`, `n=$(cat f); echo "$n"`, `n=$(cat f); [[ $n == foo ]]`, `n=$(wc -l < f); echo $n`, `read -r line; echo "$line"`, `${S}; declare -i x; echo $x`,
];

test('#7489: a name that arithmetic reads and the command gives text that is no plain number is refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7489: plain numbers, names nothing reads as arithmetic and unset names stay allowed', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason}`); }
  assert.deepEqual(shut, []);
});

test('#7489: the verdict names the variable and what to do', () => {
  const r = ask(`n=$(wc -l f); echo $((n+1))`, 'builder');
  assert.equal(r.allow, false);
  assert.match(String(r.reason), /\bn\b.*not a plain number/);
});

// R4's finding on 77bcd886: the program of bash -c / eval keeps both its quotes, so the text after the closing one is read as outer code again.
// Before, the closing quote opened a string that masked the code up to the next quote (a bypass), and the data after it was read as code.
test('#7489: after a program handed to a shell, the outer statements are read as code and quoted data stays data', () => {
  const open = [
    `L=$(cat f); bash -c 'echo a'; echo $((L)); echo 'x'`, `L=$(cat f); eval 'true'; echo $((L)); echo 'x'`, `L=$(cat f); sh -c 'true' ; echo $((L+1)) ; echo 'a' 'b'`,
    `L=$(cat f); bash -lc 'echo a' && (( L > 1 )) && echo 'y'`, `L=$(cat f); bash -c 'echo a'; let L+1; echo 'z'`, `L=$(cat f); bash -c 'echo a' 'b'; echo $((L))`,
    `L=$(cat f); bash -c 'echo $((L))'; echo 'x'`, `L=$(cat f); bash -c 'echo a'; echo 'x'; echo $((L))`,
  ];
  const data = [
    `L=$(cat f); bash -c 'echo a'; echo '$((L))'`, `L=$(cat f); bash -c 'echo a'; echo 'x' '$((L))'; echo 'y'`, `L=$(cat f); bash -c 'echo a'; echo "$L" 'x $((L))'`,
    `L=$(cat f); echo 'a'; bash -c 'echo b'; echo 'c $((L))'`, `bash -c 'echo a'; echo $((N)); echo 'x'`, `L=5; bash -c 'echo $((L))'; echo 'x'`,
  ];
  for (const role of ROLES) {
    for (const c of open) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
    for (const c of data) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
  }
});

// the typed comparison on 3973d6ff: 15 real commands were refused because a quoted heredoc body (python, node, perl) was read as bash: its list
// subscripts (L[i]) and names (L=open(..), for i in [3,4,5]) are the program's text. Only bash's own text is read; a subscript is arithmetic at the
// start of a command or in ${a[..]}, elsewhere it is a glob or another language's index.
test('#7489: the text of a program handed to a quoted heredoc, python -c or node -e is no bash arithmetic', () => {
  const E = "<<'EOF'";
  const program = [
    `python3 - ${E}\nL=open('f.txt').read().split('\\n')\nfor i in [3,4,5]:\n    print(L[i])\nEOF`,
    `python3 - ${E}\nt = open('f').read().split()\nstart=[i for i,l in enumerate(t) if l][0]\nprint(t[start])\nEOF`,
    `node - ${E}\nconst L = require('fs').readFileSync('f','utf8').split('\\n'); for (let i = 0; i < 3; i++) console.log(L[i]);\nEOF`,
    `perl - ${E}\n@L = (1,2); $i = 0; print $L[$i];\nEOF`,
    `python3 -c "L=open('f').read().split(); i=[1,2]; print(L[i[0]])"`, `python3 -c 'L=open("f").read().split(); i=[1,2]; print(L[i[0]])'`,
    `node -e 'const L=[1,2]; let i=0; console.log(L[i])'`, `echo L[i] 'a[i]'; ls f[0-9]*`,
  ];
  const bash = [
    `n=$(cat f); echo $((n+1))`, `n=$(cat f); echo \${a[n]}`, `n=$(cat f); a[n]=1`, `n=$(cat f); echo x; a[n]+=1`, `n=$(cat f); cat <<EOF\n$((n+1))\nEOF`,
    `n=$(cat f); bash -c 'echo $((n))'`, `n=$(cat f); sh -c "echo $((n))"`, `n=$(cat f); su -c 'echo $((n))' user`, `n=$(cat f); env bash -lc 'let n+1'`,
    `n=$(cat f); echo hi; python3 - ${E}\nprint(1)\nEOF\necho $((n))`, `n=$(cat f); python3 - ${E}\nprint(1)\nEOF\nbash -c 'echo $((n))'`,
    `L=$(cat f); sed -n "$L,$((L+40))p" g`,
  ];
  for (const role of ROLES) {
    for (const c of program) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
    for (const c of bash) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
  }
});

// R4's finding on e59c0ce6: a quoted heredoc body is data only to the outer shell; a shell that receives it reads its arithmetic. Only the body a
// non-shell interpreter reads (python, node, deno, bun, ruby, perl, php, lua) is left out, and not when any shell word is on the line or pipes it on.
test('#7489: a quoted heredoc body that a shell receives is read as bash; the paired python body is not', () => {
  const E = "<<'EOF'";
  const shell = [
    `n=$(cat f); bash ${E}\necho $((n))\nEOF`, `n=$(cat f); bash - ${E}\necho $((n))\nEOF`, `n=$(cat f); sh ${E}\nlet n+1\nEOF`, `n=$(cat f); bash -s ${E}\necho \${a[n]}\nEOF`,
    `n=$(cat f); cat ${E} | bash\necho $((n))\nEOF`, `n=$(cat f); ssh host ${E}\necho $((n))\nEOF`, `n=$(cat f); xargs -0 sh -c ${E}\necho $((n))\nEOF`,
    `n=$(cat f); source /dev/stdin ${E}\necho $((n))\nEOF`, `n=$(cat f); env bash ${E}\necho $((n))\nEOF`, `n=$(cat f); python3 - ${E} | bash\nprint(1)\nEOF\necho $((n))`,
  ];
  const interpreter = [
    `python3 - ${E}\nL=open('f.txt').read().split('\\n')\nfor i in [3,4,5]:\n    print(L[i])\nEOF`, `cd /tmp && python3 - ${E}\nL=[1]\nprint(L[0])\nEOF`,
    `node - ${E}\nconst L=[1];console.log(L[0])\nEOF`, `perl - ${E}\n@L=(1);print $L[0];\nEOF`, `uv run python - ${E}\nL=[1]\nprint(L[0])\nEOF`, `time python3 - ${E}\nL=[1]\nprint(L[0])\nEOF`,
  ];
  for (const role of ROLES) {
    for (const c of shell) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
    for (const c of interpreter) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
  }
});

// R4's finding on 68411908: the recipient is the command the heredoc is redirected into (its first word after VAR=x, time, env, uv run), never a word
// among its arguments or the delimiter. Pairs: the recipient stays, the unrelated argument or delimiter changes, the verdict does not.
test('#7489: the recipient of a quoted heredoc decides, not the words around it', () => {
  const P = `\nL=[1]\nprint(L[0])\n`, B = `\necho $((n))\n`;
  const python = [
    `python3 - bash <<'EOF'${P}EOF`, `python3 - ssh sh <<'EOF'${P}EOF`, `python3 - <<'SH'${P}SH`, `python3 - <<'bash'${P}bash`, `FOO=1 python3 - <<'EOF'${P}EOF`, `env X=1 python3 - <<'EOF'${P}EOF`,
    `time -p python3 - <<'EOF'${P}EOF`, `uv run python - <<'EOF'${P}EOF`, `echo hi | python3 - <<'EOF'${P}EOF`, `cd /x && /usr/bin/python3 - <<'EOF'${P}EOF`, `python3 - <<'EOF' > out.txt${P}EOF`, `python3 - <<-'EOF'${P}EOF`,
  ];
  const shell = [
    `n=$(cat f); bash python3 <<'EOF'${B}EOF`, `n=$(cat f); bash -s node <<'EOF'${B}EOF`, `n=$(cat f); bash <<'python3'${B}python3`, `n=$(cat f); sh <<'node'${B}node`, `n=$(cat f); bash <<'EOF'${B}EOF`,
    `n=$(cat f); python3 - <<'EOF' | bash${P}EOF\necho $((n))`, `n=$(cat f); cat <<'EOF' | python3 | bash${B}EOF`, `n=$(cat f); <<'EOF' python3${B}EOF`, `n=$(cat f); ssh h python3 <<'EOF'${B}EOF`,
    `n=$(cat f); xargs python3 sh -c <<'EOF'${B}EOF`, `n=$(cat f); echo python3; bash <<'EOF'${B}EOF`, `n=$(cat f); python3 - && bash <<'EOF'${B}EOF`, `n=$(cat f); cat <<'EOF'${B}EOF`,
  ];
  for (const role of ROLES) {
    for (const c of python) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
    for (const c of shell) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
  }
});

// R4's finding on 945a690c: the header was split at ; & | ( even inside quotes, so a quoted argument changed the recipient. The body here (k=x[0]; d[k]=1) is
// refused when it is scanned as bash (the first and last rows), so each allowed row passes only because the python body is left out.
test('#7489: a quoted argument on the header line does not change the recipient of a heredoc', () => {
  const Y = `\nx=[3,4]\nk=x[0]\nd={}\nd[k]=1\nprint(d)\n`;
  const python = [
    `python3 - <<'EOF'${Y}EOF`, `python3 - 'a|b' <<'EOF'${Y}EOF`, `python3 - "x && y" <<'EOF'${Y}EOF`, `python3 - '(' <<'EOF'${Y}EOF`,
    `python3 - 'a;b' <<'EOF' 'c|d'${Y}EOF`, `python3 - 2>&1 <<'EOF'${Y}EOF`, `python3 - 'a<<b' <<'EOF'${Y}EOF`, `echo 'x;y' && python3 - <<'EOF'${Y}EOF`,
  ];
  const shell = [
    `bash <<'EOF'${Y}EOF`, `python3 -c 'a;b' <<'EOF'${Y}EOF`, `bash -c 'a;b' <<'EOF'${Y}EOF`, `bash 'x; python3' <<'EOF'${Y}EOF`, `bash 'python3;' <<'EOF'${Y}EOF`, `bash 'a<<b' <<'EOF'${Y}EOF`,
    `python3 - <<'EOF' | bash${Y}EOF`, `python3 - <<'EOF' 'a|b' | bash${Y}EOF`, `cat <<'A' | python3 <<'B'${Y}A\nB`, `python3 - <<< "x" <<'EOF'${Y}EOF`, `cat <<'EOF'${Y}EOF`,
  ];
  for (const role of ROLES) {
    for (const c of python) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
    for (const c of shell) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
  }
});

// the lead's scope ruling (845): only a body given to the interpreter's own stdin (python3 - <<'EOF') is program text. A body that cat or tee writes to a file is
// read as shell text, even when python runs the file later (one real command in about 2,000 typed ones): the refusal says what to do instead.
test('#7489: a quoted heredoc body that cat or tee writes to a file is read as shell text, and the refusal says what to do', () => {
  const Y = `\nimport collections\nt=collections.Counter()\nfor line in open("f"):\n    p=line.split("|")\n    k=(p[1],p[4]); t[k]+=1\nfor k in sorted(t): print("  ",k,"shown",t[k])\n`;
  const stdin = [`python3 - <<'EOF'${Y}EOF`, `python - <<'EOF'${Y}EOF`, `python3 <<'EOF'${Y}EOF`, `cd /x && python3 - <<'EOF'${Y}EOF`];
  const file = [
    `cat > tab.py <<'EOF'${Y}EOF\npython -I tab.py`, `cat <<'EOF' > tab.py${Y}EOF\npython3 tab.py`, `cat > tab.py <<'EOF'${Y}EOF`, `tee tab.py <<'EOF' >/dev/null${Y}EOF\npython tab.py`,
    `cat >> tab.py <<'EOF'${Y}EOF\npython tab.py`, `cat > tab.py <<'EOF'${Y}EOF\nbash tab.py`, `cat <<'EOF'${Y}EOF`, `bash <<'EOF'${Y}EOF`,
  ];
  for (const role of ROLES) {
    for (const c of stdin) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
    for (const c of file) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
    const r = ask(`cat > tab.py <<'EOF'${Y}EOF\npython tab.py`, role);
    assert.match(r.reason, /cat or tee writes to a file is read as shell text.*python3 - <<'EOF'.*Write tool/, role);
  }
});

// R4 on 73e228b4: the heredoc must really be python's program. A script name, -c, -m or another switch makes it only stdin data; a second fd-0 redirect replaces it
// (the last one wins); words after a bare - are the program's own arguments. The first rows are allowed, the others read the body as bash.
test('#7489: a quoted heredoc is program text only when it is the interpreter\'s program on stdin and no other input redirect competes', () => {
  const Y = `\nimport collections\nt=collections.Counter()\nfor line in open("f"):\n    p=line.split("|")\n    k=(p[1],p[4]); t[k]+=1\nfor k in sorted(t): print("  ",k,"shown",t[k])\n`;
  const program = [
    `python3 - <<'EOF'${Y}EOF`, `python3 <<'EOF'${Y}EOF`, `python3 -I - <<'EOF'${Y}EOF`, `python3 -u <<'EOF'${Y}EOF`, `python3 - 'a;b' <<'EOF'${Y}EOF`, `python3 - <<'EOF' 'c|d'${Y}EOF`,
    `python3 - 2>&1 <<'EOF'${Y}EOF`, `python3 - <<'EOF' > out.txt${Y}EOF`, `python3 - <<'EOF' 2>&1${Y}EOF`, `cd /x && FOO=1 python3 - <<'EOF'${Y}EOF`,
    // a separator or < inside a quoted argument is no operator (NO-GO #2427)
    `python3 - <<'EOF' 'c;d' 'e&&f'${Y}EOF`, `python3 - "a < b" <<'EOF'${Y}EOF`, `python3 - <<'EOF' "x <y"${Y}EOF`, `python3 - <<'EOF'; echo hi${Y}EOF`,
    // a redirect-looking text in quotes is a literal (NO-GO #2429 control)
    `python3 - 'a<other.py' <<'EOF'${Y}EOF`, `python3 - "a <other.py" <<'EOF'${Y}EOF`, `python3 - <<'EOF' 'a<other.py'${Y}EOF`, `python3 - x'<'y <<'EOF'${Y}EOF`,
  ];
  const data = [
    `python3 script.py <<'EOF'${Y}EOF`, `python3 -c 'a;b' <<'EOF'${Y}EOF`, `python3 -c pass <<'EOF'${Y}EOF`, `python3 -m mod <<'EOF'${Y}EOF`, `python3 -W ignore - <<'EOF'${Y}EOF`,
    `python3 - < other.py <<'EOF'${Y}EOF`, `python3 - <<'EOF' < other.py${Y}EOF`, `python3 - <<'EOF' <other.py${Y}EOF`, `python3 - 0<other.py <<'EOF'${Y}EOF`, `python3 - <<'EOF' <&3${Y}EOF`,
    `python3 - <<< x <<'EOF'${Y}EOF`,
    // the same competing redirect after a quoted separator, and a heredoc that is not for fd 0
    `python3 - <<'EOF' 'a;b' < other.py${Y}EOF`, `python3 - <<'EOF' 'a&&b' <other.py${Y}EOF`, `python3 - <<'EOF' "x;y" 0< other.py${Y}EOF`, `python3 - 'a;b' < other.py <<'EOF'${Y}EOF`,
    `python3 - <<'EOF' 'a|b' < other.py${Y}EOF`,
    // any other < in the header reads the body as bash (the lead's rule): <> and <( too
    `python3 - <> f <<'EOF'${Y}EOF`, `python3 - <>f <<'EOF'${Y}EOF`, `python3 - <(echo x) <<'EOF'${Y}EOF`, `python3 - <<'EOF' <(echo x)${Y}EOF`, `python3 - 0<<<x <<'EOF'${Y}EOF`,
    // adjacent and spaced operators decide alike: a redirect ends the word before it (NO-GO #2429)
    `python3 - a<other.py <<'EOF'${Y}EOF`, `python3 -<other.py <<'EOF'${Y}EOF`, `python3 - <<'EOF' a<other.py${Y}EOF`, `python3 - <<'EOF' x>o<other.py${Y}EOF`, `python3 - x'y'<other.py <<'EOF'${Y}EOF`, `python3 a<other.py <<'EOF'${Y}EOF`, `python3 - 3<<'EOF'${Y}EOF`, `python3 3<<'EOF'${Y}EOF`, `python3 - 2<<'EOF'${Y}EOF`, `python3 - 1<<'EOF'${Y}EOF`,
  ];
  for (const role of ROLES) {
    for (const c of program) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
    for (const c of data) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
  }
});
