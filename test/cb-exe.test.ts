// #5466: on Windows, PowerShell and cmd run bin\cb.cmd through cmd.exe, which keeps only the first line of an argument
// and reads < > | & after an odd " as a redirect, a pipe or a second command. bin\cb.exe (cli/cb-exe.ts) passes the
// caller's command line to node unparsed; cb.cmd, where no cb.exe is built, refuses a line break instead of cutting it.
// Pure: no database. Windows only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { ensureCbExe } from '../cli/cb-exe.ts';
import { neverReleased } from '../cli/release.ts';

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

/** A changed launcher source: what makes cb.exe due again (its content, not a file time). */
const touchSource = (bin: string, n: number | string) => appendFileSync(join(bin, 'cb-exe.cs'), `// ${n}`);
const state = (bin: string) => readFileSync(join(bin, 'cb.exe.state'), 'utf8');

test('ensureCbExe builds bin/cb.exe only where bin is on PATH, and again only when its source, the node or the node pin changes (not a file time)', { skip }, () => {
  const { root, bin } = layout();
  const exe = join(bin, 'cb.exe');
  assert.equal(ensureCbExe(bin, process.execPath, { ...process.env, PATH: process.env.PATH }), 'off-path');
  assert.equal(existsSync(exe), false, 'a checkout whose bin is not on PATH (most test runs, the runner) gets no exe');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  assert.ok(existsSync(exe));
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh');
  const later = new Date(Date.now() + 5_000);
  utimesSync(join(root, 'package.json'), later, later);
  utimesSync(join(bin, 'cb-exe.cs'), later, later);
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh', 'a pull that only touches files rebuilds nothing');
  assert.equal(ensureCbExe(bin, 'C:\\no "such" node.exe', pathWith(bin)), 'none', 'a node path C# cannot hold builds nothing');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', volta: { node: process.version.slice(1) } }));
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'a new node pin');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh');
  touchSource(bin, 1);
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'a changed launcher');
  assert.deepEqual(readdirSync(bin).sort(), ['cb-exe.cs', 'cb.exe', 'cb.exe.state'], 'no build leftovers, no lock');
});

test('a cb.exe that is running (a long cb runner) is never moved: the new build waits as cb.next.exe and a later call swaps it in; a node other than the pinned one is never baked in', { skip }, async () => {
  const { root, bin } = layout();
  const exe = join(bin, 'cb.exe'), next = join(bin, 'cb.next.exe');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  const running = spawn(exe, ['stdin'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }); // waits on its stdin
  const exited = new Promise((ok) => running.on('exit', ok));
  try {
    await new Promise((ok) => setTimeout(ok, 500));
    touchSource(bin, 1);
    assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'pending');
    assert.ok(existsSync(exe) && existsSync(next), 'the old exe stays, the new one is parked');
    assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'pending', 'parked, not built again');
  } finally {
    running.stdin!.end(); // a failed assert must not leave it waiting on stdin: that kept the whole test run alive
    await exited;
  }
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'swapped in once the old one is free');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'fresh');
  assert.deepEqual(readdirSync(bin).sort(), ['cb-exe.cs', 'cb.exe', 'cb.exe.state']);

  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', volta: { node: '0.0.1' } }));
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'other-node');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin), 'v0.0.1'), 'built', 'the pinned node is');
});

test('the swap is one rename: refused (EPERM), the old exe is never moved or deleted; moved aside only when its baked node is gone (PR 397 review 2)', { skip }, () => {
  const { bin } = layout();
  const exe = join(bin, 'cb.exe'), next = join(bin, 'cb.next.exe');
  const calls: string[] = [];
  let refuse = Infinity; // how many more renames onto cb.exe are refused
  const rename = (from: string, to: string) => {
    calls.push(`${basename(from)}>${basename(to)}`);
    if (to === exe && refuse-- > 0) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    renameSync(from, to);
  };
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  const before = readFileSync(exe);
  touchSource(bin, 1);
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin), process.version, rename), 'pending');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin), process.version, rename), 'pending');
  assert.equal(calls.filter((c) => c.startsWith('cb.exe>')).length, 0, 'the old exe was never moved');
  assert.deepEqual(readFileSync(exe), before, 'nor changed');
  assert.ok(existsSync(next));
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'a later call swaps it in');
  assert.equal(existsSync(next), false);
  assert.notDeepEqual(readFileSync(exe), before);

  // an exe whose node is gone fails at once anyway: that one may move aside to make room
  touchSource(bin, 2);
  assert.equal(ensureCbExe(bin, 'C:\\gone\\node.exe', pathWith(bin)), 'built');
  touchSource(bin, 3);
  calls.length = 0; refuse = 1;
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin), process.version, rename), 'built');
  assert.deepEqual(calls.filter((c) => !/^cb\.\d+\.exe>/.test(c)), ['cb.next.exe>cb.exe', `cb.exe>cb.${process.pid}.old.exe`, 'cb.next.exe>cb.exe']);
});

