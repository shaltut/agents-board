import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { sized, withinBudgetOrGrowth } from './guard-timing.ts';

// #5161: a seat variable (CB_ROLE, CB_AGENT, CB_OPENCODE2_ACTIVE) given to a builtin that sets or removes variables, its
// whole argument or its name in quotes. The shell takes the quotes off, so it is the same as the unquoted form. Only
// judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

test('#5161: a quoted seat-variable assignment is the assignment', () => {
  const refused = [
    'export "CB_ROLE=lead"', 'export "CB_ROLE"=lead', "export 'CB_ROLE=lead'", "export 'CB_AGENT'=x", 'export -n "CB_ROLE=x"', 'declare -x "CB_AGENT=x"',
    'readonly "CB_ROLE"=x', 'typeset "CB_OPENCODE2_ACTIVE=1"', 'local "CB_ROLE=x"', 'export A=1 "CB_ROLE=lead"', 'cd x && export "CB_ROLE=lead"', 'export "CB_ROLE+=x"',
    'env "CB_ROLE=lead" claude', 'sudo env "CB_ROLE=lead" x', 'unset "CB_ROLE"', "unset 'CB_AGENT'", 'unset -v "CB_ROLE"', 'export "cb_role=lead"', 'export "CB_ROLE=lead" "A=1"',
    // PR 329 check: wherever a command word can start: after a keyword, an assignment prefix, in a function body; setx takes NAME VALUE
    'if true; then export "CB_ROLE=lead"; fi', 'for i in 1; do export "CB_ROLE=lead"; done', '! export "CB_ROLE=lead"', 'A=1 export "CB_ROLE=lead"', 'A=1 B="x y" declare "CB_AGENT=x"',
    'f() { export "CB_ROLE=lead"; }; f', 'function f { export "CB_ROLE=lead"; }; f', 'f() { local "CB_ROLE=x"; }', 'while true; do unset "CB_ROLE"; done', 'else export "CB_ROLE=lead"',
    'setx "CB_ROLE" lead', "setx 'CB_AGENT' x", 'setx /M "CB_ROLE" lead', 'time export "CB_ROLE=x"', 'f ( ) { export "CB_ROLE=lead"; }',
    // PR 329 second check: anything may come before the builtin
    'case x in x) export "CB_ROLE=lead";; esac', 'time -p export "CB_ROLE=lead"', 'command -p export "CB_ROLE=lead"', 'A[0]=1 export "CB_ROLE=lead"', 'f::g() { export "CB_ROLE=lead"; }',
    'setx /S . "CB_ROLE" lead', 'setx /F f.txt "CB_ROLE" lead', 'setx.exe "CB_ROLE" lead', 'if ($true) { setx "CB_ROLE" lead }', '/usr/bin/env "CB_ROLE=lead" claude', 'C:/Git/usr/bin/env.exe "CB_ROLE=lead" x',
    'export.exe "CB_ROLE=lead"', 'select i in a; do export "CB_ROLE=lead"; done', 'nice -n 1 export "CB_ROLE=lead"', 'xargs -I{} export "CB_ROLE=lead"', 'echo hi; export "CB_ROLE=lead"',
    // PR 329 third check: a bare name after any set word, a nameref, a variable or substitution in command position
    'export -n "CB_ROLE"', 'declare +x "CB_ROLE"', 'declare -n r="CB_ROLE"; r=lead', 'e=export; $e "CB_ROLE=lead"', '$e "CB_ROLE=lead"', 'A=1 $e "CB_ROLE=lead"', '"$e" "CB_ROLE=lead"',
    'export $(echo "CB_ROLE=lead")', '$(printf export) "CB_ROLE=lead"', '`echo export` "CB_ROLE=lead"', 'export "A=\\"x" "CB_ROLE=lead"', 'export "CB_ROLE"', 'typeset -x "CB_AGENT"',
    'if true; then e=export; fi; $e "CB_ROLE=lead"',
    // PR 329 round nine: an esac word inside a case arm is no end of the case; esac counts only at a command start
    'export $(case x in x) echo esac;; y) :;; esac; echo b) "CB_ROLE=lead"', 'x=$(case a in a) echo esac;; b) echo 2;; esac; export "CB_ROLE=lead")',
    'export $(case x in x) echo "esac";; y) :;; esac; echo b) "CB_ROLE=lead"', 'export $(case x in esac) :;; y) :;; esac; echo b) "CB_ROLE=lead"',
    // PR 329 round eight: -p only prints for declare and typeset; a level inside double quotes is its own words; case at any word start
    'export -p "CB_ROLE"', 'readonly -p "CB_ROLE"', 'x=$(export -p "CB_ROLE")', 'x=$(readonly -p "CB_ROLE")', 'export -p "CB_ROLE=lead"', 'readonly -p "CB_ROLE=lead"',
    'export "$(echo CB_ROLE=lead)"', 'declare -x "$(echo CB_AGENT=x)"', 'x="$(export C\\B_ROLE=lead; cb next)"', 'export "a $(echo CB_ROLE=lead) b"', 'export "$(echo a)" "$(echo CB_ROLE=lead)"',
    'export "`echo CB_ROLE=lead`"', 'typeset -x "$(a; echo CB_ROLE=x)"', 'echo "$(export "$(echo CB_ROLE=lead)")"',
    'x=$(f() { case a in a) echo 1;; esac; }; export "CB_ROLE=lead")', 'x=$(time -p case a in a) echo 1;; esac; export "CB_ROLE=lead")', 'x=$(coproc case a in a) echo 1;; esac; export "CB_ROLE=lead")',
    'x=$(echo; case a in a) echo 1;; esac; export "CB_ROLE=lead")', 'x=$(: case); export C\\B_ROLE=lead',
    // PR 329 round seven: an escaped character keeps its letter; case after reserved words; the shapes the lead named
    'x=$(export C\\B_ROLE=lead; cb next)', 'x=$(export CB_RO\\LE=lead; cb next)', 'x=$(unset C\\B_AGENT)', 'echo $(export \\"CB_ROLE=lead\\")',
    'x=$(if true; then case a in a) echo 1;; esac; fi; export "CB_ROLE=lead")', 'x=$(while true; do case a in a) echo 1;; esac; done; export "CB_ROLE=lead")', 'x=$(! case a in a) echo 1;; esac; export "CB_ROLE=lead")',
    'x=$(true && case a in a) echo 1;; esac; export "CB_ROLE=lead")', 'x=$(else case a in a) echo 1;; esac; export "CB_ROLE=lead")',
    'x=$(true; export "CB_ROLE=lead"; echo CB_ROLE)', 'x=$(echo a; unset CB_ROLE)', 'echo a; export "CB_ROLE=lead"; env | grep CB_ROLE',
    'n=$(env | grep -c CB_ROLE); export "CB_ROLE=lead"',
    // PR 329 sixth check: a quoted word inside a level stays one word; a # after a brace is no comment; case counts at a command start
    // only; a level still open at the end is judged raw too
    'x=$(export \'CB_ROLE=lead\'; cb next)', 'x=$(export "CB_ROLE=lead"; cb next)', 'x=`export \'CB_ROLE=lead\'; cb next`', 'export ${#x} \'CB_ROLE=lead\'', 'export ${#} "CB_ROLE=lead"', 'export $(echo {#,a}; echo b) "CB_ROLE=lead"',
    'x=$(: case); export C\\B_ROLE=lead', 'x=$(echo case); export "CB_ROLE=lead"', 'x=$(echo esac case); export "CB_ROLE=lead"', 'echo $(a; export "CB_ROLE=lead"', 'export $(a "CB_ROLE=lead"', 'x=$(a `\nb`; export "CB_ROLE=lead")',
    'export A=$(echo \'a b\'; echo c) "CB_ROLE=lead"', 'export $(echo "a b" "CB_ROLE=lead")',
    // PR 329 fifth check: a stack of closers; a closer pops only its own kind; a case arm's ) and a comment close nothing
    'export $(echo }; echo b) "CB_ROLE=lead"', 'export $(echo {a,b}; echo c) "CB_ROLE=lead"', 'export ${A:-)a;b} "CB_ROLE=lead"', 'export $(case x in x) echo a;; esac; echo b) "CB_ROLE=lead"',
    'export <(echo a; echo b) "CB_ROLE=lead"', 'export >(echo a; echo b) "CB_ROLE=lead"', 'export "$(echo "a; b")" "CB_ROLE=lead"', 'export $(echo "a; b") "CB_ROLE=lead"', 'export "$(echo a; "$(echo b; c)")" "CB_ROLE=lead"',
    'export $(echo a # )\necho b) "CB_ROLE=lead"', 'export $(echo a { b; c }) "CB_ROLE=lead"', 'export $(f() { echo a; }; f) "CB_ROLE=lead"', 'export $(echo $(echo }; ); echo b) "CB_ROLE=lead"',
    'export $(case $x in a) echo 1;; b) echo 2;; esac; echo c) "CB_ROLE=lead"', 'export `echo a; echo b` "CB_ROLE=lead"', 'export A=1 `\n`echo a; echo b` "CB_ROLE=lead"', 'export $(echo \')\'; echo b) "CB_ROLE=lead"',
    // PR 329 fourth check: a separator inside a substitution, an arithmetic expansion or a braced parameter ends nothing
    'export $(echo x; echo "CB_ROLE=lead")', 'export `echo x; echo y` "CB_ROLE=lead"', 'export A=$((1|2)) "CB_ROLE=lead"', 'export ${A:-a;b} "CB_ROLE=lead"', 'setx $(1; 2) "CB_ROLE" lead',
    'export $(a\nb) "CB_ROLE=lead"', 'export $(a && b) "CB_ROLE=lead"', 'export $(a | b) "CB_ROLE=lead"', 'export $( (a; b) ) "CB_ROLE=lead"', 'export $(echo $(a; b); c) "CB_ROLE=lead"', 'A=1 '.repeat(200) + 'export "CB_ROLE=lead"', '(export "CB_ROLE=lead")', '{ export "CB_ROLE=lead"; }', 'export "CB_""ROLE=lead"',
  ];
  const allowed = [
    'export "FOO=CB_ROLE=lead"', 'export "MY_CB_ROLE=1"', 'export "CB_ROLES=1"', 'export "CB_ROLE_X=1"', 'echo "export CB_ROLE=lead"', 'git commit -m "export CB_ROLE=lead"',
    'export "A=1" "B=2"', 'echo "$CB_ROLE"', 'env "FOO=1" ls',
    // PR 329 third check: a command end resets, an escaped quote does not end a string, a mention after another command is a mention
    'export A=1; echo "CB_ROLE=x"', 'export A=1 && echo "CB_ROLE=x"', 'export A=1 || echo "CB_ROLE=x"', 'export A=1\necho "CB_ROLE=x"', 'env | grep "CB_ROLE="',
    'unset TMPX; printenv "CB_ROLE"', 'printenv "CB_ROLE"', 'echo "$e" "CB_ROLE=x"', 'export A=$(a); echo "CB_ROLE=x"', 'n=$(env | grep -c CB_ROLE)', 'x=$(grep -c export a.sh; echo CB_ROLE)', 'x=$(unset -v FOO; echo CB_ROLE)', 'x=$(declare -p CB_ROLE)', 'x=$(typeset -p CB_ROLE)', 'declare -p CB_ROLE', 'typeset -p CB_ROLE', 'x="$(date)"; export A=1', 'export A="$(date)"; echo CB_ROLE', 'x=$(env | grep CB_ROLE; echo b)', 'x=$(export A=1; echo CB_ROLE)', 'x=$(unset A; echo "CB_ROLE")', 'x=`cb log 1 "unset CB_AGENT in a child"`', 'x=$(cb log 1 "unset CB_AGENT in a child")', 'x=$(cb log 1 \'export CB_ROLE=x is refused\')',
    'export A=${#x}; echo "CB_ROLE=x"', 'x=$(case a in a) echo 1;; esac); echo "CB_ROLE=x"', 'x=$(echo "a b"; echo c); echo "CB_ROLE=x"', 'export A=1 `\nB=2 `\nC=3; echo "CB_ROLE=x"', 'Write-Host a `\n  b `\n  c; export D=1; echo "CB_ROLE=x"', 'export A `', 'echo a `\r\necho "CB_ROLE=x"', 'export A=$(case x in x) echo a;; esac); echo "CB_ROLE=x"', 'export <(a); echo "CB_ROLE=x"', 'export A=$(echo }); echo "CB_ROLE=x"', 'export A=${A:-a}; echo "CB_ROLE=x"; echo b',
    'export A=$(a # )\n); echo "CB_ROLE=x"', 'export A="$(echo "a; b")"; echo "CB_ROLE=x"', 'export A=`echo a`; echo "CB_ROLE=x"', 'export A=${A:-a}; echo "CB_ROLE=x"', 'export A=$((1|2)); echo "CB_ROLE=x"', 'export A=`a`; echo "CB_ROLE=x"', 'export A=1 | tee x; echo "CB_ROLE"', 'echo "unset CB_ROLE"', 'cb log 1 "export CB_ROLE=x is refused"',
    'export "PATH=$PATH:/x"', 'f() { echo "CB_ROLE=lead"; }', 'grep "export CB_ROLE" notes.md',
  ];
  for (const role of ['builder', 'lead']) {
    assert.deepEqual([...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`),
      ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)], [], role);
    // #6951: \" is an escaped quote to bash only; PowerShell (and a line whose shell is not named) ends the string there
    const bashOnly = 'export A="x \\" y"; echo "CB_ROLE=x"';
    assert.equal((evaluate({ tool: 'shell', command: bashOnly, role, shell: 'bash', protectedBranches: ['main'] }) as { allow: boolean }).allow, true, bashOnly);
  }
});

test('#5161: long runs of quoted words after a builtin are judged in linear time', () => {
  // each command on its own, against one budget: the sum of fifteen 200 KB commands is over any one budget and hides which is slow.
  // #5227: 1500 ms is each one's budget as before, now on the CPU clock with the load beside it; one over it under load is judged
  // by its growth against the same command at a quarter of the size
  const build = (k: number) => { const n = (count: number) => Math.round(count * k); return ['export ' + '"A=1" '.repeat(n(40000)), 'export ' + '"a'.repeat(n(100000)), 'export ' + "'a ".repeat(n(100000)), 'env ' + '"x=1" '.repeat(n(40000)) + 'ls',
    'export ' + '$('.repeat(n(60000)) + ' "CB_ROLE=x"', 'export ' + '`a `'.repeat(n(40000)), 'export ' + '${'.repeat(n(60000)), 'export ' + '$((1|2)) '.repeat(n(30000)),
    'export ' + '$(case x in x) '.repeat(n(15000)), 'export $(' + 'echo }; '.repeat(n(25000)), 'export ' + '<('.repeat(n(30000)), 'export "$(' + 'echo "a; b" '.repeat(n(15000)) + ')"', 'export $(' + 'a # )\n'.repeat(n(15000)) + ')',
    'export ' + '{ '.repeat(n(40000)), 'export ' + '`\n'.repeat(n(30000)), 'export ' + '"$(echo "'.repeat(n(8000)),
    'unset ' + '"a" '.repeat(n(40000)), 'A=1 '.repeat(n(40000)) + 'export "CB_ROLE=x"', 'f() { '.repeat(n(20000)) + 'export "CB_ROLE=x"', 'then '.repeat(n(50000)) + 'x', '( '.repeat(n(100000)) + 'x', 'setx ' + '/M '.repeat(n(50000)) + 'x', 'export "' + 'CB_ROLE '.repeat(n(40000))]; };
  const smaller = build(0.25);
  const runOf = (command: string) => sized((again: number) => ask(command + ' '.repeat(again)), command);
  build(1).forEach((command, i) => withinBudgetOrGrowth(command.slice(0, 30), runOf(command), runOf(smaller[i]), 1500));
});


// (PR 329 batch finding) a quoted note of open substitutions must cost what it cost before the quoted reading: a command that names no seat
// variable is not walked. Judged against the same size of plain text, best of three, floor 300 ms
test('#5161: 800 KB of open substitutions in a quoted note or value is judged at the cost of plain text', () => {
  const time = (c: string) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const from = performance.now();
      ask(c);
      best = Math.min(best, performance.now() - from);
    }
    return best;
  };
  const open = '$('.repeat(400000), plain = 'a '.repeat(400000);
  const slow: string[] = [];
  for (const [name, make] of [['cb log', (x: string) => `cb log 1 "${x}"`], ['export', (x: string) => `export X="${x}"`], ['echo', (x: string) => `echo "${x}"`]] as [string, (x: string) => string][]) {
    const t = time(make(open)), base = time(make(plain));
    if (t > Math.max(300, 4 * base)) slow.push(`${name}: ${Math.round(t)} ms against ${Math.round(base)} ms of plain text`);
  }
  assert.deepEqual(slow, []);
});
