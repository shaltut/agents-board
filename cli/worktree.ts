// #5007: safe removal of a git linked worktree on Windows (and elsewhere), usable by read-only seats (reviewer, qa,
// investigator) whose guard blocks Remove-Item / rm. On Windows, pnpm's node_modules/.pnpm layout places NTFS directory
// junctions alphabetically after their targets; git worktree remove deletes the target first, fails on the now-dangling
// junction with "Directory not empty" (exit 255), leaves node_modules and later entries behind, and still unregisters
// the worktree. This command removes ONLY a linked worktree currently registered by git for this repo (never the main
// checkout, an unregistered folder, a symlink, a locked worktree, or one holding cwd), stops any worktree test Postgres
// cluster first, checks no process holds it on Windows before modifying anything, and cleans up leftover files only
// after git itself has unregistered that worktree.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ownTestPg, stopTestPg } from '../db/pg.ts';

export type WorktreeEntry = { path: string; locked: boolean; lockReason?: string; prunable: boolean; bare: boolean };
export type RemoveResult = { removed: string; fallback: boolean; cluster: string | null };
export type RemoveOpts = {
  cwd?: string;
  force?: boolean;
  platform?: NodeJS.Platform;
  stopCluster?: (root: string) => { ok: boolean; message: string };
};

function lstatOrNull(p: string) {
  try { return lstatSync(p); } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
    throw e;
  }
}

export function normPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(p);
  let real = abs;
  try { real = realpathSync.native(abs); } catch {}
  const slash = real.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? slash.toLowerCase() : slash;
}