test('cb.exe launched while it is rebuilt always runs (smoke: a sub-ms gap is pinned by the EPERM test above)', { skip, timeout: 180_000 }, async () => {
  const { bin } = layout();
  const exe = join(bin, 'cb.exe');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built');
  // a launch hung on Windows' "could not be started" dialog is killed after 20 s and fails the test, never the run
  const launch = () => new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn(exe, ['ping'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    p.stdout!.on('data', (c) => { out += c; });
    const t = setTimeout(() => p.kill(), 20_000);
    p.on('error', () => { clearTimeout(t); done({ code: -1, out }); });
    p.on('exit', (code) => { clearTimeout(t); done({ code, out }); });
  });
  const runs: Promise<{ code: number | null; out: string }>[] = [];
  for (let round = 1; round <= 8; round++) {
    for (let i = 0; i < 3; i++) runs.push(launch());
    touchSource(bin, round);
    assert.match(ensureCbExe(bin, process.execPath, pathWith(bin)), /^(built|pending)$/);
  }
  for (const r of await Promise.all(runs)) {
    assert.equal(r.code, 0, 'a launch did not run');
    assert.equal(lines(r.out)[0]?.argv?.[0], 'ping');
  }
});

test('a build that cannot happen never breaks cb, is not retried on every call, and is tried again once its cause is fixed', { skip }, () => {
  const { bin } = layout();
  const failed = () => JSON.parse(state(bin)).failed as string | undefined;
  const temp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  const gone = join(bin, 'no-such-temp');
  process.env.TEMP = gone; process.env.TMP = gone; // os.tmpdir() reads these on each call
  try {
    assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'none', 'an unusable TEMP is no crash');
    assert.ok(failed());
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(bin, 'cb.exe.state'), old, old);
    assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'none');
    assert.equal(statSync(join(bin, 'cb.exe.state')).mtimeMs, old.getTime(), 'remembered: not tried again on this call');
  } finally {
    process.env.TEMP = temp.TEMP; process.env.TMP = temp.TMP;
  }
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'TEMP works again: tried at once');
  assert.equal(failed(), undefined);

  writeFileSync(join(bin, 'cb-exe.cs'), 'not C#');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'none', 'a compile error');
  assert.ok(failed());
  assert.ok(existsSync(join(bin, 'cb.exe')), 'the last good exe stays');
  const old = new Date(Date.now() - 6 * 60_000);
  utimesSync(join(bin, 'cb.exe.state'), old, old);
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'none');
  assert.ok(statSync(join(bin, 'cb.exe.state')).mtimeMs > old.getTime(), 'tried again after a few minutes');
});

test('one builder at a time; a dead builder\'s lock and temp exe are cleared, a live one\'s are not; $ in a node path is baked in as written', { skip }, () => {
  const { bin } = layout();
  const lock = join(bin, 'cb.exe.lock');
  writeFileSync(lock, '');
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'none', 'another cb is building');
  assert.equal(existsSync(join(bin, 'cb.exe')), false);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  writeFileSync(join(bin, 'cb.99999999.exe'), 'MZ'); // no such process
  writeFileSync(join(bin, `cb.${process.ppid}.exe`), 'MZ'); // alive: the test runner
  assert.equal(ensureCbExe(bin, process.execPath, pathWith(bin)), 'built', 'a stale lock is taken over');
  assert.deepEqual(readdirSync(bin).sort(), ['cb-exe.cs', `cb.${process.ppid}.exe`, 'cb.exe', 'cb.exe.state']);

  const odd = 'C:\\gone $& $` dir\\node.exe';
  touchSource(bin, 'odd');
  assert.equal(ensureCbExe(bin, odd, pathWith(bin)), 'built');
  const r = spawnSync(join(bin, 'cb.exe'), ['x'], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(odd), r.stderr);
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
  assert.match(ignore, /^bin\/cb\.exe\.state$/m);
  assert.match(ignore, /^bin\/cb\.exe\.lock$/m);
  for (const p of ['bin/cb.exe', 'bin/cb.123.exe', 'bin/cb.123.old.exe', 'bin/cb.next.exe', 'bin/cb.exe.state', 'bin/cb.exe.lock']) assert.ok(neverReleased(p), p);
  assert.equal(neverReleased('bin/cb-exe.cs'), false);
});
