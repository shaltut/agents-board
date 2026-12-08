import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const judge = (command: string, caps = 'none', shell = 'powershell') =>
  evaluate({ tool: 'shell', role: 'reviewer', caps, shell, command });

test('#7182: reflection invocation and computed source or type names need merge rights', () => {
  const denied = [
    "[string].GetMethod('ToString').Invoke($null, @())",
    "$t.InvokeMember('Length', $flags, $null, $value, @())",
    "($t.GetMethods() | Where-Object Name -eq 'Trim')[0].Invoke($value, @())",
    "$value.psobject.Methods['Trim'].Invoke()",
    "Add-Type -TypeDefinition ('class ' + 'Example {}')",
    'Add-Type -MemberDefinition $source -Name Example',
    'Add-Type -Path sample.cs',
    "[Activator]::CreateInstance([type]::GetType('System.' + 'String'))",
    "[type]::GetType($name)",
    "[type]('System.' + 'String')",
    'New-Object -TypeName $name',
  ];
  assert.deepEqual(denied.filter(command => judge(command).allow), []);
});

test('#7182: source compilation and computed casts need merge rights even with harmless inputs', () => {
  for (const command of [
    "Add-Type -TypeDefinition 'public class Example {}'",
    "Add-Type -MemberDefinition 'public int Count;' -Name Example",
    "Add-Type 'public class Example {}'",
    "($prefix + 'String') -as [type]", "$name -as [System.Type]",
  ]) assert.equal(judge(command).allow, false, command);
});

test('#7182: compiler providers, compilation methods and assembly instance calls need merge rights', () => {
  const commands = [
    'New-Object Microsoft.CSharp.CSharpCodeProvider',
    "New-Object -TypeName 'Microsoft.VisualBasic.VBCodeProvider'",
    "[System.CodeDom.Compiler.CodeDomProvider]::CreateProvider('CSharp')",
    "[Microsoft.CodeAnalysis.CSharp.Scripting.CSharpScript]::EvaluateAsync('1')",
    "$provider.CompileAssemblyFromSource($options, '')",
    '$provider.CompileAssemblyFromDom($options, $unit)',
    "$provider.CompileAssemblyFromFile($options, 'example.cs')",
    "$assembly.CreateInstance('Example')",
  ];
  assert.deepEqual(commands.filter(command => judge(command).allow), []);
  assert.equal(judge('New-Object Microsoft.CSharp.CSharpCodeProvider', 'merge').allow, true);
  assert.equal(judge("Write-Output 'CSharpCodeProvider.CompileAssemblyFromSource()'").allow, true);
});

test('#7182: New-Object accepts literal generic, array and constructor names', () => {
  const allowed = [
    'New-Object System.Collections.Generic.List[string]',
    'New-Object System.Collections.Generic.Dictionary[string,int]',
    'New-Object System.Collections.ArrayList(,$items)',
    'New-Object Byte[] 16',
    'New-Object PSCredential($u, $p)',
  ];
  assert.deepEqual(allowed.filter(command => !judge(command).allow), []);
  for (const command of ['New-Object List[$itemType]', 'New-Object -ComObject $name']) {
    assert.equal(judge(command).allow, false, command);
  }
});

test('#7204: COM object creation needs merge rights regardless of the ProgID', () => {
  const commands = [
    'New-Object -ComObject Shell.Application',
    "$obj = New-Object -ComObject 'WScript.Shell'",
    'New-Object -Com:Example.Component',
    'New-Object Example.Component -ComObject',
    'New-Object -Strict -ComObject Example.Component',
    'New-Object Example.Component -Strict',
    "[Activator]::CreateInstance([type]::GetTypeFromProgID('Example.Component'))",
  ];
  assert.deepEqual(commands.filter(command => judge(command).allow), []);
  assert.equal(judge(commands[0], 'merge').allow, true);
  assert.equal(judge("Write-Output 'New-Object -ComObject Example.Component'").allow, true);
});

test('#7204: Visual Basic activation and launch methods and Marshal moniker binding need merge rights', () => {
  const methods = [
    "[Microsoft.VisualBasic.Interaction]::CreateObject('Example.Component')",
    "[Microsoft.VisualBasic.Interaction]::GetObject('', 'Example.Component')",
    "[Runtime.InteropServices.Marshal]::GetActiveObject('Example.Component')",
    "[Microsoft.VisualBasic.Interaction]::CallByName($sample, 'Count', 2)",
    "[System.Runtime.InteropServices.Marshal]::BindToMoniker('example:sample')",
    "[Runtime.InteropServices.Marshal]::'BindToMoniker'('example:sample')",
    "[Microsoft.VisualBasic.Interaction]::Shell('')",
  ];
  assert.deepEqual(methods.filter(command => judge(command).allow), []);
  assert.equal(judge(methods[0], 'merge').allow, true);
  assert.equal(judge("[Microsoft.VisualBasic.Interaction]::Choose(1, 'sample')").allow, true);
  assert.equal(judge("Write-Output '[Microsoft.VisualBasic.Interaction]::Shell()'").allow, true);
});

test('#7182: literal type names, assembly loads, reflection inspection and messages stay allowed', () => {
  for (const command of [
    "[string].GetMethods()", "[type]::GetType('System.String')",
    "[Activator]::CreateInstance([System.Text.StringBuilder])",
    "Add-Type -AssemblyName System.Xml", "'System.String' -as [type]",
    'New-Object System.Text.StringBuilder',
    "Write-Output 'Add-Type -TypeDefinition $source'",
  ]) assert.equal(judge(command).allow, true, command);
  assert.equal(judge('Add-Type -TypeDefinition $source', 'merge').allow, true);
  assert.equal(judge("echo 'Add-Type -TypeDefinition $source'", 'none', 'bash').allow, true);
});
