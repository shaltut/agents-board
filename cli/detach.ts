// #5799: a long-lived process (the relay) started from a command an agent runs. agy runs each run_command in a Windows
// job object that kills every process in it when the command ends (KILL_ON_JOB_CLOSE, nothing may leave), and Node's
// detached spawn stays in such a job: libuv never sets CREATE_BREAKAWAY_FROM_JOB. Asking whether the launcher is in a
// job does not tell: every process Node starts sits in libuv's own job, and a herdr pane's shell in herdr's, and both
// let children leave silently. What tells is the new process itself. So on Windows, PowerShell starts it suspended, with
// the flags Node's detached spawn uses, and asks whether it is in a job: in none, it runs (the plain start); still in
// one, it is ended before it runs and started again with CREATE_BREAKAWAY_FROM_JOB; still in one after that (agy's job),
// it is ended and the start refused. When PowerShell gives no answer, Node starts it plainly and says why: unchecked.
import { spawn, spawnSync } from 'node:child_process';

/** One word of a Windows command line, quoted so CreateProcess's parser (MSVCRT rules) reads it back unchanged. */
export function quoteWinArg(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

// The C# PowerShell compiles. Prints "pid <n> plain", "pid <n> breakaway", "refused <why>" or "failed <why>". The command line comes in
// CB_DETACH_COMMAND, read as data and cleared before the start so the new process does not inherit it.
const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CbDetach {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hProcess, hThread; public int pid, tid; }
  [DllImport("kernel32", SetLastError = true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr h, uint c);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  static void Close(PI pi) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
  // CREATE_SUSPENDED | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, hidden: as Node's detached, windowsHide spawn
  static string Try(string cmd, uint more, out PI pi) {
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.flags = 1; si.show = 0;
    if (!CreateProcessW(null, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x4u | 0x8u | 0x200u | more, IntPtr.Zero, null, ref si, out pi))
      return "CreateProcess error " + Marshal.GetLastWin32Error();
    bool inJob;
    if (!IsProcessInJob(pi.hProcess, IntPtr.Zero, out inJob)) { TerminateProcess(pi.hProcess, 1); Close(pi); return "IsProcessInJob error " + Marshal.GetLastWin32Error(); }
    if (inJob) { TerminateProcess(pi.hProcess, 1); Close(pi); return "still in a job"; }
    return null;
  }
  public static string Start(string cmd) {
    PI pi; string why = Try(cmd, 0, out pi);
    string how = "plain";
    // #5846: a first start that failed for another reason (no such program, ...) is no job's doing: said as it is
    if (why != null && why != "still in a job") return "failed " + why;
    if (why == "still in a job") { why = Try(cmd, 0x01000000u, out pi); how = "breakaway"; } // CREATE_BREAKAWAY_FROM_JOB
    if (why != null) return "refused " + why;
    ResumeThread(pi.hThread); Close(pi);
    return "pid " + pi.pid + " " + how;
  }
}
'@
$cmd = $env:CB_DETACH_COMMAND
[Environment]::SetEnvironmentVariable('CB_DETACH_COMMAND', $null)
[CbDetach]::Start($cmd)`;

export type Detached = { pid?: number; how?: 'plain' | 'breakaway'; refused?: string; failed?: string; unchecked?: string };

/** Starts file with args detached, with env, so that a Windows job its launcher is in does not end it (see the top).
 *  refused: nothing was started (a job lets nothing leave). failed: nothing was started, for another reason. unchecked: started plainly, as before #5799, because PowerShell could not answer. */
export function startDetached(file: string, args: string[], env: NodeJS.ProcessEnv): Detached {
  const plain = () => {
    const c = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, env });
    c.unref();
    return c.pid;
  };
  if (process.platform !== 'win32') return { pid: plain(), how: 'plain' };
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT],
    { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...env, CB_DETACH_COMMAND: [file, ...args].map(quoteWinArg).join(' ') } });
  const out = String(r.stdout ?? '').trim().split(/\r?\n/).pop() ?? '';
  const ok = /^pid (\d+) (plain|breakaway)$/.exec(out);
  if (ok) return { pid: Number(ok[1]), how: ok[2] as 'plain' | 'breakaway' };
  if (/^failed /.test(out)) return { failed: `could not start it: ${out.slice(7)}` };
  if (/^refused /.test(out)) return { refused: `this command runs in a Windows job that ends what it starts when the command ends and lets nothing leave it (${out.slice(8)})` };
  const err = r.error as NodeJS.ErrnoException | undefined;
  const cause = err?.code === 'ETIMEDOUT' ? 'PowerShell timed out after 60 s'
    : err ? `PowerShell could not run: ${err.code ?? err.message}`
    : `PowerShell exit ${r.status ?? r.signal}${out ? `, answered "${out.slice(0, 80)}"` : ''}${String(r.stderr ?? '').trim() ? `: ${String(r.stderr).trim().split(/\r?\n/)[0].slice(0, 160)}` : ''}`;
  return { pid: plain(), how: 'plain', unchecked: cause };
}
