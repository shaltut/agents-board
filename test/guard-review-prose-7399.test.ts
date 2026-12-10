import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

const judge = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', freshShell: true, command });
const note = "M='Review: the guard reads ~/.profile now.\n- . ~/.profile is allowed'";

for (const consumer of ['gh pr comment 1 --body', 'gh pr create --title', 'git commit -m', 'cb log 1']) {
  test(`#7399: literal review prose passed to ${consumer}`, () => {
    const result = judge(note + '; ' + consumer + ' "$M"');
    assert.equal(result.allow, true, result.reason);
  });
}

test('#7399: a quoted PR comment body documents the trust command', () => {
  const result = judge("gh pr comment 1 --body-file - <<'EOF'\n- documented as refused: cb {squad,trust}\nEOF");
  assert.equal(result.allow, true, result.reason);
});

test('#7399: later commands, writes and evaluated variables retain their checks', () => {
  const body = "gh pr comment 1 --body-file - <<'EOF'\nreview complete\nEOF";
  for (const command of [
    body + '\ncb squad trust',
    "M='cb squad trust'; $M",
    "M='cb squad trust'; eval \"$M\"",
    'M=~/.profile; echo text > "$M"',
    'M=~/.profile; touch "$M"',
    'cp x ~/.bashrc',
    "bash <<'EOF'\ncp x ~/.bashrc\nEOF",
  ]) assert.equal(judge(command).allow, false);
});

for (const [label, prose] of [
  ['semicolon', 'Review: the read uses ~/.profile; the write is elsewhere.'],
  ['two lines', 'Review: write summary.txt; keep the summary.\n- cat ~/.profile is a read.'],
  ['pipeline', 'Review: tee summary.txt | cat; reading ~/.profile stays allowed.'],
  ['two paths', 'Review: sed -n 1p ~/.bashrc; cat ~/.profile'],
]) {
  test(`#7399: path in a literal PR body, ${label}`, () => {
    const result = judge("M='" + prose + "'; gh pr comment 1 --body \"$M\"");
    assert.equal(result.allow, true, result.reason);
  });
}

for (const role of ['builder', 'reviewer']) {
  const rows = [
    ['logging literal variable names', String.raw`cb log 1 "Part 1 refused: \$a='x','.claude/settings.json' then Remove-Item \$a or Set-Content \$a, with no shell named. Build part 3?" 2>&1 | tail -1`],
    ['logging after a literal comment', "gh pr comment 1 --body-file - <<'EOF'\ncb {squad,trust}\nEOF\ncb log 1 \"R1: cb {squad,trust} is refused on main\""],
  ];
  for (const [label, command] of rows) {
    test(`#7399: ${role}, Bash, ${label}`, () => {
      const result = evaluate({ tool: 'shell', role, shell: 'bash', command });
      assert.equal(result.allow, true, result.reason);
    });
  }
}

for (const role of ['lead', 'builder']) {
  test('#7399: ' + role + ', protected report destinations stay refused', () => {
    const literal = "$js = @'\nconst d=['node_modules','dist','.git'];\nfs.writeFileSync(OUT+'/x.json',JSON.stringify(res));\n'@";
    for (const command of [
      literal + '\nSet-Content .git/config $js\nnode a.js',
      literal.replace("OUT+'/x.json'", "'.git/config'") + '\nSet-Content a.js $js\nnode a.js',
    ]) assert.equal(evaluate({ tool: 'shell', role, shell: 'powershell', psTool: true, freshShell: true, command }).allow, false);
  });
  const rows = [
    ['collecting board output', "$o += cb move 1 next 'Lead: the outage makes cb job log fail for every job.' 2>&1"],
    ['collecting the first output line', "$o += cb move 1 next 'Lead: the outage makes cb job log fail for every job.' 2>&1 | Select-Object -First 1"],
    ['assigning the first output line', "$o = cb move 1 next 'Lead: the outage makes cb job log fail.' | Select-Object -First 1"],
    ['folder exclusion and separate output in a literal here-string', "$js = @'\nif (['node_modules','dist','.git'].includes(e.name)) continue;\nfs.writeFileSync(OUT + '/x.json', JSON.stringify(res));\n'@"],
    ['folder set in literal script text', "$js = @'\nconst skip=new Set(['node_modules','.git','dist']);\nfs.writeFileSync(out,JSON.stringify([...idx]));\n'@;"],
    ['saving a directory-filtering script through WriteAllText', `$js = @'
if(e.isDirectory()){if(['node_modules','dist','.git'].includes(e.name))continue;}
fs.writeFileSync(OUT+'/x.json',JSON.stringify(res));
'@
[IO.File]::WriteAllText("a.js",$js); node a.js`],
    ['saving a folder-list script through Set-Content', `$js = @'
const d=['node_modules','dist','.git'];
fs.writeFileSync(OUT+'/x.json',JSON.stringify(res));
'@
Set-Content a.js $js
node a.js`],
    ['remote settings read', String.raw`ssh h 'zsh -lc "export PATH=\$HOME/.local/bin:\$PATH; grep -c NAME ~/.claude/settings.json"' 2>&1`],
    ['remote redirect to a list file', `ssh h 'bash -lc "cd ~/x && grep a/ list.txt > l3.txt; node a.mjs ~/.claude-board/guard/core.mjs < l3.txt"'`],
  ];
  for (const [label, command] of rows) {
    test(`#7399: ${role}, PowerShell, ${label}`, () => {
      const result = evaluate({ tool: 'shell', role, shell: 'powershell', psTool: true, freshShell: true, command });
      assert.equal(result.allow, true, result.reason);
      if (label.endsWith('through WriteAllText') && role === 'builder') {
        const launch = command.replace('; node a.js', '; Invoke-Item a.js');
        assert.equal(evaluate({ tool: 'shell', role, shell: 'powershell', psTool: true, freshShell: true, command: launch }).allow, false);
      }
    });
  }
}
