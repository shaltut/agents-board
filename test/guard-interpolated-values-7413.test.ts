import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

function verdict(command: string, shell: 'bash' | 'powershell') {
  return evaluate({ tool: 'shell', command, role: 'builder', shell, freshShell: true,
    psTool: shell === 'powershell', protectedBranches: ['main'] });
}

const values = {
  assignment: String.raw`$f="$g\$($rel.Replace('/','\'))"`,
  'method argument': '[IO.File]::AppendAllText($out, "$($d.Name)`t$mb`t$($d.LastWriteTimeUtc.ToString(\'yyyy-MM-dd\'))`n")',
  'pipeline output': 'gci | % { "$($_.LineNumber): $($_.Line.Trim().Substring(0,[Math]::Min(200,$_.Line.Trim().Length)))" }',
};
for (const [label, command] of Object.entries(values)) {
  test(`#7413: PowerShell interpolates a value in ${label}`, () => {
    const result = verdict(command, 'powershell');
    assert.equal(result.allow, true, result.reason);
  });
}

test('#7413: Node formats values in a quoted heredoc', () => {
  const result = verdict(["node - <<'EOF'", 'const x = 5;', "console.log(`#${x} P${String(x).replace('P','')}`);", 'EOF'].join('\n'), 'bash');
  assert.equal(result.allow, true, result.reason);
});

test('#7413: computed commands and executable substitutions still get checked', () => {
  for (const command of ['& "$($x)" a', 'Invoke-Expression "$($x)"', 'sh -c "$($x)"']) {
    assert.equal(verdict(command, 'powershell').allow, false, command);
  }
  for (const command of [
    "node - <<'EOF'\nrequire('child_process').execSync(`${process.argv[2]}`);\nEOF",
    'node - <<EOF\nconsole.log("$($program)");\nEOF',
  ]) assert.equal(verdict(command, 'bash').allow, false, command);
});