export function parseWorktrees(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const raw of porcelain.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) {
      if (cur) { entries.push(cur); cur = null; }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice('worktree '.length), locked: false, prunable: false, bare: false };
    } else if (cur) {
      if (line === 'locked' || line.startsWith('locked ')) {
        cur.locked = true;
        const reason = line.slice('locked'.length).trim();
        if (reason) cur.lockReason = reason;
      } else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true;
      else if (line === 'bare') cur.bare = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function listWorktrees(cwd: string): WorktreeEntry[] {
  const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    const why = (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim();
    throw new Error(`not inside a git repository (${why})`);
  }
  return parseWorktrees(r.stdout ?? '');
}

/** Removes a registered linked worktree of the repository at `opts.cwd`, refusing anything else by name. */
export function removeWorktree(targetArg: string, opts: RemoveOpts = {}): RemoveResult {
  if (!targetArg || !targetArg.trim()) throw new Error('usage: cb worktree remove <path> [--force]');
  const cwd = opts.cwd ?? process.cwd();
  const force = !!opts.force;
  const platform = opts.platform ?? process.platform;
  const stopCluster = opts.stopCluster ?? stopTestPg;

  const entries = listWorktrees(cwd);
  if (!entries.length) throw new Error('no git worktrees found for this repository');
  const [main, ...linked] = entries;

  const rawAbs = resolve(cwd, targetArg);
  if (lstatOrNull(rawAbs)?.isSymbolicLink()) {
    throw new Error(`${targetArg} is a symbolic link or junction: refusing to remove it`);
  }

  const targetKey = normPath(rawAbs, platform);
  if (targetKey === normPath(main!.path, platform)) {
    throw new Error(`${targetArg} is the main checkout, not a linked worktree: refusing to remove it`);
  }

  const entry = linked.find((e) => normPath(e.path, platform) === targetKey);
  if (!entry) {
    throw new Error(`${targetArg} is not a registered linked worktree of this repository: refusing to touch it`);
  }

  const cwdKey = normPath(cwd, platform);
  const entryKey = normPath(entry.path, platform);
  if (cwdKey === entryKey || cwdKey.startsWith(`${entryKey}/`)) {
    throw new Error(`your current directory is inside ${entry.path}: move to the main checkout first`);
  }

  if (entry.locked) {
    throw new Error(`${entry.path} is a locked worktree${entry.lockReason ? ` (${entry.lockReason})` : ''}: unlock it with git worktree unlock before removing`);
  }

  const entryStat = lstatOrNull(entry.path);
  if (entryStat?.isSymbolicLink()) {
    throw new Error(`${entry.path} is a symbolic link or junction: refusing to remove it`);
  }
  const onDisk = entryStat !== null;

  if (!force && onDisk) {
    const st = spawnSync('git', ['-C', entry.path, 'status', '--porcelain', '--untracked-files=normal'],
      { cwd, encoding: 'utf8', windowsHide: true });
    if (st.status !== 0) {
      throw new Error(`could not check worktree status for ${entry.path}: ${(st.stderr || st.stdout || `exit ${st.status}`).trim()}`);
    }
    if ((st.stdout ?? '').trim()) {
      throw new Error(`${entry.path} has modified or untracked files: commit or discard them, or pass --force`);
    }
  }

  // Stop any worktree-owned Windows test Postgres cluster before touching files or git registration (#4413, #5007).
  let cluster: string | null = null;
  if (onDisk && existsSync(join(entry.path, '.pgdata', 'PG_VERSION')) && ownTestPg(entry.path, platform)) {
    const stopped = stopCluster(entry.path);
    if (!stopped.ok) {
      throw new Error(`could not stop the test Postgres cluster in ${join(entry.path, '.pgdata')}: ${stopped.message}`);
    }
    cluster = stopped.message;
  }

  // On Windows NTFS, renaming a directory fails with EPERM/EACCES/EBUSY if any process holds a handle or cwd inside it,
  // letting us refuse cleanly before deleting any files or unregistering the worktree.
  if (platform === 'win32' && onDisk) {
    const probe = join(dirname(entry.path), `.cb-wt-check-${process.pid}-${Date.now()}-${basename(entry.path)}`);
    try {
      renameSync(entry.path, probe);
    } catch (e: any) {
      if (e?.code === 'EPERM' || e?.code === 'EACCES' || e?.code === 'EBUSY') {
        throw new Error(`a process still holds a file or directory inside ${entry.path} (${e.code}): stop it and run cb worktree remove again`);
      }
      throw e;
    }
    try {
      renameSync(probe, entry.path);
    } catch (e: any) {
      throw new Error(`could not restore ${probe} to ${entry.path} (${e?.code ?? e?.message})`);
    }
  }

  const rmArgs = ['worktree', 'remove', ...(force ? ['--force'] : []), '--', entry.path];
  const r = spawnSync('git', rmArgs, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && !existsSync(entry.path)) {
    return { removed: entry.path, fallback: false, cluster };
  }

  // Only remove leftover files if git itself accepted the removal and unregistered this exact worktree.
  const stillRegistered = listWorktrees(cwd).slice(1).some((e) => normPath(e.path, platform) === entryKey);
  if (stillRegistered) {
    const why = (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim();
    throw new Error(`git worktree remove failed for ${entry.path}: ${why}`);
  }

  const leftover = lstatOrNull(entry.path);
  if (leftover) {
    if (leftover.isSymbolicLink()) {
      throw new Error(`${entry.path} became a symbolic link or junction: refusing to remove it`);
    }
    try {
      rmSync(entry.path, { recursive: true, force: true });
    } catch (e: any) {
      throw new Error(`git unregistered ${entry.path}, but removing leftover files failed (${e?.code ?? e?.message}): a process may still hold a file inside it`);
    }
    if (lstatOrNull(entry.path)) {
      throw new Error(`git unregistered ${entry.path}, but the folder still exists`);
    }
  }

  return { removed: entry.path, fallback: true, cluster };
}

export function worktreeCmd(args: string[], opts: { force?: boolean; cwd?: string } = {}): { out: string; json: RemoveResult } {
  if (args[0] !== 'remove' || args.length !== 2) {
    throw new Error('usage: cb worktree remove <path> [--force]. Details: cb help worktree');
  }
  const r = removeWorktree(args[1]!, { cwd: opts.cwd, force: opts.force });
  const lines: string[] = [];
  if (r.cluster && /^database lost:/m.test(r.cluster)) lines.push(r.cluster);
  lines.push(`removed worktree ${r.removed}${r.fallback ? ' (cleaned leftover files after git unregister)' : ''}`);
  return { out: lines.join('\n'), json: r };
}
