// #5466: on Windows, PowerShell and cmd run bin\cb.cmd through cmd.exe. cmd.exe keeps only the first line of an
// argument (silently: a cb bug -b body lost all but its first line) and reads < > | & after an odd " as a redirect, a
// pipe or a second command before cb ever runs. bin\cb.exe (bin/cb-exe.cs) passes the caller's command line to node
// unparsed, and PowerShell and cmd pick it before cb.cmd. It is built here, with the C# compiler of the .NET Framework
// every Windows 10 and 11 has: no new dependency, nothing committed but its source, and no script for PowerShell's
// AllSigned policy to refuse (a bin/cb.ps1 was, in PR 274).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mtime = (f: string) => { try { return statSync(f).mtimeMs; } catch { return -1; } };
const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const read = (f: string) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

const FAILED_RETRY_MS = 5 * 60_000; // a failed build is tried again after 5 min, or at once when its key or TEMP changes
const LOCK_STALE_MS = 2 * 60_000; // longer than csc's own 60 s timeout: a lock this old is a builder that died
const BUSY = ['EPERM', 'EACCES', 'EBUSY'];

type Built = 'off-path' | 'fresh' | 'built' | 'pending' | 'other-node' | 'none';
/** bin\cb.exe.state: the key and baked node of the exe in place, of a build parked as cb.next.exe, of a failed build. */
type State = { cur?: string; node?: string; next?: string; nextNode?: string; failed?: string };
type Rename = (from: string, to: string) => void;

/** bin\cb.exe made or remade from bin\cb-exe.cs for this node, when bin is on PATH (only there does PowerShell find it,
 *  so a checkout whose bin is not on PATH gets none; a test that puts it there, as test/cli.test.ts does, gets one, which
 *  git ignores) and what it was built from changed: the node path, package.json's node pin or the source (kept in
 *  bin\cb.exe.state; file times are not used, so a pull that only touches them rebuilds nothing). 'pending' when the
 *  new build waits as bin\cb.next.exe for the old exe to be free (a later call swaps it in). 'other-node' when this
 *  node is not the pinned one (an old cb.exe runs it: it is not baked in again); 'none' when it is not built on this
 *  call: no compiler, another cb building it, or a failed build (remembered for a while, so not retried on every call).
 *  Never throws: cb runs whatever the build does. `rename` is for tests. */
export function ensureCbExe(binDir: string, node: string, env: NodeJS.ProcessEnv = process.env, version = process.version,
  rename: Rename = renameSync): Built {
  try { return ensure(binDir, node, env, version, rename); } catch { return 'none'; }
}

