// Claude Code Stop hook (#6866): a checkpoint of the seat's worktree into a hidden git ref (cli/ckpt.ts), so a bad
// reset or a bad edit can be undone with cb ckpt restore. Not wired anywhere by default: docs/ops/maintain.md,
// "Checkpoints", says how to switch it on.
// It runs at every Stop, so it must cost the session nothing: git never runs here. It reads the Stop input, returns at
// once outside a herdr pane or when switched off (CB_CKPT_OFF=1), takes at most one checkpoint per worktree per
// GAP_MS, and starts `node cli/ckpt.ts take` detached with stdio ignored, so the child never holds Claude's pipe
// (#4482). It prints nothing and always exits 0.
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const GAP_MS = 2 * 60_000;
const TAKE = fileURLToPath(new URL('../cli/ckpt.ts', import.meta.url));

/** One Stop. Returns why nothing was started, or 'started'. */
export function run(input, { env = process.env, spawn = nodeSpawn, stateDir = tmpdir(), now = Date.now(), execPath = process.execPath } = {}) {
  const pane = env.HERDR_PANE_ID;
  if (!pane) return 'no pane';
  if (env.CB_CKPT_OFF === '1') return 'off';
  const cwd = input?.cwd;
  if (typeof cwd !== 'string' || !cwd.trim()) return 'no cwd';
  const dir = join(stateDir, 'cb-ckpt');
  const file = join(dir, `${createHash('sha1').update(cwd).digest('hex').slice(0, 16)}.json`);
  try { if (now - JSON.parse(readFileSync(file, 'utf8')).at < GAP_MS) return 'too soon'; } catch {}
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ at: now }));
  // the child names the seat itself (server/db.ts machine() and the pane), so nothing heavy is imported here
  const child = spawn(execPath, [TAKE, 'take', cwd, pane], { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true });
  child.on?.('error', () => {});
  child.unref?.();
  return 'started';
}

let isMain = false;
try { isMain = !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch {}
if (isMain) {
  const quit = () => process.exit(0);
  setTimeout(quit, 1500).unref();
  const parts = [];
  process.stdin.on('data', (d) => parts.push(d));
  process.stdin.on('error', quit);
  process.stdin.on('end', () => {
    try { run(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch {}
    quit();
  });
}
