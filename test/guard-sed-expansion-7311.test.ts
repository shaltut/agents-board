// #7311 (R2, on PR 755): a sed program in double quotes (or unquoted) that holds a shell expansion is read by the e check BEFORE the shell fills it in, so
// x='a/e touch z #'; sed -n "/$x/p" f was allowed: GNU sed runs the program /a/e touch z #/p. A program the shell may fill in ($name, ${name}, $( ), a
// backtick, outside single quotes) is unread, unless every name in it is set on the same line, before the sed, to a plain word (letters, digits, _ . -):
// then it is read as filled in (n=5; sed -n "${n}p" f; new=bar; sed "s/old/$new/" f). A $ the shell reads as text (escaped, or in single quotes) is text.
// Stricter only. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const X = "x='a/e touch z #'; ";

const version = 'sed -i "s/version: .*/version: $VERSION/" chart.yaml';
function scriptAllows(body: string, command = 'bash ./s.sh', freshShell = false) {
  let reads = 0;
  const result = evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', freshShell, readScript: () => {
    reads++;
    return '#!/bin/bash\n' + body + '\n';
  } });
  assert.ok(reads > 0, 'expected the guard to read the supplied script');
  return result.allow;
}
const pathLoop = 'for a in x y; do\n  d=apps/$a/; [ $a = y ] && d=apps/z/\n';
const report = 'grep "^$d" l.txt | sed "s#^$d##"';
const helperReport = pathLoop + report + ' | while read -r f; do run $f; done > o.txt\ndone';
const localReportHelper = 'run() { local o; o=$(ls "$@"); echo "$o"; }';
for (const body of [
    'r=x; echo a | sed "s/^$r://"',
    'r=x; echo a | sed "s#^$r:##"',
    'r=x; cat f | grep a | sed "s/^$r://"',
    'r=x; echo a && sed "s/^$r://" f',
    'VERSION=$1\n' + version,
    ['set -e', 'VERSION="$1"', 'echo "$VERSION"', version].join('\n'),
    'HOST=local; sed "s/__HOST__/$HOST/g" tmpl > out',
    'V=1.2\nsed -i "s/v: .*/v: $V/" f',
    'for a in x y; do\n d=apps/$a/; [ $a = y ] && d=apps/z/; grep "^$d" l.txt | sed "s#^$d##"; done',
    'for a in x y; do d=apps/$a/; [ $a = y ] && d=apps/z/\n grep "^$d" l.txt | sed "s#^$d##"; done',
    'for a in x y; do\n d=apps/$a/\n grep "^$d" l.txt | sed "s#^$d##"\ndone',
    'run() { echo "$@"; }\n' + helperReport,
    localReportHelper + '\n' + helperReport,
    ...['[ -n "$1" ] && echo a', '{ echo a; }', 'echo "$(echo a)"', 'echo "$(echo a | head -1)"',
      '[ -n "$1" ] && { echo "$(echo a | head -1)"; }',
      'local o i; o=$(ls); i=$o; [ -n "$i" ] && echo "$i"',
      'local o; o=$(ls); { echo "$(printf \'%s\' "$o")"; }',
      'local o; o=$(ls); { echo "e: $(printf \'%s\' "$o" | head -1)" >&2; }'
    ].map(body => 'run() { ' + body + '; }\n' + helperReport),
    pathLoop + report + ' > o.txt\n' + report + ' >> o.txt\ndone',
    'x=""\n' + pathLoop + report + ' > o.txt\n  x="$x $(sort < o.txt)"\ndone',
    'p=$1; c=$3\n' + pathLoop + 'grep "^$d" $c | sed "s#^$d##" > $p.txt\ndone',
    '# report\nfor a in x y; do d=apps/$a/; ' + report + '; done',
    'x=1\n' + pathLoop + report + '\ndone',
    'echo hi\n' + pathLoop + report + '\ndone',
    '# report; exclude generated files\n\nx=1; echo hi\n' + pathLoop + report + '\ndone',
    ...['FOO=1', 'K=1', 'Foo=1', 'LC_ALL=C', 'IFSX=1', 'PATH=/x', 'export foo=1',
      'export FOO=1', 'export K', 'declare K=v', 'readonly K=v', 'k=a:b', 'K=v:p',
      'export K=v:p', 'export K=v6:p2', 'true', 'x=1; true', 'true; X=1', 'X=1 true'
    ].map(setup => setup + '\n' + pathLoop + report + '\ndone'),
    ...['echo "hi"', "echo 'hi'", 'echo $x', 'echo hi > o.txt', 'echo hi >&2', 'echo a | cat',
      'echo a && echo b', 'ls -la', 'mkdir -p o', 'set -e', 'exit 0', '{ echo hi; }',
      'if [ 1 ]; then echo a; fi', '[ -z "$X" ] && echo a', '[ "$n" -gt 400 ]',
      'x=$(date)', 'n=$(grep -c . "$f")',
      'n=$(grep -c . "$f"); [ "$n" -gt 400 ] && { echo "too many" >&2; exit 1; }'
    ].map(setup => setup + '\n' + pathLoop + report + '\ndone'),
]) {
  test('#7311: typed sed edit: ' + body, () => {
    const result = evaluate({ tool: 'shell', command: body, role: 'builder', shell: 'bash', freshShell: true });
    assert.equal(result.allow, true, result.reason);
  });
  test('#7311: script sed edit: ' + body, () => assert.equal(scriptAllows(body), true, body));
}
test('#7311: only statements that preserve the report bindings may precede the loop or its sed', () => {
  for (const [statement, allowed] of [
    ['ls -la', true], ['echo ok | cat', true], ['./report-helper', true],
    ['[ -n "$1" ] && { echo "$(echo a | head -1)"; }', true],
    ['{ echo "$(echo a)"; read d; }', false],
    ['(read d)', true], ['x=$(date)', true], ['read other', true],
    ['( d=$(cat f) )', true], ['x=$(d=$(cat f); echo)', true],
    ['d=$(x=$(cat f); echo)', false], ['( d=$(cat f) ); read d', false],
    ['(( d=1 ))', false], ['x=$((d=1))', false],
    ['d=other', false], ['d+=suffix', false], ['d=other ls', false], ['read d', false],
    ['mapfile d', false], ['getopts f d', false], ['printf -v d value', false],
    ['declare d', false], ['export d', false], ['unset d', false], ['unset IFS', false],
    ['source settings', false], ['eval true', false], ['trap true EXIT', false],
    ['builtin read d', false], ['command unset d', false],
    ['run() { echo "$@"; }; run hello', false], ["alias show='echo'; show ok", false],
  ] as const) {
    for (const command of [statement + '\n' + pathLoop + report + '\ndone',
      pathLoop + statement + '\n' + report + '\ndone']) {
      assert.equal(ask(command, 'builder'), allowed, command);
      assert.equal(scriptAllows(command), allowed, command);
    }
  }
});
test('#7311: unresolved script bindings stay unread', () => {
  for (const setup of ['IFS=x', 'IFS=: true', 'export IFS=/', 'declare IFS=/', 'readonly d=old', 'readonly a=old']) {
    const body = setup + '\n' + pathLoop + report + '\ndone';
    assert.equal(ask(body, 'builder'), false, setup);
    assert.equal(scriptAllows(body), false, setup);
  }
  for (const setup of ['read d', 'unset IFS', '. ./settings', 'run() { echo "$@"; }; run hello']) {
    assert.equal(scriptAllows(setup + '\n' + pathLoop + report + '\ndone'), false, setup);
  }
  for (const setup of [localReportHelper + '; run hello', 'run() { d=$(cat g); }', 'run() { local IFS; }',
    'run() { [ -n "$1" ] && { echo "$(echo a)"; read d; }; }',
    'run() { local o; o=$(ls); d=$o; }']) {
    const body = setup + '\n' + helperReport;
    assert.equal(ask(body, 'builder'), false, setup);
    assert.equal(scriptAllows(body), false, setup);
  }
  assert.equal(scriptAllows('declare -n d=other\n' + pathLoop + report + '\ndone'), false);
  assert.equal(scriptAllows(pathLoop + report + ' > o.txt\nread d\n' + report + ' >> o.txt\ndone'), false);
  assert.equal(scriptAllows('read VERSION\n' + version), false);
  assert.equal(scriptAllows('VERSION=$(printf text)\n' + version), false);
  assert.equal(scriptAllows('VERSION="$1"\n' + version, 'bash ./s.sh "$ARG"'), false);
});
test('#7311: a fresh Bash shell can identify an external report program', () => {
  for (const [prefix, freshShell, allow] of [
    ['report-tool', true, true], ['report-tool', false, false],
    ['builtin report-tool', true, false], ['hash report-tool', true, false],
    ['report-tool() { echo "$@"; }; report-tool', true, false],
    ["alias report-tool='echo'; report-tool", true, false],
    ['enable -n help; report-tool', true, false],
  ] as const) {
    const command = prefix + '\n' + pathLoop + report + '\ndone';
    assert.equal(evaluate({tool: 'shell', role: 'builder', shell: 'bash', freshShell, command}).allow, allow, prefix);
    assert.equal(scriptAllows(command, 'bash ./s.sh', freshShell), allow, prefix);
  }
});

