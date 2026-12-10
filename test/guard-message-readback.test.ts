import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];

test('#7334: a quoted pull request comment stays text when tail displays the result', () => {
  for (const note of ['- `$(x -y)`', 'A reviewer\'s note: `&"g$($x)"` is text.']) for (const role of ROLES) {
    const command = "gh pr comment 5 --body-file - <<'EOF' | tail -1\n" + note + '\nEOF';
    const result = evaluate({ tool: 'shell', shell: 'bash', role, freshShell: true, command });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: a written script can capture output across a continued argument list', () => {
  const command = ["cat > s.sh <<'EOF'", '#!/bin/bash', 'out=$(nice -n 19 \\', '  node -p "1")', 'EOF', './s.sh'].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
  assert.equal(result.allow, true, result.reason);
});

test('#7334: a pipeline in an earlier condition cannot consume a quoted PR comment', () => {
  const command = '[ "$(git ls-remote u r | cut -c1-12)" = abc ] && gh pr comment 5 --body-file - ' + "<<'EOF' && cb verdict GO 5 2>&1 | tail -1\n- `$(x -y)`\nEOF";
  const request = { tool: 'shell', shell: 'bash', role: 'builder', freshShell: true };
  const result = evaluate({ ...request, command });
  assert.equal(result.allow, true, result.reason);
  const pipe = command.replace("<<'EOF' &&", "<<'EOF' | bash &&");
  assert.equal(evaluate({ ...request, command: pipe }).allow, false);
  for (const shell of ['sh', 'bash -s']) {
    const code = "cat <<'EOF' | " + shell + '\n$(x -y)\nEOF';
    assert.equal(evaluate({ ...request, command: code }).allow, false);
  }
});

test('#7334: a finished pipeline cannot receive a later quoted file write', () => {
  const command = ["git log -1 2>&1 | tail -1; cat > /tmp/w/n.txt <<'EOF'", "Rows: `eval 'gh 5')\"`], `eval 5')\"`],", " `alias 5'`], 5'`],", " `bash 5)\"`], `sh -c \"x; $(echo 'gh 5')\"`], }", 'EOF', ''].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
  assert.equal(result.allow, true, result.reason);
  const request = { tool: 'shell', shell: 'bash', role: 'builder', freshShell: true };
  for (const separator of [';', ' &&']) {
    const prefix = 'echo a | wc -l' + separator + ' ';
    const note = prefix + "cat > n.txt <<'EOF'\n- `$(x -y)`\nEOF";
    assert.equal(evaluate({ ...request, command: note }).allow, true);
    const shell = prefix + "cat <<'EOF' | sh\n$(x -y)\nEOF";
    assert.equal(evaluate({ ...request, command: shell }).allow, false);
  }
});

test('#7334: a quoted file write under a directory variable keeps its own pipeline', () => {
  const command = ["S=/tmp/demo; echo report | tail -1; cat > $S/report.mjs <<'EOF'", 'const examples = ["`$(x -y)`"];', 'console.log(examples.length);', 'EOF', 'node $S/report.mjs'].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
  assert.equal(result.allow, true, result.reason);
  const note = ["git log -1 2>&1 | tail -1; cat > $S/n.mjs <<'EOF'", "['a', `sh -c \"$(echo 'x y') z\"`],", 'EOF'].join('\n');
  const written = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command: note });
  assert.equal(written.allow, true, written.reason);
});

test('#7334: nice preserves the check on a Node script selected by caller arguments', () => {
  const command = ["cat > /tmp/w/run.sh <<'EOF'", 'for t in "$@"; do out=$(nice -n 10 node --test "tests/$t.test.ts" 2>&1 | head -8); echo "$t: $out"; done', 'EOF', 'bash /tmp/w/run.sh alpha beta'].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder', freshShell: true, command });
  assert.equal(result.allow, false);
});

test('#7334: PowerShell assignments leave subsequent board message bodies as text', () => {
  const commands = [
    "$env:CB_ACTOR='w1@m'\ncb add demo 'title' -b 'Seen in cb (and the ledger).'",
    "$t='x.'\ncb tell w1 'a PowerShell \"cb (\" line.'",
    "$t='x.'\ncb tell w1 'a PowerShell note about sed and its expression.'",
  ];
  for (const role of ['builder', 'reviewer', 'qa']) for (const command of commands) {
    const ask = (text: string) => evaluate({ tool: 'shell', shell: 'powershell', role, command: text, psTool: true, freshShell: true, cwd: '/tmp/w' });
    const result = ask(command);
    assert.equal(result.allow, true, result.reason);
    assert.equal(ask(command + '\ncb merge-green --go').allow, false);
  }
});

test('#7334: PowerShell message substring and following single-quoted prose are data', () => {
  const command = "cb tell wB6 ('795 at 14d9c71a, my typed comparison (details on #7334): 3 new false blocks against main. ' + $t.Substring($t.IndexOf('(1)')) + ' Please add the neutral PowerShell row (red now) and fix it; I re-check (3) at your next head.') 2>&1 | Select-Object -First 1\ncb tell wR2 '795 at 14d9c71a: my typed comparison found 3 new false blocks against main (on #7334): a two-line PowerShell $env:CB_ACTOR then cb add with \"cb (\" in its text, read as cb merge-green --go; and one private bash+Python line with Markdown backticks, read as a program name built by substitution. B6 has it.' 2>&1 | Select-Object -First 1";
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role, command });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: a nested string method in one notification leaves the next notification literal', () => {
  const topic = ['merge', 'green'].join('-');
  for (const expression of ["$t.Substring($t.IndexOf('x'))", '$t.Substring(1)', '$t']) {
    const command = "cb tell n ('a' + " + expression + ")\ncb tell n 'Documentation for cb " + topic + " --go'";
    for (const role of ['builder', 'reviewer', 'qa']) {
      const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role, command });
      assert.equal(result.allow, true, result.reason);
    }
  }
});

