// #7234 (found by B8, confirmed by R2): in a fresh shell (#6946) a command-position variable the line never binds ($EDITOR) is the seat's own environment, and
// echo "$s" piped into source on stdin is read as that. A name the SAME call binds from input (read, mapfile, a command substitution, a loop, printf -v) is
// not: its value is unknown, and handed to source it is program text the guard cannot read. Refused in a fresh shell and a kept one, for source, dot,
// /proc/self/fd/0 and a here-string, as the sh consumer already is; the unbound fresh allowance of #6946 stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const verdict = (command: string, shell: string | undefined, freshShell: boolean, role = 'builder') => evaluate({ tool: 'shell', shell, role, command, freshShell }).allow;
const SHELLS = ['bash', undefined] as const;

const BOUND_THEN_SOURCE = [
  'read s; echo "$s" | source /dev/stdin', 'read s; echo "$s" | . /dev/stdin', 'read s; echo "$s" | source /proc/self/fd/0', 'read -r s; echo "$s" | source /dev/stdin', 'IFS= read -r s; echo "$s" | source /dev/stdin',
  'read s; printf "%s" "$s" | source /dev/stdin', "read s; printf '%s\\n' \"$s\" | . /dev/stdin", 'read s; echo $s | source /dev/stdin', 'read s; echo ${s} | source /dev/stdin', 'read s; echo "${s}" | . /proc/self/fd/0',
  's=$(cat in.txt); echo "$s" | source /dev/stdin', 's=$(cat in.txt); echo "$s" | . /dev/stdin', 's=`cat in.txt`; echo "$s" | source /dev/stdin', 's="$(cat in.txt)"; echo "$s" | source /proc/self/fd/0',
  'mapfile s; echo "${s[@]}" | source /dev/stdin', 'mapfile -t s < in.txt; echo "${s[0]}" | source /dev/stdin', 'readarray s; echo "${s[*]}" | . /dev/stdin', 'declare s; read s; echo "$s" | source /dev/stdin', 'local s; read s; echo "$s" | source /dev/stdin',
  'for s in a b; do echo "$s" | source /dev/stdin; done', 'select s in a b; do echo "$s" | . /dev/stdin; done', 'printf -v s "%s" x; echo "$s" | source /dev/stdin', 'read s; source /dev/stdin <<< "$s"', 'read s; . /dev/stdin <<< "$s"',
  'read s; echo "$s" | sh', 'read s; echo "$s" | bash', 's=$(cat in.txt); echo "$s" | sh', 'read s; source <(echo "$s")', 's=$(cat in.txt); source <(echo "$s")', 'read a b; echo "$b" | source /dev/stdin', 'read s; echo "x $s" | source /dev/stdin',
];
const UNBOUND = ['echo "$s" | source /dev/stdin', 'echo "$s" | . /dev/stdin', 'printf %s "$s" | source /dev/stdin', 'source <(echo "$s")', '. <(echo "$s")'];
const HARMLESS = [
  'read s; echo "$s"', 'read s; echo "$s" > out.txt', 'read s; echo "$s" | cat', 'read s; test -n "$s" && echo ok', 'read s; echo "$s" | wc -c', 's=$(cat in.txt); echo "$s" | grep x', 'read s; echo ls | source /dev/stdin',
  'echo "ls" | source /dev/stdin', 'echo ls | sh', 'cat /dev/stdin', 'read s; printf %s "$s" | sha256sum', 'for s in a b; do echo "$s"; done', 'mapfile s < in.txt; echo "${s[0]}"',
];

test('#7234: a name the call binds from input, piped into source on stdin, is refused in a fresh shell and in a kept one', () => {
  for (const shell of SHELLS) for (const fresh of [true, false]) for (const c of BOUND_THEN_SOURCE) assert.equal(verdict(c, shell, fresh), false, `${shell}/fresh=${fresh}: ${c}`);
});