test('#7334: sed prints the line selected by a literal loop index', () => {
  const command = 'for n in 6 7; do sed -n "${n}p" f.txt; done';
  for (const role of ROLES) assert.equal(ask(command, role), true, role);
  for (const role of ROLES) {
    const result = evaluate({ tool: 'shell', shell: 'bash', role, command, freshShell: true, cwd: '/tmp/w', readScript: () => null,
      protectedBranches: ['main', 'master'], hosts: [] });
    assert.equal(result.allow, true, result.reason);
  }
  assert.equal(scriptAllows(command), true);
});

test('#7334: a sed range needs known integer operands', () => {
  for (const role of ROLES) {
    assert.equal(ask('L=5; git show HEAD:f.txt | sed -n "$((L)),$((L+60))p"', role), true, role);
    assert.equal(ask('L=$(grep -n x f.txt | head -1 | cut -d: -f1); sed -n "$L,$((L+40))p" f.txt', role), true, role);
    assert.equal(ask('L="a[1]"; sed -n "$((L))p" f.txt', role), false, role);
  }
});

test('#7334: literal script arguments can select a sed pattern', () => {
  assert.equal(scriptAllows('p=$1; echo a | sed "s#^refs/x/$p:##"', 'bash ./s.sh topic'), true);
  assert.equal(scriptAllows('d=$2; grep "^$d" list.txt | sed "s#^$d##"', 'bash ./s.sh first topic'), true);
  assert.equal(scriptAllows('p=$1; echo a | sed "s#^refs/x/$p:##"'), true);
  assert.equal(scriptAllows('p=$1; echo a | sed "s#^refs/x/$p:##"', 'bash ./s.sh "$ARG"'), false);
});