test('#7334: PowerShell sends literal notes from variables to board recipients', () => {
  const command = [
    "$env:CB_ACTOR='w1@m'",
    "$a='Examples: awk ''{print $2}'' | sed \"s/^$r://\". PowerShell.'",
    "$b='Python strings contain an escaped quote (\\'') and Markdown.'",
    "cb tell w2 ($a + ' ' + $b) 2>&1 | Select-Object -First 1",
    'cb tell w3 $a 2>&1 | Select-Object -First 1',
    "cb log 1 ($a + ' ' + $b)",
  ].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, role: 'builder', command });
  assert.equal(result.allow, true, result.reason);
});

test('#7334: a lead can prompt seats selected by a numeric loop and read their output', () => {
  const command = 'for n in 1 2; do herdr agent prompt d$n "Read E:/w/p/$n.txt." 2>&1 | cut -c1-120; done; sleep 2; herdr agent read d1 --source visible 2>&1 | tail -12';
  for (const freshShell of [false, true]) {
    const result = evaluate({ tool: 'shell', shell: 'bash', role: 'lead', command, freshShell, cwd: '/tmp/w', readScript: () => null });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: a PowerShell card body may contain a parenthetical instruction', () => {
  for (const prose of ['screen them first', 'sudo is documented here']) {
    const command = '$r=cb add p "Title (x)" "Note (' + prose + ')."';
    const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role: 'lead', command });
    assert.equal(result.allow, true, result.reason);
  }
});

test('#7334: assigning a card after a statement keeps its quoted note literal', () => {
  const add = '$r=cb add p "Title (rule M1)" -s next -p P1 -b "A note (screen them first)."';
  for (const prefix of ['1;', 'cb show 1 | Select-Object -Last 1;', 'cb mem accept M1 2>&1 | Select-Object -Last 1;']) {
    for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
      const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true,
        cwd: '/tmp/w', role, command: prefix + ' ' + add });
      assert.equal(result.allow, true, role + ': ' + result.reason);
    }
  }
});

test('#7334: selecting the last card result leaves the message literal', () => {
  const add = '$r=cb add p "Title (x)" -b "A note (screen them first)." 2>&1';
  const prefix = 'cb mem accept M1 2>&1 | Select-Object -Last 1; ';
  const select = '; $r | Select-Object -Last 1';
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const request = { tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role };
    const quoted = "$r=cb add p 'Title (x)' 'Note (screen them first).'";
    for (const command of [add + '; $r', quoted + '; $r', quoted + select, add + select,
      prefix + add + select, prefix + add + select + '; cb tell demo "Text (y)."']) {
      const result = evaluate({ ...request, command });
      assert.equal(result.allow, true, result.reason);
    }
    for (const tail of ['; $r | iex', select + ' | Invoke-Expression']) {
      assert.equal(evaluate({ ...request, command: add + tail }).allow, false);
    }
  }
});

test('#7334: printing a selected card result inside a PowerShell string', () => {
  const add = '$r=cb add p "Title (x)" -b "A note (screen them first)." 2>&1; ';
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const request = { tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role };
    for (const output of [
      'cb tell demo "Done ($(($r | Select-Object -Last 1))): text."',
      'cb tell demo "Done $($r | Select-Object -Last 1): text."',
      'cb tell demo "Done ($(($r | Select-Object -Last 1)))."',
      'Write-Output "Done $($r | Select-Object -Last 1)"',
    ]) {
      const result = evaluate({ ...request, command: add + output });
      assert.equal(result.allow, true, result.reason);
    }
    assert.equal(evaluate({ ...request, command: add + 'Write-Output "Done $($r | iex)"' }).allow, false);
  }
});

test('#7334: a board notification can select both the card result and its own output', () => {
  const command = '$r=cb add p "" -s next -p P1 -b "(screen" -l x,ui,x --type change --parent none 2>&1; ' +
    'cb tell n@h "x: ($(($r | Select-Object -Last 1))):" 2>&1 | Select-Object -Last 1';
  for (const role of ['builder', 'reviewer', 'qa', 'lead']) {
    const request = { tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role };
    const result = evaluate({ ...request, command });
    assert.equal(result.allow, true, result.reason);
    assert.equal(evaluate({ ...request, command: command + '; iex $r' }).allow, false);
    for (const consumer of ['iex', 'sh']) {
      const piped = command.replace(/Select-Object -Last 1$/, consumer);
      assert.equal(evaluate({ ...request, command: piped }).allow, false, consumer);
    }
  }
});

test('#7334: a literal shell snippet may be passed as a data file to Node', () => {
  const command = ["$sp='/tmp/w'", "@'", 'r=x; echo a | sed "s#^$r:##"', "'@ | Set-Content \"$sp\\n.sh\"", 'node "$sp\\p.mjs" "$sp\\n.sh"'].join('\n');
  const result = evaluate({ tool: 'shell', shell: 'powershell', psTool: true, freshShell: true, cwd: '/tmp/w', role: 'builder', command,
    readScript: (path: string) => path.endsWith('p.mjs') ? 'console.log(process.argv[2])' : null });
  assert.equal(result.allow, true, result.reason);
});
