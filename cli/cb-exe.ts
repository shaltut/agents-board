// #5466: on Windows, PowerShell and cmd run bin\cb.cmd through cmd.exe. cmd.exe keeps only the first line of an
// argument (silently: a cb bug -b body lost all but its first line) and reads < > | & after an odd " as a redirect, a
// pipe or a second command before cb ever runs. bin\cb.exe (bin/cb-exe.cs) passes the caller's command line to node
// unparsed, and PowerShell and cmd pick it before cb.cmd. It is built here, with the C# compiler of the .NET Framework
// every Windows 10 and 11 has: no new dependency, nothing committed but its source, and no script for PowerShell's
// AllSigned policy to refuse (a bin/cb.ps1 was, in PR 274).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mtime = (f: string) => { try { return statSync(f).mtimeMs; } catch { return -1; } };
const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '').toLowerCase();

/** bin\cb.exe made or remade from bin\cb-exe.cs for this node, when bin is on PATH (only there does PowerShell find it,
 *  so a test checkout or a runner's gets none) and the exe is missing or older than its source or package.json (which
 *  pins node). 'none' when it cannot be built here: no compiler, or a failed build. */
export function ensureCbExe(binDir: string, node: string, env: NodeJS.ProcessEnv = process.env): 'off-path' | 'fresh' | 'built' | 'none' {
  const path = Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '';
  if (!path.split(';').some((d) => d && norm(d) === norm(binDir))) return 'off-path';
  const exe = join(binDir, 'cb.exe'), src = join(binDir, 'cb-exe.cs');
  const built = mtime(exe);
  if (built >= 0 && built >= mtime(src) && built >= mtime(join(binDir, '..', 'package.json'))) return 'fresh';
  const win = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  const csc = ['Framework64', 'Framework'].map((f) => join(win, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => existsSync(f));
  if (!csc || !existsSync(src) || node.includes('"')) return 'none';
  // built beside the exe under its own name, then renamed over it: parallel cb calls never write one file together
  const tmpSrc = join(tmpdir(), `cb-exe-${process.pid}.cs`), tmpExe = join(binDir, `cb.${process.pid}.exe`);
  try {
    writeFileSync(tmpSrc, readFileSync(src, 'utf8').replace('__NODE__', node));
    const r = spawnSync(csc, ['-nologo', '-optimize', `-out:${tmpExe}`, tmpSrc], { windowsHide: true, timeout: 60_000 });
    if (r.status !== 0) return 'none';
    renameSync(tmpExe, exe); // fails while cb.exe runs: the next cb call tries again
    return 'built';
  } catch {
    return 'none';
  } finally {
    rmSync(tmpSrc, { force: true });
    rmSync(tmpExe, { force: true });
  }
}

/** What cb.ts does first on Windows: drop the launchers' variables (cb's own children must not inherit them), build
 *  bin\cb.exe when it is due, and refuse a command that bin\cb.cmd cut at a line break (CB_CMDLINE is cmd.exe's whole
 *  command line, which still holds what followed). A refusal's text, or null. */
export function windowsLaunch(env: NodeJS.ProcessEnv = process.env, node = process.execPath): string | null {
  if (process.platform !== 'win32') return null;
  const viaExe = env.CB_LAUNCHER === 'exe', line = env.CB_CMDLINE ?? '';
  delete env.CB_LAUNCHER; delete env.CB_CMDLINE;
  // under cb.exe this node is the one it was built for: a new node pin is picked up by the next cb.cmd or bin/cb call
  const exe = viaExe ? 'fresh' : ensureCbExe(fileURLToPath(new URL('../bin', import.meta.url)), node, env);
  if (!/[\r\n]/.test(line)) return null;
  return 'cb: an argument holds a line break, and cb.cmd (through cmd.exe) would keep only its first line: nothing was sent. '
    + 'Pipe the text in and give "-" in its place: cb log <id> -, -b -, -c -, --why -, --title -, '
    + 'e.g. Get-Content note.md -Raw | cb bug <project> "<title>" -b -'
    + (exe === 'built' ? '. bin\\cb.exe is built now: the same command run again passes the text whole' : '');
}