test('#7334: absolute-path script replay reads positional sed patterns with no arguments', () => {
  const file = '/tmp/w/report.sh';
  for (const body of ['p=$1; echo a | sed "s#^refs/x/$p:##"', 'd=$2; grep "^$d" list.txt | sed "s#^$d##"']) {
    let reads = 0;
    const result = evaluate({ tool: 'shell', shell: 'bash', psTool: false, freshShell: true, role: 'builder', cwd: '/tmp/w',
      command: 'bash ' + file, protectedBranches: ['main', 'master'], hosts: [], readScript: (path: string) => {
        if (path !== file) return null;
        reads++;
        return '#!/bin/bash\n' + body + '\n';
      } });
    assert.ok(reads > 0);
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7311: a version edit reads literal caller arguments and defaults', () => {
  const body = ['set -euo pipefail', 'VERSION="${1:-0.1.0}"', 'echo "bump to $VERSION"', version].join('\n');
  for (const call of ['bash ./bump.sh 1.2.3', 'sh ./bump.sh 1.2.3', './bump.sh 1.2.3', './bump.sh']) {
    assert.equal(scriptAllows(body, call), true, call);
  }
  assert.equal(scriptAllows('VERSION="${2}"\n' + version, 'bash ./bump.sh unused "1.2.3"'), true);
  assert.equal(scriptAllows(body, "bash ./bump.sh '/e'"), false);
  assert.equal(scriptAllows('set -- /e\nVERSION=$1\n' + version), false);
});

test('#7311: sed treats an even backslash pair before a substitution as live', () => {
  for (const freshShell of [false, true]) {
    const command = 'sed "s/e/x/; s/a/' + '\\'.repeat(2) + '$(printf text)/" f.txt';
    assert.equal(evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell, command }).allow, false);
  }
});

