// bin\cb.exe, built from this file by cli/cb-exe.ts with the C# compiler every Windows has (#5466).
// PowerShell and cmd run a .cmd file through cmd.exe, which keeps only the first line of an argument and reads
// < > | & after an odd " as a redirect, a pipe or a second command, before cb runs. Both pick an .exe before a .cmd of
// the same name, and this one hands its command line to node as the caller wrote it: node splits it by the same
// rules the caller quoted it with.
using System;
using System.Diagnostics;
using System.IO;

static class CbExe {
  // The node that built this exe, not the PATH's: Volta's node shim cuts arguments at a newline too (#660, bin/cb)
  const string Node = @"__NODE__";

  static int Main() {
    if (!File.Exists(Node)) {
      Console.Error.WriteLine("cb: bin\\cb.exe was built for the node at " + Node + ", which is gone. Delete bin\\cb.exe and run cb again: it is rebuilt for this machine's node.");
      return 1;
    }
    // Skip the program name as Windows reads it: a quoted one ends at the next ", any other at a space or tab
    string line = Environment.CommandLine, rest;
    if (line.StartsWith("\"")) { int q = line.IndexOf('"', 1); rest = q < 0 ? "" : line.Substring(q + 1); }
    else { int i = 0; while (i < line.Length && line[i] != ' ' && line[i] != '\t') i++; rest = line.Substring(i); }
    string script = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, @"..\cli\cb.ts"));
    // Node's compile cache, as bin\cb.cmd sets it
    if (Environment.GetEnvironmentVariable("NODE_COMPILE_CACHE") == null)
      Environment.SetEnvironmentVariable("NODE_COMPILE_CACHE", Path.Combine(Path.GetTempPath(), "cb-node-cache"));
    Environment.SetEnvironmentVariable("CB_LAUNCHER", "exe"); // cb.ts: do not rebuild this exe with the node it runs on
    // Ctrl+C reaches node through the console; this exe waits for it and returns its exit code
    Console.CancelKeyPress += (s, e) => e.Cancel = true;
    var start = new ProcessStartInfo(Node, "\"" + script + "\"" + rest) { UseShellExecute = false };
    using (var p = Process.Start(start)) { p.WaitForExit(); return p.ExitCode; }
  }
}