test('#7234: ... for every role that can run a shell', () => {
  for (const role of ['builder', 'reviewer', 'lead', 'architect']) for (const c of BOUND_THEN_SOURCE.slice(0, 12)) assert.equal(verdict(c, 'bash', true, role), false, `${role}: ${c}`);
});

test('#7234: a variable the line never binds is the seat\'s own in a fresh shell (#6946), and no longer in a kept one', () => {
  for (const shell of SHELLS) {
    for (const c of UNBOUND) {
      assert.equal(verdict(c, shell, true), true, `${shell}/fresh: ${c}`);
      assert.equal(verdict(c, shell, false), false, `${shell}/kept: ${c}`);
    }
  }
});

test('#7234: text that only reads, prints or pipes to a harmless consumer stays allowed', () => {
  for (const shell of SHELLS) for (const fresh of [true, false]) for (const c of HARMLESS) assert.equal(verdict(c, shell, fresh), true, `${shell}/fresh=${fresh}: ${c}`);
});

test('#7009: counting the printed result of a Node expression is allowed', () => {
  assert.equal(verdict(`F=$(node -e 'x' < f); echo "$F" | wc -w`, 'bash', true), true);
});

test('#7009: a substitution program cannot consume unrelated shell statements', () => {
  const assignment = "F=$(cb help | node -e 'x'); ";
  for (const tail of ['echo "$F" | wc -w; cb run guard --files $F 2>&1 | tail -3',
    'echo "$F" | wc -w; echo ok', 'echo "$F" | head -1', 'echo "$F" | grep x']) {
    assert.equal(verdict(assignment + tail, 'bash', true), true, tail);
  }
  for (const prefix of ['cd /x/r && ', 'cd /x/r; ']) {
    assert.equal(verdict(prefix + assignment + 'echo "$F" | wc -w', 'bash', true), true, prefix);
  }
  const loop = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true,
    command: "cd /tmp/w/app && for v in fix nofix; do if [ $v = nofix ]; then cp src/a.ts /tmp/w/a-fix.ts; git -C ../.. show origin/main:src/a.ts > src/a.ts; fi; nice -n 10 node --import tsx --test --test-concurrency=1 --test-reporter=spec tests/x.test.ts > /tmp/w/out-$v.txt 2>&1; echo \"$v exit $?\"; grep -E \"pass|fail\" /tmp/w/out-$v.txt | head -8; done; cp /tmp/w/a-fix.ts src/a.ts; grep -c word src/a.ts" } as never);
  assert.equal(loop.allow, true, loop.reason);
});

for (const loop of ['for i in a b; do echo "$i"; done', 'while read i; do echo "$i"; done < f']) {
  test(`#7009: a completed Node command leaves the following report loop alone (${loop})`, () => {
    assert.equal(verdict('node a.mjs; ' + loop, 'bash', true), true);
    assert.equal(verdict('cd /x/r && node a.mjs; ' + loop, 'bash', true), true);
  });
}

test('#7009: program arguments, input and later shell consumers retain their checks', () => {
  for (const consumer of ['echo "$i" | sh', 'bash -c "$i"']) {
    assert.equal(verdict('node a.mjs; while read i; do ' + consumer + '; done < f', 'bash', true), false, consumer);
  }
  const assignment = "F=$(node -e 'x' < f); ";
  for (const tail of ['echo "$F" | sh', 'eval "$F"', 'bash -c "$F"']) {
    assert.equal(verdict(assignment + tail, 'bash', true), false, tail);
  }
  for (const line of [
    `F=$(node -e 'eval(process.argv[1])' "$X"); echo "$F" | head -1`,
    "F=$(node -e 'x' < .env); echo ok",
    "F=$(node <<'END'\nx\nEND\n); eval \"$F\"",
    "F=$(node -e 'x)\ny'); eval \"$F\"",
  ]) assert.equal(verdict(line, 'bash', true), false, line);
});