test('#7311: inherited text stays unread in either shell', () => {
  for (const command of [
    'sed -i "s/version: .*/version: $V/" chart.yaml',
    'sed "s/__HOST__/$HOST/g" tmpl > out',
    `sed "s/for (const id of \\[[^]]*\\]) {/for (const id of ['$ID']) {/" f.mjs > f2.mjs; node f2.mjs`,
  ]) {
    for (const freshShell of [false, true]) {
      assert.equal(evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell, command }).allow, false, command);
    }
  }
  const command = 'V=$(printf text); sed -i "s/version: .*/version: $V/" chart.yaml';
  assert.equal(evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command }).allow, false);
});

const lookup = 'n=$(grep -n x f | cut -d: -f1); ';
const positionalLoop = (list: string, extra = '') => 'for f in ' + list +
  '; do set -- $f; ' + extra + 'sed -n "$2,$3p" src/$1; done';
const tuples = (count: number) => Array.from({ length: count }, (_, i) => '"a.ts ' + (i + 1) + ' 90"').join(' ');
const twoSedLoop = (count: number) => 'for n in ' + Array.from({ length: count }, (_, i) => i + 1).join(' ') +
  '; do sed -n "$n,$((n+40))p" f.ts | sed "s/^/$n+/"; done';
const overrides = (count: number) => Array.from({ length: count }, (_, i) =>
  'v' + i + '=x; [ -n "$Y" ] && v' + i + '=y; ').join('') +
  'sed "s#' + Array.from({ length: count }, (_, i) => '$v' + i).join('/') + '##" f';
