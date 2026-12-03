// #5466: on Windows, PowerShell and cmd run bin\cb.cmd through cmd.exe, which keeps only the first line of an argument
// and reads < > | & after an odd " as a redirect, a pipe or a second command. bin\cb.exe (cli/cb-exe.ts) passes the
// caller's command line to node unparsed; cb.cmd, where no cb.exe is built, refuses a line break instead of cutting it.
// Pure: no database. Windows only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { ensureCbExe } from '../cli/cb-exe.ts';

const WIN = process.platform === 'win32';
const skip = WIN ? false : 'cmd.exe and PowerShell are Windows only';
const has = (exe: string) => WIN && spawnSync('where.exe', [exe], { windowsHide: true }).status === 0;
const PWSH = has('pwsh'), PS51 = has('powershell');

/** A copy of the launcher next to a cli/cb.ts that prints what it was given: its arguments and its stdin. */
function layout() {
  const root = mkdtempSync(join(tmpdir(), 'cb-exe-'));
  mkdirSync(join(root, 'bin')); mkdirSync(join(root, 'cli'));
  copyFileSync(resolve('bin/cb-exe.cs'), join(root, 'bin', 'cb-exe.cs'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(root, 'cli', 'cb.ts'), [
    'let stdin = "";',
    'if (process.argv[2] === "stdin") for await (const c of process.stdin) stdin += c;',
    'console.log(JSON.stringify({ argv: process.argv.slice(2), stdin, via: process.env.CB_LAUNCHER ?? null }));',
    'process.exitCode = process.argv[2] === "exit7" ? 7 : 0;',
  ].join('\n'));
  return { root, bin: join(root, 'bin') };
}
const pathWith = (bin: string) => ({ ...process.env, PATH: [bin, process.env.PATH].join(delimiter) });

/** PowerShell running a script given as text (-EncodedCommand: no quoting of ours in between), in dir. */
function ps(exe: string, script: string, dir: string, env: NodeJS.ProcessEnv) {
  const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const lines = (out: string) => out.split(/\r?\n/).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

test('ensureCbExe builds bin\\cb.exe only where bin is on PATH, and again only when its source or package.json is newer', { skip }, () => {
  const { root, bin } = layout();
  const exe = join(bin, 'cb.exe');
  assert.equal(ensureCbExe(bin, process.execPath, { ...process.env, PATH: process.env.PATH }), 'off-path');
  assert.equal(existsSync(exe), false, 'a checkout whose bin is not on PATH (a test run, the runner) gets no exe');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  assert.ok(existsSync(exe));
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh');
  const later = new Date(statSync(exe).mtimeMs + 5_000);
  utimesSync(join(root, 'package.json'), later, later); // a new node pin
  assert.equal(ensureCbExe(bin, 'C:\\no "such" node.exe', pathWith(bin)), 'none', 'a node path C# cannot hold builds nothing');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  const past = new Date(0);
  utimesSync(join(root, 'package.json'), past, past);
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh');
  utimesSync(join(root, 'bin', 'cb-exe.cs'), later, later); // a changed launcher
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  assert.deepEqual(readdirSync(bin).sort(), ['cb-exe.cs', 'cb.exe'], 'no build leftovers');
});

test('ensureCbExe replaces a cb.exe that is running (a long cb runner), and its leftover goes once nothing runs it; a node other than the pinned one is never baked in', { skip }, async () => {
  const { root, bin } = layout();
  const exe = join(bin, 'cb.exe');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  const running = spawn(exe, ['stdin'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }); // waits on its stdin
  const exited = new Promise((ok) => running.on('exit', ok));
  try {
    await new Promise((ok) => setTimeout(ok, 500));
    // a source newer than the exe yet in the past, so the build it causes is newer still (a future time stays newer)
    const newer = new Date(statSync(exe).mtimeMs + 100);
    utimesSync(join(bin, 'cb-exe.cs'), newer, newer);
    assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'a running exe does not make every later call build again');
    assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh');
    assert.equal(readdirSync(bin).filter((f) => /\.old\.exe$/.test(f)).length, 1, 'the running one moved aside');
  } finally {
    running.stdin!.end(); // a failed assert must not leave it waiting on stdin: that kept the whole test run alive
    await exited;
  }
  const newer = new Date(statSync(exe).mtimeMs + 100);
  utimesSync(join(bin, 'cb-exe.cs'), newer, newer);
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  assert.deepEqual(readdirSync(bin).sort(), ['cb-exe.cs', 'cb.exe'], 'the leftover is gone');

  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', volta: { node: '0.0.1' } }));
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'other-node');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin), 'v0.0.1'), 'built', 'the pinned node is');
});

