// #7516 (shape 3b): a python heredoc or -c body that imports os for its harmless attributes (os.name, os.path, os.environ, os.getcwd ...) and prints f-string
// fields was refused as a script that may hand a shell a string ("$X" read as an unset command). os is a reach word only for a process: a body that names
// one (subprocess, os.system, os.popen, os.exec*, os.spawn*, os.posix_spawn, os.fork, pty, getattr, eval ...) is read as before. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const heredoc = (body: string, head = "python3 - <<'EOF'") => `${head}\n${body}\nEOF`;

const allowed = [
  heredoc('import os\nprint(f"{os.name}")'), heredoc('import os\nprint(f"os {os.name} sep {os.sep}")'), heredoc('import os\nt = 1\nf = 2\nprint(f"[{t}]({f}) {os.getcwd()}")'),
  heredoc('import os\nprint(f"path {os.path.join(a, b)} dir {os.getcwd()}")', "python3 <<'EOF'"), heredoc('import os\nimport sys\nprint(f"pid {os.getpid()} args {sys.argv}")'),
  heredoc('import os\nfor n in os.listdir("."):\n    print(f"file {n} size {os.stat(n).st_size}")'), heredoc('import os\nprint(f"{os.cpu_count()}")', "python - <<'EOF'"),
  "python3 -c 'import os; print(f\"{os.name}\")'", "python3 -c 'import os; print(f\"cwd {os.getcwd()} sep {os.sep}\")'",
  // a non-ASCII character in a string or comment (python reads identifiers as NFKC, so only a word that normalizes to a reach word counts)
  heredoc("print(f'- [{t}]({f})' + '…')"), heredoc("out = []\nout.append(f'- [{t}]({f})' + (f' — {h}' if h else ''))"), heredoc("# café\nprint(f'{t} — {h}')"),
];

const refused = [
  // a process function of any kind
  heredoc('import os\nos.system(f"{g} pr merge 5")'), heredoc('import subprocess\nsubprocess.run(f"{s}", shell=True)'), heredoc('import os\nos.popen(f"{s}")'),
  heredoc('import os\nos.execv(f"{s}", [])'), heredoc('import os\nos.spawnl(0, f"{s}")'), heredoc('import os\nos.posix_spawn(f"{s}", [], {})'), heredoc('import os\nif os.fork() == 0:\n    os.execvp(f"{s}", [])'),
  heredoc('import pty\npty.spawn(f"{s}")'), heredoc('import os\nos.system("git push origin main")'), heredoc('import os\nprint(f"{os.name}")\nos.system("git push origin main")'),
  heredoc('import os\ngetattr(os, "sys" + "tem")(f"{s}")'), heredoc('import os\nx = os\nprint(f"{x.name}")'), heredoc('import os\nprint(f"{os.name}")\neval(f"{s}")'),
  heredoc('import os\nprint(f"{os.name}")\nexec(f"{s}")'), heredoc('import os\nprint(f"{os.__dict__}")'), heredoc('import os\nprint(f"{os.path.os}")'),
  heredoc('import os\nprint(f"{os.name}")\n__import__("subprocess").run(f"{s}")'), heredoc('import os\nprint(f"{os.environ}")\nimport ctypes'),
  // os.environ and os.getenv are not plain (the installed guard refuses os.environ: CB_ROLE; lead's parity rule on e9e08948)
  heredoc('import os\nos.environ["X"] = g\nprint(f"{g}")'), heredoc('import os\nprint(f"{os.environ}")'), heredoc('import os\nprint(f"{os.getenv(\'HOME\')}")'), "python3 -c 'import os; os.environ[\"X\"]=g; print(f\"{g}\")'",
  heredoc('import os\nprint(f"{os.name}")\nimportlib.import_module(f"{m}")'),
  "python3 -c 'import os; os.system(f\"{g} pr merge 5\")'", "python3 -c 'import subprocess; subprocess.run(f\"{s}\", shell=True)'",
  "python3 -c 'import os; print(f\"{os.name}\"); os.popen(f\"{s}\")'",
  // a reach word spelled with characters that NFKC turns into ASCII (fullwidth, bold), beside a non-ASCII string
  heredoc('import glob\nprint(f"{t} — {h}")\nglob.ｏｓ.ｓｙｓｔｅｍ(f"{g} pr merge 5")'), heredoc('import glob\nprint("…")\nglob.𝐨𝐬.𝐬𝐲𝐬𝐭𝐞𝐦(f"{g} pr merge 5")'),
  heredoc('print(f"{t} — {h}")\nx = ().＿＿class＿＿'), heredoc('print("…")\nｅｖａｌ(f"{s}")'), heredoc('print("…")\nｓｕｂｐｒｏｃｅｓｓ.run(f"{s}", shell=True)'),
];

test('#7516: a python body that imports os for its harmless attributes and prints f-string fields is data', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${JSON.stringify(c)} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
});

test('#7516: a python body that can start a process, or reaches os any other way, stays read as before', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, []);
});