for (const output of ['| tail -3', '| cut -c1-150', '2>&1 | tail -3', '> o.txt']) {
  test(`#7009: redirecting report output leaves the following loop independent (${output})`, () => {
    assert.equal(verdict('node a.mjs ' + output + '; for i in a b; do echo "$i"; done', 'bash', true), true);
  });
}

for (const command of [
  `node a.mjs | grep '^x'; for t in x y; do echo "$t ok" || echo "$t no"; done`,
  `node a.mjs; node b.mjs | grep '^x'; for t in a b; do echo "$t"; done`,
  `node a.mjs | sed 's/^/ /'; node b.mjs | grep '^x'; for t in a b; do echo "$t"; done`,
  'for t in a b; do echo "$t"; done; node c.mjs "x y"',
  'cd /tmp/w && node a.mjs; rm -f out.txt; for k in long short; do timeout 40 node /tmp/s/b.mjs $k || echo "$k TIMEOUT $?" >> out.txt; done; echo done',
  'for k in a b; do echo "$k"; done; timeout 60 node /tmp/s/probe.mjs',
  'for t in x y; do node d.mjs $t || echo "$t exit $?"; done; node d.mjs',
  'node d.mjs; for t in x y; do node e.mjs $t || echo "$t exit $?"; done',
  'for t in x y; do timeout 9 node d.mjs $t || echo "$t exit $?" >> o.txt; done; timeout 9 node d.mjs',
  'for t in x; do echo "$t exit $?"; done; (cd "a b"); timeout 9 node d.mjs',
  `node '^x'; for t in x; do [ "$t ok" ] && echo "$t no"; done`,
  `node d.mjs | grep '^x'; for t in x y; do [ "$t" = "$u" ] && echo "$t ok" || echo "$t no"; done`,
  `for t in x; do echo "$t exit $?"; done; (cd "a b"); timeout 9 node d.mjs "9 x $(grep 'y ' f.txt)"`,
  'for t in x; do node "$t exit $?" f.txt; done; timeout 9 node d.mjs',
  "cd /tmp/za-1000/s/12345/zb && sed -i -e 's#^  `for t in zc zd; do echo \"$t ze\"; done; node zf.mjs`,#  `for t in zc zd; do node zf.mjs $t || echo \"$t ze $?\"; done; node zf.mjs`,#' -e 's#^  `node zf.mjs; for t in zc zd; do echo \"$t ze\"; done`,#  `node zf.mjs; for t in zc zd; do node e.mjs $t || echo \"$t ze $?\"; done`,#' -e 's#^  `node zf.mjs; echo \"$t ze\"`,#  `node zf.mjs; echo \"$t ze $?\"`,#' -e 's#^  `echo \"$t ze\"; node zf.mjs`,#  `for t in zc zd; do node zf.mjs $t || echo \"$t ze $?\"; done`,#' zg604n.mjs && nice -n 19 node zg604n.mjs | head -4",
  "S=/tmp/s && cat > $S/r.txt <<'EOF'\nA grep -q env \"$f\"\nEOF\nnode $S/p.mjs $S/r.txt | cut -c1-80; for f in $S/gc_*; do cb run guard --files $(cat \"$f\") 2>&1 | tail -1; done",
  "cd /x/r && git show b1:k/c.mjs | grep -n \"HINT\" ; S=/tmp/s; for p in \"w1 b1\" \"w2 b2\"; do set -- $p; (cd $S/$1 && git checkout -q --detach $(git -C /x/r rev-parse $2)); done; cd $S && for f in p1 p2; do a=$(node $f.mjs $PWD/w0 2>&1 | md5sum); b=$(node $f.mjs $PWD/w1 2>&1 | md5sum); [ \"$a\" = \"$b\" ] && echo \"$f same\" || { echo \"$f DIFF\"; diff <(node $f.mjs $PWD/w0 2>&1) <(node $f.mjs $PWD/w1 2>&1) | head -6; }; done; echo 2; for f in p1 p2; do node $f.mjs $PWD/w2 | grep -E \"^BAD|ALLOWED|REFUSED\" | cut -c1-90; done",
  'for t in x; do node a.mjs "$t rc: $?"; done; timeout 9 node d.mjs',
  "> $S/n.txt <<'EOF'\nnode for t \"$t\")\nEOF",
  "cat > $S/n.txt <<'EOF'\nnode for t \"$t\")",
  'for p in "a b"; do set -- $p; (cd $(git -C /x/y rev-parse $2)); done; for f in q; do a=$(node m.mjs); echo "$f same" || { echo "$f DIFF"; }; done',
  'for d in "wt5 pr5"; do b=$(node x.mjs "$d"); echo "$b"; done',
  'for f in a b; do b=$(timeout 60 node t.mjs "$f"); echo "$b"; done',
  'S=/tmp/s; for p in 5 6; do echo "$p"; done; node $S/probe.mjs',
  'cd /tmp/w && node --test t.test.ts; for k in a b; do echo "$k: $(grep -c x $k.txt)"; done',
]) {
  test(`#7009: report text is separate from the interpreter program in ${command}`, () => {
    for (const role of ['builder', 'lead']) {
      const result = evaluate({ tool: 'shell', shell: 'bash', role, command, freshShell: true });
      assert.equal(result.allow, true, role + ' ' + result.reason);
    }
  });
}

