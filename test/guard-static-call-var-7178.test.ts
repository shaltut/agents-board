// #7178: a static .NET call with a variable inside its parentheses ([Diagnostics.Process]::GetProcessById($id)) was read, where no shell is
// named, as bash running $id in a subshell: refused as "eval ... a variable the command does not set". A read-only static call is free
// (#7071 did the same for an assigned one); a call that starts or loads something, a chained call and a real variable command stay
// refused. Judged with evaluate(), never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, ...(shell ? { shell } : {}), protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'lead'];
const SHELLS = [undefined, 'bash', 'powershell'] as const;

test('#7178: a read-only static .NET call with a variable in its parentheses is allowed, with or without a shell named', () => {
  const allowed = [
    '[Diagnostics.Process]::GetProcessById($id)', '[Diagnostics.Process]::GetProcessById($id).ProcessName', '[System.Diagnostics.Process]::GetProcessById($pid)',
    '$n = [Diagnostics.Process]::GetProcessById($id).ProcessName', 'echo ([Diagnostics.Process]::GetProcessById($id).Id)',
    '[Environment]::GetEnvironmentVariable($name)', '[Math]::Abs($x)', '[int]::Parse($s)', '[IO.Path]::Combine($a, $b)', '[IO.Path]::GetFileName($p)',
    '[IO.File]::Exists($p)', '[Math]::Max($a, $b)', '[Diagnostics.Process]::GetProcessById( $id )',
    '[Diagnostics.Process]::GetProcessById($id)\necho done', '[Diagnostics.Process]::GetProcessById($id); echo done',
  ];
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, role, shell);
    if (!r.allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c)} :: ${String(r.reason).slice(0, 80)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7178: a call that starts or loads, a chained call, a variable that runs, and a command after the call stay refused (no shell named)', () => {
  const refused = [
    '[Diagnostics.Process]::Start($c)', '$p = [Diagnostics.Process]::Start($c)', '[scriptblock]::Create($s)', '[Reflection.Assembly]::Load($b)',
    '[Activator]::CreateInstance($t)', '[Diagnostics.Process]::GetProcessById($id).Kill()', '[Type]::GetType($n).GetMethod("x").Invoke($null, $a)',
    '[Math]::Abs($x); $cmd', '[Math]::Abs($x)\n$cmd', '[Math]::Abs($x) && $b', '($id)', '& ($id)', 'echo ($id)', 'GetProcessById($id)',
    '[Diagnostics.Process]::GetProcessById($id); $cmd', '[Diagnostics.Process]::GetProcessById($id) | $c',
    '[Diagnostics.Process]::GetProcessById($id)($c)', '[Math]::Abs(($x))', '[Math]::Abs($x', 'x::GetFoo($id)',
  ];
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of [undefined, 'bash'] as const) for (const c of refused) {
    if (ask(c, role, shell).allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c)}`);
  }
  assert.deepEqual(wrong, []);
});