test('#7311: sed arithmetic in a script uses the same producer proof', () => {
  for (const address of ['$n', '$((n))']) {
    const print = 'sed -n "' + address + ',$((n+20))p" f';
    assert.equal(scriptAllows(lookup + print), true, address);
    assert.equal(scriptAllows('n=$(grep -n x f g | cut -d: -f1); ' + print), false, address);
  }
});
for (const [command, allow] of [
  ['sed -n "$((n-5)),$((n+5))p" f', true],
  ['n=40; sed -n "$n,$((n+20))p" f', true],
  ['n=$((20+20)); sed -n "${n}p" f', true],
  [lookup + 'sed -n "$n,$((n+20))p" f', true],
  [lookup + 'sed -n "$((n)),$((n+20))p" f', true],
  ['sed "s/^/$t /" f', false],
  ['t=tag; sed "s/^/$t /" f', true],
  ['k=src/a.ts; sed "s#$k:##" f.txt', true],
  ['for t in a b; do sed -n "/$t/p" f.txt; done', true],
  ['cd /tmp/a-b && n=$(grep -n "^x y" c.ts | cut -d: -f1) && sed -n "$n,$((n+5))p" c.ts', true],
  ['n=$(grep -n "^x y" c.ts | cut -d: -f1); echo $n; sed -n "$n,$((n+5))p" c.ts', true],
  ['cd /tmp/a-b && n=$(grep -n x c.ts | cut -d: -f1); sed -n "${n}p" c.ts', false],
  ['for t in a "$other"; do sed -n "/$t/p" f.txt; done', false],
  ['for t in abc; do grep x f.txt | sed "s/$t//"; done', true],
  ['for t in abc; do grep x f.txt | sed "s/$t:\\([0-9]*\\)/\\1/"; done', true],
  ['for t in abc; do grep x f.txt | sed "s/.*$t.test.ts:\\([0-9]*\\).*/ @\\1/"; done', true],
  ['for n in 1; do echo x | sed "s/^/$n /"; done', true],
  ["python3 - <<'EOF'\nprint(1)\nEOF\nt=a-b-c; grep x f.txt | sed \"s/$t//\"", true],
  ["python3 - <<'EOF'\nt='a-b-c'\nEOF\ngrep x f.txt | sed \"s/$t//\"", false],
  ["cd /reports && python3 - <<'EOF'\nprint(1)\nEOF\nt=alpha; grep x f.txt | sed \"s/$t//\"", true],
  ["cd /reports && python3 - <<'EOF'\nt='alpha'\nEOF\ngrep x f.txt | sed \"s/$t//\"", false],
  ['for t in "$other"; do grep x f.txt | sed "s/$t//"; done', false],
  ['k=abc; mytool -n | sed "s#$k:##"', true],
  ['for n in 9; do log "a b" | sed "s/^/$n /"; done', true],
  ['for t in a-b; do ./run.sh "$t" | sed "s/$t//"; done', true],
  ['k=abc; read k && mytool -n | sed "s#$k:##"', false],
  ['mytool -n | sed "s#$k:##"', false],
  ['for a in x y; do grep "^apps/$a/" l.txt | sed "s#^apps/$a/##"; done', true],
  ['for a in x y; do d=apps/$a/; grep "^$d" l.txt | sed "s#^$d##"; done', true],
  ['d=apps/x/; [ -n "$Y" ] && d=apps/z/; grep "^$d" l.txt | sed "s#^$d##"', true],
  ['[ -n "$Y" ] && d=apps/z/; sed "s#^$d##" l.txt', false],
  ['d=apps/x/; [ -n "$Y" ] && d=$Z; sed "s#^$d##" l.txt', false],
  ['flag=g; [ -n "$Y" ] && flag=e; sed "s/x/y/$flag" l.txt', false],
  ['flag=e; [ -n "$Y" ] && flag=g; sed "s/x/y/$flag" l.txt', false],
  [overrides(3), true],
  [overrides(4), false],
  ['cd /x/y; n=$(grep -n "a" e.ts | cut -d: -f1); sed -n "$n,$((n+12))p" e.ts', true],
  ['for n in 10 20; do sed -n "$n,$((n+40))p" f.ts | sed "s/^/$n+/"; done', true],
  ['cd /x; f=a.ts && grep -n x $f; s=$(grep -n "b c" $f | cut -d: -f1); sed -n "$s,$((s+9))p" $f', true],
  ['for a in x y; do d=apps/$a/; [ $a = y ] && d=apps/z/; grep "^$d" l.txt | sed "s#^$d##"; done', true],
  [positionalLoop('"a.ts 315 340" "b.ts 130 151"'), true],
  [positionalLoop('"*.ts 315 340"'), false],
  ['IFS=:; ' + positionalLoop('"a.ts 315 340"'), false],
  [positionalLoop('"a.ts 315 340"', 'shift; '), false],
  [positionalLoop('"a.ts 315 340" "b.ts 130 151"', 'echo "=== $1"; '), true],
  ['cd /reports && ' + positionalLoop('"a.ts 315 340"', 'echo "=== $1"; '), true],
  [positionalLoop('"a.ts 315 340"', 'echo "=== $1"; shift; '), false],
  ['ls -la; ' + positionalLoop('"a.ts 315 340"', 'mkdir -p out; '), true],
  [positionalLoop('"a.ts 315 340"', 'command shift; '), false],
  [positionalLoop('"a.ts 315 340"', 'set -- b 1 2; '), false],
  ['cd /reports && grep -n "^alpha\\|^beta" report.txt | head -3; n=$(grep -n "^beta" report.txt | cut -d: -f1); sed -n "$n,$((n+5))p" report.txt', true],
  [positionalLoop(tuples(64)), true],
  [positionalLoop(tuples(65)), false],
  [twoSedLoop(32), true],
  [twoSedLoop(33), false],
  ['cd /reports && for n in 10 20; do end=$((n+40)); awk -v start=$n -v end=$end \'NR>=start && NR<=end\' f.txt | grep -n "row\\|^});" | head -8 | sed "s/^/$n+/"; done', true],
  ['cd /reports && for n in 10 20; do end=$((n+40)); awk -v start=$n -v end=$end \'NR>=start && NR<=end\' f.txt | head -8 | sed "s/^/$n+/"; done', true],
  ['cat report.txt | cut -c1-30; cd /reports && for n in 10 20; do printer $n 2>/dev/null | grep -n "a b" | sed "s/^/$n /"; done', true],
  ['cd /reports && for f in alpha beta; do bash /tmp/report.sh $f; sed -n \'/results:/,$p\' log.txt | grep "^$f" | sed "s/.*$f:\\([0-9]*\\).*/ @\\1/"; done', true],
  ['cd /reports && for f in alpha beta; do read f; sed -n \'/results:/,$p\' log.txt | grep "^$f" | sed "s/^/$f /"; done', false],
  ['cd /reports; d=/tmp/report; sed \'s/a/b/\' input.txt > $d/log.txt; sed -i "s#old#$d/file#" $d/log.txt', true],
  [lookup + 'sed -n "$((n-6)),$((n))p;$((n+46)),$((n+53))p" f', true],
  [lookup + 'sed -i "$((n+3))s/^old$/new/" f', true],
  ['cd /reports && git show HEAD:report.txt > /tmp/report.txt; cd /tmp && grep -n beta report.txt | head -3; ' + lookup + 'sed -n "$n,$((n+20))p" f', true],
  ['k=9a; grep -n "a:\\|b" f.txt | sed "s#$k:##"', true],
  ['k=a; grep -E "a|b|c-d" f.txt | sed "s/^$k://"', true],
  ['for n in 9; do log "^x" "a b" | sed "s/^/$n /"; done', true],
  ['cd /x/y && n=$(grep -n "^a b" f.ts | cut -d: -f1); sed -n "$n,$((n+9))p" f.ts', false],
  ['cd /x/y && n=$(grep -n "^a b" f.ts | cut -d: -f1) && sed -n "$n,$((n+9))p" f.ts', true],
  ['k=9a; for f in a/b-c/d/e/f-g-h.ts; do echo "== $f"; grep -n x $f | sed "s#$k:$f:##"; done', true],
  ['for t in a-b-c-d; do ./t.sh \'/a b:/,$p\' "^x|^ y:|$t.test.ts:[0-9]+" | sed "s/.*$t.test.ts:\\([0-9]*\\).*/ @\\1/"; done', true],
  ['n=$(grep -n x f g | cut -d: -f1); sed -n "${n}p" f', false],
  ['n=$(grep -Hn x f | cut -d: -f1); sed -n "$((n))p" f', false],
  ['read n; sed -n "${n}p" f', false],
] as const) {
  test('#7311: ' + command, () => {
    const result = evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command });
    assert.equal(result.allow, allow, result.reason);
    if (!allow) assert.doesNotMatch(result.reason, /for a numeric address, write/);
  });
}