test('#7009: the conservative control retains main’s refusal', () => {
  const command = 'for t in x y; do timeout 9 node d.mjs "$t"; echo "$t exit $?"; done; timeout 9 node d.mjs';
  assert.equal(verdict(command, 'bash', true), false);
});

test('#7009: a PowerShell display pipeline does not supply arguments to a later SSH command', () => {
  const command = String.raw`Get-Content 'C:\t\bu0s0kjr6.output' | ? { $_ -notmatch 'now ALLOWED|^\s*(builder|lead|reviewer|qa) : $|^\s*(thr|refusedOld).*|^}$' } | % { $s=$_.ToString(); $s.Substring(0,[Math]::Min(200,$s.Length)) }
ssh -o BatchMode=yes h 'bash -lc "cd ~/w/x && for r in builder lead; do node relgrp.mjs t-\$r.txt 2>&1 | head -5; done; grep -E \"scripts:\" o.txt"' 2>&1 | % { $s=$_.ToString(); $s.Substring(0,[Math]::Min(200,$s.Length)) }`;
  const r = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, role: 'builder', command, freshShell: true } as never);
  assert.equal(r.allow, true, r.reason);
});

test('#7009: a SQL literal supplies data to a remote database client in a PowerShell loop', () => {
  const command = `$sql = 'drop function if exists f(a, b);'
foreach ($d in 'x','y') { $sql | ssh h "psql -d $d" }`;
  for (const role of ['builder', 'lead']) {
    const r = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, role, command, freshShell: true } as never);
    assert.equal(r.allow, true, r.reason);
  }
});

test('#7009: a quoted display word does not declare a PowerShell function', () => {
  const check = (command: string) => evaluate({ tool: 'shell', shell: 'powershell', psTool: true, role: 'builder', command, freshShell: true } as never).allow;
  const loop = `foreach ($d in 'x','y') { $sql | ssh h "psql -d $d" }`;
  assert.equal(check(loop + "\necho 'give it its own function name'"), true);
  assert.equal(check("$sql | ssh h\necho 'a function name'"), check('$sql | ssh h'));
  assert.equal(check('function Send-Report { param($sql) $sql | ssh h }'), false);
});

for (const display of [
  "cb tell r 'give it its own function name'",
  "cb tell r 'give it its own function name' 2>&1 | Select-Object -First 1",
  "echo 'give it its own function name' | Select-Object -First 1",
  "cb tell r 'it''s its own function name'",
]) {
  test(`#7009: a quoted operand stays data in ${display}`, () => {
    const command = `foreach ($d in 'x','y') { $sql | ssh h "psql -d $d" }\n${display}`;
    const r = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, role: 'builder', command, freshShell: true } as never);
    assert.equal(r.allow, true, r.reason);
  });
}