const ARGS = ['log', '1', 'l1\nl2 & echo INJECTED', 'a <b> | c & d', 'say "hi" > o.txt & echo PWNED', 'x"', '& echo INJ8', '', 'tab\tin', 'after'];
// PowerShell's own spelling of those arguments, in single quotes ('' is one ')
const PS_ARGS = ARGS.map((a) => a.includes('\n') ? `"${a.replace(/\n/g, '`n')}"` : `'${a.replace(/'/g, "''")}'`).join(' ');

test('PowerShell 7 through bin\\cb.exe: line breaks, quotes, < > | &, empty and tab arguments arrive whole; nothing redirects or runs; stdin and the exit code pass (#5466)', { skip: skip || (!PWSH && 'no pwsh') }, () => {
  const { root, bin } = layout();
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  const r = ps('pwsh', [
    `cb ${PS_ARGS}`,
    '"multi`nline ü" | cb stdin',
    'cb exit7; "exit=$LASTEXITCODE"',
    '(Get-Command cb).Source',
  ].join('\n'), root, pathWith(bin));
  const [args, stdin] = lines(r.out);
  assert.deepEqual(args?.argv, ARGS, r.out + r.err);
  assert.equal(args.via, 'exe');
  assert.equal(stdin.stdin.replace(/\r?\n$/, ''), 'multi\nline ü');
  assert.match(r.out, /exit=7/);
  assert.match(r.out, /cb\.exe/i, 'PowerShell picks cb.exe');
  assert.doesNotMatch(r.out, /^(INJECTED|PWNED|INJ8)/m, 'no echo ran');
  assert.equal(existsSync(join(root, 'o.txt')), false);
});

test('Windows PowerShell 5.1 through bin\\cb.exe: line breaks and < > | & arrive whole, nothing redirects (#5466)', { skip: skip || (!PS51 && 'no powershell') }, () => {
  const { root, bin } = layout();
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  // 5.1 drops a double quote inside an argument for every program it runs: that is PowerShell's, so none here
  const want = ['log', '1', 'l1\nl2 & echo INJECTED', 'a <b> | c & d > o.txt'];
  const r = ps('powershell', `cb log 1 "l1\`nl2 & echo INJECTED" 'a <b> | c & d > o.txt'`, root, pathWith(bin));
  assert.deepEqual(lines(r.out)[0]?.argv, want, r.out + r.err);
  assert.doesNotMatch(r.out, /^INJECTED/m);
  assert.equal(existsSync(join(root, 'o.txt')), false);
});

test('bin\\cb.cmd, where no cb.exe is built, refuses a line break instead of sending the first line; the text after it never runs as a command (#5466)', { skip: skip || (!PWSH && 'no pwsh') }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-cmd-'));
  const inj = join(dir, 'inj.txt');
  const cmd = resolve('bin/cb.cmd');
  const r = ps('pwsh', `& '${cmd}' help "first line\`necho INJECTED> ${inj}"`, dir, process.env);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /line break/);
  assert.match(r.err, /-b -/, 'says how to send it');
  assert.equal(r.out.trim(), '', 'nothing ran: not the manual, not the second line');
  assert.equal(existsSync(inj), false);
  const ok = ps('pwsh', `& '${cmd}' help log`, dir, process.env);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /cb log/);
});

test('bin/cb.exe and its build leftovers are never committed', () => {
  const ignore = readFileSync('.gitignore', 'utf8');
  assert.match(ignore, /^bin\/cb\.exe$/m);
  assert.match(ignore, /^bin\/cb\.\*\.exe$/m);
});
