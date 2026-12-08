import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// On Windows a leading slash still needs a drive from the caller.
const recordedDirectory = path => typeof path === 'string' && isAbsolute(path)
  && (process.platform !== 'win32' || parse(path).root.length > 1);

// Transcripts contain unrelated tool calls, output and private prose. Only shell tool inputs enter the corpus.
export async function transcriptCommands(hours) {
  const home = homedir(), until = Date.now(), since = until - hours * 3600000;
  const rows = new Map();
  let errors = 0, missingCwd = 0;
  function add(command, cwd, tool) {
    if (typeof command !== 'string') { errors++; return; }
    if (!command.trim()) return;
    if (!recordedDirectory(cwd)) { missingCwd++; return; }
    rows.set(JSON.stringify([command, cwd, tool]), { command, cwd, tool });
  }
  async function read(file, codex) {
    let cwd;
    const stream = createReadStream(file, { encoding: 'utf8' });
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { errors++; continue; }
        const p = row?.payload;
        if (codex && ['session_meta', 'turn_context'].includes(row?.type) && p?.cwd !== undefined)
          cwd = recordedDirectory(p.cwd) ? p.cwd : undefined;
        const time = Date.parse(row?.timestamp);
        if (!(time >= since && time <= until)) continue;
        if (!codex) {
          if (!Array.isArray(row.message?.content)) continue;
          for (const b of row.message.content) {
            if (b?.type === 'tool_use' && (b.name === 'Bash' || b.name === 'PowerShell'))
              add(b.input?.command, row.cwd, b.name);
          }
          continue;
        }
        if (row.type !== 'response_item') continue;
        let args;
        if (p?.type === 'local_shell_call') args = p.action;
        else if (p?.type === 'function_call' && /^(?:functions\.)?(?:exec_command|shell_command|shell)$/.test(p.name)) {
          try { args = JSON.parse(p.arguments); } catch { errors++; continue; }
        } else continue;
        const raw = args?.cmd ?? args?.command;
        const workdir = args?.workdir ?? args?.working_directory;
        if (workdir != null && typeof workdir !== 'string') { errors++; continue; }
        let folder = cwd;
        if (workdir != null) {
          if (recordedDirectory(workdir)) folder = workdir;
          else if (workdir && cwd && !parse(workdir).root) folder = resolve(cwd, workdir);
          else folder = undefined;
        }
        let command = raw;
        if (Array.isArray(raw)) {
          // A legacy shell call records the interpreter argv. The script follows -c/-Command.
          const i = raw.findIndex((v, i) => i > 0 && /^(?:-[a-z]*c|-command)$/i.test(v));
          if (i < 0) { errors++; continue; }
          command = raw[i + 1];
        }
        add(command, folder, 'Codex');
      }
    } finally { stream.destroy(); }
  }
  async function walk(dir, codex, root = false) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (e) { if (!root || e.code !== 'ENOENT') errors++; return; }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path, codex);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { if ((await stat(path)).mtimeMs >= since) await read(path, codex); }
        catch { errors++; } // Filesystem errors can contain private paths.
      }
    }
  }
  await walk(join(home, '.claude', 'projects'), false, true);
  await walk(join(home, '.codex', 'sessions'), true, true);
  return { rows: rows.values(), errors, missingCwd };
}