// a program the shell fills in with something the guard cannot read, or not at all on this line
const REFUSED = [
  `${X}sed -n "/$x/p" f`, `${X}sed -n "/a/,\${x}p" f`, `${X}sed -n "/$x/,/b/p" f`, `${X}sed -n "/\${x}/p" f`, `${X}sed -e "/$x/p" f`, `${X}sed --expression="/$x/p" f`, `${X}sed -n -e "/$x/p" -e 5p f`, `${X}sed -n -e5p -e"/$x/p" f`,
  `${X}sed "s/a/$x/" f`, `${X}sed -n /$x/p f`, `${X}sed -n "$x" f`, `${X}sed -E -n "/$x/p" f`, `${X}sed -n "/a/,/$x/p" f`,
  'sed -n "/a/,/`date`/p" f', 'sed -n "/$(date)/p" f', 'sed "s/a/$(date)/" f', 'sed -n "$(echo 5p)" f', 'sed -n "/a/,/$X/p" f', 'sed -n "/$X/p" f', 'sed "s/a/$B/" f', 'sed -n "${n}p" f', 'sed -n "$n,\\$p" f',
  // set on the line, but not to a plain word, or not before the sed, or built
  "x='5;e date'; sed -n \"${x}p\" f", "x='b/e date #'; sed \"s/a/$x/\" f", "x='a b'; sed \"s/a/$x/\" f", "x='a/'; sed \"s/a/$x/\" f", 'x=$(cat f); sed -n "${x}p" f', 'x=`cat f`; sed -n "${x}p" f', 'x=$1; sed -n "${x}p" f', 'read x; sed -n "${x}p" f',
  'sed -n "${n}p" f; n=5', 'n=5; n=$y; sed -n "${n}p" f', 'n=5; for n in a; do sed -n "${n}p" f; done', 'n=5 sed -n "${n}p" f', 'f() { n=5; }; f; sed -n "${n}p" f', 'n=5; (n=6; sed -n "${n}p" f)', 'echo n=5; sed -n "${n}p" f',
  // R2 on 5ee39613: the text before the sed is cut at the sed's own place, not at the first word sed on the line
  "x=5; echo sed; x='a/e touch z #'; sed -n \"/$x/p\" f", "x=5; ls sed; x='a/e touch z #'; sed -n \"/$x/p\" f", "x=5; cd /tmp/sed; x='a/e touch z #'; sed -n \"/$x/p\" f", "x=5; sed -n 5p f; x='a/e touch z #'; sed -n \"/$x/p\" f", "x=5; echo sed; x='a/e touch z #'; sed \"s/a/$x/\" f",
  "x=5; sed -n 1p f; x='5;e date'; sed -n \"${x}p\" f", "x='a/e touch z #'; echo sed; x=5; sed -n \"/$x/p\" f; x='a/e touch z #'", "n=5; sed -n \"${n}p\" f; n='5;e date'; sed -n \"${n}p\" f",
  // R2 on 602ec652: an assignment behind ||, && or a pipe, or one with an & after it, may not run or runs in a subshell: the name keeps what it had
  'x=1e; true || x=5; sed -n "$x" f', 'x=1e; grep -q q f && x=5; sed -n "$x" f', 'x=1e; x=5 | true; sed -n "$x" f', 'x=1e; echo hi | x=5; sed -n "$x" f', 'x=1e; x=5 & sed -n "$x" f', 'x=1e; false && x=5; sed -n "${x}" f', 'x=1e; { x=5; } | cat; sed -n "$x" f',
  "x='a/e touch z #'; true || x=5; sed -n \"/$x/p\" f", "x='a/e touch z #'; test -f f && x=5; sed -n \"/$x/p\" f", "x='a/e touch z #'; echo | x=5; sed -n \"/$x/p\" f", "x='a/e touch z #'; x=5 & sed -n \"/$x/p\" f",
  // R2 on 11549622: a separator inside quotes, or in a comment, does not end a statement: bash keeps x=1e
  'x=1e; echo "a;x=5;echo"; sed -n " $x" f', "x=1e; echo 'a;x=5'; sed -n \" $x\" f", 'x=1e; echo "a\nx=5\necho"; sed -n " $x" f', 'x=1e; echo hi # a;x=5\nsed -n " $x" f',
  "x='a/e touch z #'; echo \"a;x=5;echo\"; sed -n \"/$x/p\" f", "x='a/e touch z #'; echo 'a;x=5'; sed -n \"/$x/p\" f",
  // the lead's narrower rule on #7311: a quote, a pipe or an ampersand before the sed leaves its program unread, so these stay refused even when they set only plain words
  'echo "a;b"; n=5; sed -n "${n}p" f', 'x=5 && sed -n "$x,\\$p" f', 'x=5 || sed -n "$x,\\$p" f', 'y=1; x=5 && sed -n "${x}p" f', "n='5'; sed -n \"${n}p\" f", 'n="5"; sed -n "${n}p" f', 'n=5; cat f | sed -n "${n}p"', 'n=5; echo hi & sed -n "${n}p" f',
  // R2 on 9ee39462: an option after declare, typeset, local, readonly or export changes what the name is (declare -n makes x another name for y)
  'y=1e; declare -n x=y; sed -n " $x" f', 'y=1e; typeset -n x=y; sed -n " $x" f', 'y=1e; local -n x=y; sed -n " $x" f', 'y=1e; declare -n x=y\nsed -n " $x" f', 'y=1e; export -n x=y; sed -n " $x" f', 'y=1e; readonly -n x=y; sed -n " $x" f', 'y=1e; declare -- x=5; sed -n " $x" f',
  // one name is plain, the other is not
  "a=3; sed -n \"${a},${b}p\" f", "a=3; b='9;e date'; sed -n \"${a},${b}p\" f",
];
// the everyday forms stay: line numbers and a plain word from names the line sets before, and programs with nothing to fill in
const ALLOWED = [
  // (an assignment on its own line)
  'n=5\nsed -n "${n}p" f',
  // (a word sed earlier on the line, set again to a plain word after it)
  "echo sed; n=5; sed -n \"${n}p\" f", "ls sed; n=5; sed -n \"${n}p\" f", "cd /tmp/sed; n=5; sed -n \"${n}p\" f",
  'n=5; sed -n "${n}p" f', 'n=5; sed -n "$n,\\$p" f', 'n=5; sed -n "${n},\\$p" f', 'a=3; b=9; sed -n "${a},${b}p" f', 'a=3 b=9; sed -n "${a},${b}p" f', 'a=3; b=9; sed -n "${a},${b}p" f | head', 'a=3; b=9; sed -n -e "${a}p" -e "${b}p" f',
  'new=bar; sed "s/old/$new/" f', 'new=bar_1.2; sed "s/old/${new}/g" f', 'new=bar-x; sed -e "s/old/$new/" f', 'n=5 ; sed -n "${n}d" f', 'export n=5; sed -n "${n}p" f', 'cd d; n=5; sed -n "${n}p" f',
  'sed -n "5,\\$p" f', 'sed -n "/e/,/b/p" f', 'sed "s/old/new/" f', 'sed -n \'/e/,/$x/p\' f', "sed -n '/e/,/$(date)/p' f", "sed 's/a/$x/' f", "sed -n '5p;${x}p' f", 'sed -n 5p f', 'sed -n "5p" f', 'cd d; echo hi; n=5; sed -n "${n}p" f',
];

