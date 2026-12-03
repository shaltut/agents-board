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
const FAILED_RETRY_MS = 60 * 60_000; // a failed build is tried again after an hour, or at once when what it builds changes
const LOCK_STALE_MS = 2 * 60_000; // longer than csc's own 60 s timeout: a lock this old is a builder that died

type Built = 'off-path' | 'fresh' | 'built' | 'other-node' | 'none';

/** bin\cb.exe made or remade from bin\cb-exe.cs for this node, when bin is on PATH (only there does PowerShell find it,
 *  so a checkout whose bin is not on PATH gets none; a test that puts it there, as test/cli.test.ts does, gets one, which
 *  git ignores) and what it was built from changed: the node path, package.json's node pin or the source (kept in
 *  bin\cb.exe.state; file times are not used, so a pull that only touches them rebuilds nothing). 'other-node' when
 *  this node is not the pinned one (an old cb.exe runs it: it is not baked in again); 'none' when it is not built on
 *  this call: no compiler, another cb building it, or a failed build (remembered, so not retried on every call). Never
 *  throws: cb runs whatever the build does. */
export function ensureCbExe(binDir: string, node: string, env: NodeJS.ProcessEnv = process.env, version = process.version): Built {
  try { return ensure(binDir, node, env, version); } catch { return 'none'; }
}

function ensure(binDir: string, node: string, env: NodeJS.ProcessEnv, version: string): Built {
  const path = Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '';
  if (!path.split(';').some((d) => d && norm(d) === norm(binDir))) return 'off-path';
  const exe = join(binDir, 'cb.exe'), stateFile = join(binDir, 'cb.exe.state'), source = read(join(binDir, 'cb-exe.cs'));
  if (!source) return 'none';
  let pin: unknown;
  try { pin = JSON.parse(read(join(binDir, '..', 'package.json')))?.volta?.node; } catch { /* no package.json: no pin */ }
  const key = createHash('sha256').update(`${node}\0${typeof pin === 'string' ? pin : ''}\0${source}`).digest('hex');
  const state = read(stateFile);
  if (state === `ok ${key}` && existsSync(exe)) return 'fresh';
  if (typeof pin === 'string' && version !== `v${pin}`) return 'other-node';
  if (state === `failed ${key}` && Date.now() - mtime(stateFile) < FAILED_RETRY_MS) return 'none';
  const win = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  const csc = ['Framework64', 'Framework'].map((f) => join(win, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => existsSync(f));
  if (!csc || node.includes('"')) return 'none';

  // one builder at a time: the others run on with what is there
  const lock = join(binDir, 'cb.exe.lock');
  if (!takeLock(lock)) return 'none';
  let tmp = '';
  const tmpExe = join(binDir, `cb.${process.pid}.exe`);
  try {
    // leftovers: old exes moved aside (deleted once nothing runs them) and temp builds of builders that died
    for (const f of readdirSync(binDir)) {
      const m = /^cb\.(\d+)(\.old)?\.exe$/.exec(f);
      if (m && (m[2] || !alive(Number(m[1])))) try { rmSync(join(binDir, f), { force: true }); } catch { /* still running */ }
    }
    tmp = mkdtempSync(join(tmpdir(), 'cb-exe-'));
    const tmpSrc = join(tmp, 'cb-exe.cs');
    writeFileSync(tmpSrc, source.replace('__NODE__', () => node)); // a function: $& or $' in the path is no pattern
    const r = spawnSync(csc, ['-nologo', '-optimize', `-out:${tmpExe}`, tmpSrc], { windowsHide: true, timeout: 60_000 });
    if (r.status !== 0) throw new Error('csc failed');
    moveIn(tmpExe, exe, binDir);
    writeFileSync(stateFile, `ok ${key}`);
    return 'built';
  } catch {
    try { writeFileSync(stateFile, `failed ${key}`); } catch { /* remembered next time, then */ }
    return 'none';
  } finally {
    for (const f of [tmp, tmpExe]) if (f) try { rmSync(f, { recursive: true, force: true }); } catch { /* a later build clears it */ }
    try { rmSync(lock, { force: true }); } catch { /* stale after LOCK_STALE_MS */ }
  }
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

/** The new exe in place with bin\cb.exe never missing: a cb.exe that starts while its path is empty hangs on Windows'
 *  "could not be started" dialog (PR 397 review). One rename replaces the old exe; only a running one refuses that,
 *  and then it is renamed aside and the new one moved in right after: the shortest gap Windows allows. */
function moveIn(tmpExe: string, exe: string, binDir: string) {
  try { renameSync(tmpExe, exe); return; } catch (e) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
  }
  const old = join(binDir, `cb.${process.pid}.old.exe`);
  renameSync(exe, old);
  try { renameSync(tmpExe, exe); } catch (e) { renameSync(old, exe); throw e; }
  try { rmSync(old, { force: true }); } catch { /* still running: a later build removes it */ }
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
