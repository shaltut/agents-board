# #5799: runs one command line inside a new Windows job object that kills every process in it when the job closes, as
# agy's run_command does, waits for it, then closes the job. -Breakaway lets a process in the job start a child outside
# it (JOB_OBJECT_LIMIT_BREAKAWAY_OK); -Silent makes every child leave it (SILENT_BREAKAWAY_OK, as a herdr pane's job and
# libuv's do). agy's own job is KILL_ON_JOB_CLOSE only. Prints the command's exit code. Test-only.
param([Parameter(Mandatory)] [string] $CommandLine, [switch] $Breakaway, [switch] $Silent)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class InJob {
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long a; public long b; public uint LimitFlags; public UIntPtr c; public UIntPtr d; public uint e; public UIntPtr f; public uint g; public uint h; }
  [StructLayout(LayoutKind.Sequential)] struct IOC { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct EXT { public BASIC Basic; public IOC Io; public UIntPtr p, j, pp, jp; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hProcess, hThread; public int pid, tid; }
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, IntPtr n);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT i, int l);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  public static uint Run(string cmd, bool breakaway, bool silent) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    EXT info = new EXT();
    info.Basic.LimitFlags = 0x2000u | (breakaway ? 0x800u : 0u) | (silent ? 0x1000u : 0u); // KILL_ON_JOB_CLOSE, BREAKAWAY_OK, SILENT_BREAKAWAY_OK
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(EXT)))) throw new Exception("SetInformationJobObject " + Marshal.GetLastWin32Error());
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi;
    // CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB (out of this PowerShell's own jobs, into the new one)
    if (!CreateProcessW(null, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x4u | 0x08000000u | 0x01000000u, IntPtr.Zero, null, ref si, out pi)
        && !CreateProcessW(null, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x4u | 0x08000000u, IntPtr.Zero, null, ref si, out pi))
      throw new Exception("CreateProcess " + Marshal.GetLastWin32Error());
    if (!AssignProcessToJobObject(job, pi.hProcess)) throw new Exception("AssignProcessToJobObject " + Marshal.GetLastWin32Error());
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, 120000);
    uint code; GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
    CloseHandle(job); // the tool call ends: every process still in the job is killed
    return code;
  }
}
'@
[InJob]::Run($CommandLine, [bool]$Breakaway, [bool]$Silent)