function ensure(binDir: string, node: string, env: NodeJS.ProcessEnv, version: string, rename: Rename): Built {
  const path = Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '';
  if (!path.split(';').some((d) => d && norm(d) === norm(binDir))) return 'off-path';
  const exe = join(binDir, 'cb.exe'), next = join(binDir, 'cb.next.exe'), stateFile = join(binDir, 'cb.exe.state');
  const source = read(join(binDir, 'cb-exe.cs'));
  if (!source) return 'none';
  let pin: unknown, s: State = {};
  try { pin = JSON.parse(read(join(binDir, '..', 'package.json')))?.volta?.node; } catch { /* no package.json: no pin */ }
  try { s = JSON.parse(read(stateFile)) ?? {}; } catch { /* none yet */ }
  const key = createHash('sha256').update(`${node}\0${typeof pin === 'string' ? pin : ''}\0${source}`).digest('hex');
  if (s.cur === key && existsSync(exe)) return 'fresh';
  if (typeof pin === 'string' && version !== `v${pin}`) return 'other-node';
  const parked = s.next === key && existsSync(next);
  // a failure is keyed on what was built and where it was built: a TEMP that works again is tried at once
  const failedAs = `${key} ${tmpdir()}`;
  if (!parked && s.failed === failedAs && Date.now() - mtime(stateFile) < FAILED_RETRY_MS) return 'none';
  const win = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  const csc = ['Framework64', 'Framework'].map((f) => join(win, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => existsSync(f));
  if (!parked && (!csc || node.includes('"'))) return 'none';

  // one builder at a time: the others run on with what is there
  const lock = join(binDir, 'cb.exe.lock');
  if (!takeLock(lock)) return 'none';
  const save = () => writeFileSync(stateFile, JSON.stringify(s));
  try {
    // leftovers: old exes moved aside (deleted once nothing runs them) and temp builds of builders that died
    for (const f of readdirSync(binDir)) {
      const m = /^cb\.(\d+)(\.old)?\.exe$/.exec(f);
      if (m && (m[2] || !alive(Number(m[1])))) try { rmSync(join(binDir, f), { force: true }); } catch { /* still running */ }
    }
    if (!parked) {
      if (!build(csc!, source, node, binDir, next, rename)) {
        s.failed = failedAs;
        try { save(); } catch { /* not remembered, then */ }
        return 'none';
      }
      s = { ...s, next: key, nextNode: node, failed: undefined };
      save();
    }
    return swap(exe, next, binDir, s, rename) ? (save(), 'built') : 'pending';
  } finally {
    try { rmSync(lock, { force: true }); } catch { /* stale after LOCK_STALE_MS */ }
  }
}

/** bin\cb-exe.cs compiled for this node into bin\cb.next.exe; false when it cannot be (no TEMP, a compile error). */
function build(csc: string, source: string, node: string, binDir: string, next: string, rename: Rename) {
  let tmp = '';
  const tmpExe = join(binDir, `cb.${process.pid}.exe`);
  try {
    tmp = mkdtempSync(join(tmpdir(), 'cb-exe-'));
    const tmpSrc = join(tmp, 'cb-exe.cs');
    writeFileSync(tmpSrc, source.replace('__NODE__', () => node)); // a function: $& or $' in the path is no pattern
    const r = spawnSync(csc, ['-nologo', '-optimize', `-out:${tmpExe}`, tmpSrc], { windowsHide: true, timeout: 60_000 });
    if (r.status !== 0) return false;
    rename(tmpExe, next); // nothing runs cb.next.exe: it is replaced whole
    return true;
  } catch {
    return false;
  } finally {
    for (const f of [tmp, tmpExe]) if (f) try { rmSync(f, { recursive: true, force: true }); } catch { /* a later build clears it */ }
  }
}

/** cb.next.exe made bin\cb.exe by one rename, so the path is never empty: a cb.exe that starts while it is hangs on
 *  Windows' "could not be started" dialog (PR 397 review). While anything has the old exe open, the rename is refused
 *  and the new one stays parked for a later call; the old exe still works. Only an old exe whose baked node is gone
 *  (it fails at once anyway) is moved aside to make room. True when the new exe is in place (state updated). */
function swap(exe: string, next: string, binDir: string, s: State, rename: Rename) {
  try { rename(next, exe); } catch (e) {
    if (!BUSY.includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    if (!s.node || existsSync(s.node)) return false;
    const old = join(binDir, `cb.${process.pid}.old.exe`);
    try { rename(exe, old); } catch { return false; }
    try { rename(next, exe); } catch (e2) { rename(old, exe); throw e2; }
  }
  Object.assign(s, { cur: s.next, node: s.nextNode, next: undefined, nextNode: undefined });
  return true;
}

/** The lock file made, or a stale one (its builder died) taken over; false while another cb builds. */
function takeLock(lock: string) {
  for (let i = 0; i < 2; i++) {
    try { closeSync(openSync(lock, 'wx')); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i > 0 || Date.now() - mtime(lock) < LOCK_STALE_MS) return false;
      rmSync(lock, { force: true }); // shortcut: two cbs finding one stale lock may both build; harmless, the renames are whole
    }
  }
  return false;
}

/** What cb.ts does first on Windows: drop the launchers' variables (cb's own children must not inherit them), build
 *  bin\cb.exe when it is due, and refuse a command that bin\cb.cmd cut at a line break (CB_CMDLINE is cmd.exe's whole
 *  command line, which still holds what followed). A refusal's text, or null. */
export function windowsLaunch(env: NodeJS.ProcessEnv = process.env, node = process.execPath): string | null {
  if (process.platform !== 'win32') return null;
  const viaExe = env.CB_LAUNCHER === 'exe', line = env.CB_CMDLINE ?? '';
  delete env.CB_LAUNCHER; delete env.CB_CMDLINE;
  const exe = ensureCbExe(fileURLToPath(new URL('../bin', import.meta.url)), node, env);
  if (exe === 'other-node' && viaExe) console.error(`cb: bin\\cb.exe runs node ${process.version}, and package.json now pins another: delete bin\\cb.exe and run cb again to rebuild it for that node`);
  if (!/[\r\n]/.test(line)) return null;
  return 'cb: an argument holds a line break, and cb.cmd (through cmd.exe) would keep only its first line: nothing was sent. '
    + 'Pipe the text in and give "-" in its place: cb log <id> -, -b -, -c -, --why -, --title -, '
    + 'e.g. Get-Content note.md -Raw | cb bug <project> "<title>" -b -'
    + (exe === 'built' ? '. bin\\cb.exe is built now: the same command run again passes the text whole' : '');
}