test('#7311: a sed program the shell fills in with what the guard cannot read is refused, for every role and shell', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7311: line numbers and a plain word from names the same line sets first, and programs with nothing to fill in, stay allowed', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});

// (my first row said a hand-started session keeps the dangerous-command rules only: wrong for this rule: the sed script reader is no role rule. It judges every
// session, as it always did for a program that is a whole variable (sed -n "$S" f), so the refusal and the allowed forms hold with no role too)
test('#7311: the sed script reader binds a session with no role as it binds a seat', () => {
  assert.equal(ask(`${X}sed -n "/$x/p" f`, null as never), false);
  assert.equal(ask('n=5; sed -n "${n}p" f', null as never), true);
});

test('#7311: many names, many assignments and long programs are judged in linear time', () => {
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(`${Array.from({ length: n }, (_, i) => `v${i}=${i}`).join('; ')}; sed -n "${Array.from({ length: n }, (_, i) => `\${v${i}}p`).join(';')}" f`, 'builder');
    ask(`sed -n "${'$x'.repeat(n)}p" f`, 'builder');
    ask(`n=5; sed -n "${'${n}'.repeat(n)}p" f`, 'builder');
    ask(`${Array.from({ length: n }, () => 'n=5; sed -n "${n}p" f').join('; ')}`, 'builder');
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(200); // (warm)
  const base = Math.min(time(1000), time(1000)), double = Math.min(time(2000), time(2000));
  assert.ok(double < Math.max(base * 4, 500), `1000 -> ${base.toFixed(0)} ms, 2000 -> ${double.toFixed(0)} ms`);
});

test('#7311: a program filled in from names is judged as the grammar only: its e command, written out, is refused (typed, it would be judged as that command)', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ['n=5; sed -n "${n}e date" f', 'n=5; sed "${n}e date" f', 'n=5; sed -n -e "${n}e date" f', 'n=5; sed -n "${n}!e date" f', 'a=1; sed -n "${a}e ls" f']) {
    if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  }
  assert.deepEqual(open, []);
  // typed out, as it always was: the command after e is judged as a typed command, and date is harmless
  for (const role of ROLES) assert.equal(ask("sed -n '5e date' f", role), true, role);
});
