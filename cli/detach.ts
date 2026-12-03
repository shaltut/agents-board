// #5799: a long-lived process (the relay) started from a command an agent runs. agy runs each run_command in a Windows
// job object that kills every process in it when the command ends, and Node's detached spawn stays in the job (libuv
// never sets CREATE_BREAKAWAY_FROM_JOB, since CreateProcess then fails in a job that forbids it). On Windows, from inside
// a job, this starts the process with CREATE_BREAKAWAY_FROM_JOB through PowerShell (Node has no flag for it). In nested
// jobs that only takes it out of the ones that allow it (Node's own child job does), so the new process is checked while
// still suspended: in no job, it runs; still in one, that job forbids leaving it and may end it with the command, so it is
// ended at once and the start refused. Not in a job (a herdr pane's shell): Node's detached spawn, as before.
import { spawn, spawnSync } from 'node:child_process';

/** One word of a Windows command line, quoted so CreateProcess's parser (MSVCRT rules) reads it back unchanged. */
export function quoteWinArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

// The C# PowerShell compiles. Prints "plain" (not in a job), "pid <n>" (started outside every job), or "refused <why>".
const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CbDetach {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hProcess, hThread; public int pid, tid; }
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32", SetLastError = true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr h, uint c);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  public static string Start(string cmd) {
    bool inJob;
    if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob) || !inJob) return "plain";
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi;
    // CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW; no handles inherited
    if (!CreateProcessW(null, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x4u | 0x200u | 0x01000000u | 0x08000000u, IntPtr.Zero, null, ref si, out pi))
      return "refused CreateProcess error " + Marshal.GetLastWin32Error();
    bool still;
    if (!IsProcessInJob(pi.hProcess, IntPtr.Zero, out still) || still) {
      TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
      return "refused still in a job";
    }
    ResumeThread(pi.hThread); CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    return "pid " + pi.pid;
  }
}
'@
[CbDetach]::Start($env:CB_DETACH_COMMAND)`;

/** Starts file with args detached, with env; from inside a Windows job, outside it, or refused (with why). */
export function startDetached(file: string, args: string[], env: NodeJS.ProcessEnv): { pid?: number; refused?: string } {
  const plain = () => {
    const c = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, env });
    c.unref();
    return { pid: c.pid };
  };
  if (process.platform !== 'win32') return plain();
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT],
    { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...env, CB_DETACH_COMMAND: [file, ...args].map(quoteWinArg).join(' ') } });
  const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop() ?? '';
  const pid = /^pid (\d+)$/.exec(out)?.[1];
  if (pid) return { pid: Number(pid) };
  if (out.startsWith('refused')) return { refused: `this command runs in a Windows job that does not let a process leave it, so whatever it starts may end with the command (${out.slice(8)})` };
  return plain(); // "plain", or PowerShell could not tell: the start as before
}
