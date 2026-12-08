// #5007: safe removal of a git linked worktree on Windows (and elsewhere), usable by read-only seats (reviewer, qa,
// investigator). On Windows, Git for Windows treats live NTFS junctions as real directories (following them and deleting
// outside targets!) and fails on dangling NTFS junctions (such as pnpm's node_modules/.pnpm/node_modules/* once git
// deletes .pnpm/@* first) with "Directory not empty" (exit 255) after unregistering the worktree.
// This command removes ONLY a linked worktree currently registered by git for this repo (never the main checkout, an
// unregistered folder, a symlink, a locked worktree, one holding cwd, or a dirty worktree without --force), stops any
// worktree test Postgres cluster first, checks no process holds it on Windows before modifying anything, walks the
// worktree with lstat to unlink every symlink/junction itself without recursing into link targets, and then runs
// git worktree remove.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ownTestPg, stopTestPg } from '../db/pg.ts';

export type WorktreeEntry = { path: string; locked: boolean; lockReason?: string; prunable: boolean; bare: boolean };
export type SessionRow = {
  actor: string;
  machine?: string | null;
  pane?: string | null;
  project?: string | null;
  role?: string | null;
  lead?: boolean | null;
  cwd?: string | null;
  live?: boolean | null;
};
export type RemoveResult = { removed: string; unlinked: number; fallback: boolean; cluster: string | null; unchecked: number };
export type RemoveOpts = {
  cwd?: string;
  force?: boolean;
  platform?: NodeJS.Platform;
  machine?: string;
  callerPane?: string;
  readSessions?: () => Promise<SessionRow[]>;
  stopCluster?: (root: string) => { ok: boolean; message: string };
  unlinkLinks?: (root: string, platform: NodeJS.Platform) => number;
};

function lstatOrNull(p: string) {
  try { return lstatSync(p); } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
    throw e;
  }
}

function cleanSlashes(s: string): string {
  return s.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function sameExactPath(a: string, b: string): boolean {
  return cleanSlashes(a) === cleanSlashes(b);
}

/** True when `candidate` is `target` itself or sits inside `target`. Uses exact canonical filesystem realpaths when
 *  both exist on disk (so drive/folder case canonicalizes on NTFS while case-sensitive siblings stay distinct), falling
 *  back to normalized resolved paths when a folder is gone. */
export function isSameOrInside(candidate: string, target: string, platform: NodeJS.Platform): boolean {
  let candReal: string | null = null;
  let targetReal: string | null = null;
  try { candReal = realpathSync.native(resolve(candidate)); } catch {}
  try { targetReal = realpathSync.native(resolve(target)); } catch {}
  if (candReal && targetReal) {
    const c = cleanSlashes(candReal), t = cleanSlashes(targetReal);
    return c === t || c.startsWith(`${t}/`);
  }
  const c = normPath(candidate, platform), t = normPath(target, platform);
  return c === t || c.startsWith(`${t}/`);
}

/** #5017: accident guard (not a security boundary) that refuses to remove a worktree recorded as another live seat's
 *  working folder on this machine unless the caller is that seat or the project lead. Fails closed if the board's
 *  session rows cannot be read.
 *  Scope & limits:
 *  - Only checks live seats whose working folder was recorded by `cb iam` from inside it; live seats with no recorded
 *    folder (cwd is null/empty) are not checked.
 *  - Caller identity comes from the environment (HERDR_PANE_ID / CB_MACHINE, matching --as across cb; raw
 *    `git worktree remove --force` is allowed for every seat anyway). Making seat identity unforgeable is separate work. */
async function checkWorktreeOwner(entryPath: string, opts: RemoveOpts, platform: NodeJS.Platform): Promise<number> {
  if (!opts.readSessions) {
    throw new Error(`could not read live sessions from the board (no board reader configured): refusing to remove ${entryPath} without checking seat ownership. Run cb worktree remove with a reachable board, or check cb sessions and remove it by hand with git worktree remove`);
  }
  let sessions: SessionRow[];
  try {
    const raw = await opts.readSessions();
    if (!Array.isArray(raw)) throw new Error('unexpected board response');
    sessions = raw;
  } catch (e: any) {
    const why = String(e?.message ?? e);
    throw new Error(`could not read live sessions from the board (${why}): refusing to remove ${entryPath} without checking seat ownership. Retry once the board is reachable, or check cb sessions and remove it by hand with git worktree remove`);
  }

  const thisMachine = (opts.machine ?? '').trim().toLowerCase();
  const sameMachine = (s: SessionRow) => !thisMachine || !s.machine || s.machine.trim().toLowerCase() === thisMachine;
  const callerPane = (opts.callerPane ?? '').trim();

  // Look up this pane's binding on this machine (ignores --as / CB_ACTOR; note that HERDR_PANE_ID itself comes from
  // the environment — this is an accident guard, not a security boundary). Lead status comes from role/lead, not name.
  const me = callerPane ? sessions.find((s) => sameMachine(s) && (s.pane ?? '').trim() === callerPane) : undefined;
  const callerActor = me?.actor ?? null;
  const callerProject = me?.project?.trim() || null;
  const callerIsLead = Boolean(me && callerProject && (me.lead === true || me.role === 'lead'));

  let unchecked = 0;
  for (const s of sessions) {
    if (!s.live) continue;
    if (!sameMachine(s)) continue;
    const isSelf = Boolean(callerPane && ((s.pane ?? '').trim() === callerPane || (callerActor !== null && s.actor === callerActor)));
    const targetProject = s.project?.trim() || null;
    const isProjectLead = Boolean(callerIsLead && targetProject && callerProject === targetProject);
    if (isSelf || isProjectLead) continue;
    // Documented scope: only live seats with a recorded folder (cb iam from inside the worktree) are checked;
    // count those without one so cb worktree remove can report how many were not checked.
    if (typeof s.cwd !== 'string' || !s.cwd.trim()) {
      unchecked++;
      continue;
    }
    if (isSameOrInside(s.cwd, entryPath, platform)) {
      const paneNote = s.pane ? ` (${s.pane})` : '';
      const nextStep = callerPane
        ? `Ask ${s.actor} or the lead (cb tell) to remove it`
        : `Run from ${s.actor}'s or the lead's pane, or ask them (cb tell) to remove it`;
      throw new Error(`${entryPath} is the working folder of live seat ${s.actor}${paneNote}: refusing to remove another seat's worktree. ${nextStep}`);
    }
  }
  return unchecked;
}

/** Finds the exact directory entry name for `name` inside `parent`, preferring an exact match and falling back to a
 *  unique case-insensitive match on Windows. Returns null if not listed (e.g. missing, or an 8.3 short name). */
function findEntryName(parent: string, name: string, platform: NodeJS.Platform): string | null {
  try {
    const names = readdirSync(parent);
    if (names.includes(name)) return name;
    if (platform === 'win32') {
      const lower = name.toLowerCase();
      const hits = names.filter((n) => n.toLowerCase() === lower);
      if (hits.length === 1) return hits[0]!;
    }
  } catch {}
  return null;
}

/** Classifies a top-level path without following links: 'missing', 'plain', 'link' (symlink, junction, or volume-GUID
 *  mount point, live or dangling), or 'short' (e.g. a Windows 8.3 short name whose basename is not listed in parent). */
function classifyTopLevelPath(p: string, platform: NodeJS.Platform): 'missing' | 'plain' | 'link' | 'short' {
  const st = lstatOrNull(p);
  const parent = dirname(p), name = basename(p);
  if (!st) {
    // On Windows, a dangling \\?\Volume{GUID}\ junction fails lstatSync with ENOENT even though it exists in parent.
    if (parent !== p && findEntryName(parent, name, platform) !== null) return 'link';
    return 'missing';
  }
  if (st.isSymbolicLink()) return 'link';
  if (!st.isDirectory() || parent === p) return 'plain';
  const entryName = findEntryName(parent, name, platform);
  if (entryName === null) return 'short';
  try {
    const realParent = realpathSync.native(parent);
    const realSelf = realpathSync.native(p);
    return sameExactPath(realSelf, join(realParent, entryName)) ? 'plain' : 'link';
  } catch {
    return 'link'; // fail closed: unreadable or dangling mount point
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
    throw new Error(`not inside a git repository (${why}). Run cb worktree remove from the repository that owns the worktree`);
  }
  return parseWorktrees(r.stdout ?? '');
}

/** Walks `root` using lstat and realpathSync.native (never recursing into any symlink, NTFS junction, or volume-GUID
 *  mount point) and removes every link/mount-point itself. Compares paths exactly (both sides come from the filesystem,
 *  so a volume-GUID junction differing only by case in a case-sensitive folder is still caught). Fails closed on error. */
export function unlinkAllLinks(root: string): number {
  let removed = 0;
  const rootReal = realpathSync.native(root);
  const stack: [string, string][] = [[root, rootReal]];
  while (stack.length) {
    const [dir, realDir] = stack.pop()!;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatOrNull(full);
      if (!st) {
        // readdirSync just listed this entry, yet lstatSync got ENOENT: on Windows, a dangling \\?\Volume{GUID}\
        // junction fails lstatSync with ENOENT. Remove it non-recursively; ignore ENOENT only if it really vanished.
        try {
          rmdirSync(full);
          removed++;
        } catch (e: any) {
          if (e?.code !== 'ENOENT') throw e;
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        try { unlinkSync(full); } catch (e: any) {
          if (e?.code === 'EPERM' || e?.code === 'EISDIR') rmdirSync(full);
          else throw e;
        }
        removed++;
      } else if (st.isDirectory()) {
        let realFull: string | null = null;
        try { realFull = realpathSync.native(full); } catch {}
        if (!realFull || !sameExactPath(realFull, join(realDir, name))) {
          // Reparse point / volume-GUID junction (Node lstat reports \\?\Volume{GUID}\ junctions as plain directories):
          // remove only the junction itself without recursion; fail closed if rmdirSync fails.
          rmdirSync(full);
          removed++;
        } else {
          stack.push([full, realFull]);
        }
      }
    }
  }
  return removed;
}

/** Inspects git index entries of `worktreePath` for initialized submodules (mode 160000) and tracked symlinks (120000). */
function inspectIndex(worktreePath: string, cwd: string): { hasInitializedSubmodule: boolean; hasTrackedSymlink: boolean } {
  const r = spawnSync('git', ['-C', worktreePath, 'ls-files', '-z', '--stage'], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return { hasInitializedSubmodule: false, hasTrackedSymlink: false };
  let hasInitializedSubmodule = false;
  let hasTrackedSymlink = false;
  for (const entry of (r.stdout ?? '').split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const mode = entry.slice(0, 6);
    const rel = entry.slice(tab + 1);
    if (mode === '120000') hasTrackedSymlink = true;
    if (mode === '160000' && lstatOrNull(join(worktreePath, rel, '.git'))) hasInitializedSubmodule = true;
  }
  return { hasInitializedSubmodule, hasTrackedSymlink };
}

/** Removes a registered linked worktree of the repository at `opts.cwd`, refusing anything else by name. */
export async function removeWorktree(targetArg: string, opts: RemoveOpts = {}): Promise<RemoveResult> {
  if (!targetArg || !targetArg.trim()) throw new Error('usage: cb worktree remove <path> [--force]. Details: cb help worktree');
  const cwd = opts.cwd ?? process.cwd();
  const force = !!opts.force;
  const platform = opts.platform ?? process.platform;
  const stopCluster = opts.stopCluster ?? stopTestPg;
  const unlinkLinks = opts.unlinkLinks ?? unlinkAllLinks;

  const entries = listWorktrees(cwd);
  if (!entries.length) throw new Error('no git worktrees found for this repository. Run git worktree list to inspect');
  const [main, ...linked] = entries;

  const rawAbs = resolve(cwd, targetArg);
  const rawKind = classifyTopLevelPath(rawAbs, platform);
  if (rawKind === 'link') {
    throw new Error(`${targetArg} is a symbolic link or junction: refusing to remove it. Pass the real worktree path from git worktree list`);
  }
  if (rawKind === 'short') {
    throw new Error(`${targetArg} is an 8.3 short name or alias path: pass the full worktree path from git worktree list`);
  }

  const targetKey = normPath(rawAbs, platform);
  if (targetKey === normPath(main!.path, platform)) {
    throw new Error(`${targetArg} is the main checkout, not a linked worktree: refusing to remove it. Pick a linked worktree from git worktree list`);
  }

  const rawReal = (() => { try { return realpathSync.native(rawAbs); } catch { return rawAbs; } })();
  const entry = linked.find((e) => {
    const er = (() => { try { return realpathSync.native(e.path); } catch { return resolve(e.path); } })();
    return sameExactPath(er, rawReal);
  }) ?? linked.find((e) => normPath(e.path, platform) === targetKey);
  if (!entry) {
    throw new Error(`${targetArg} is not a registered linked worktree of this repository: refusing to touch it. Run cb worktree remove from the repo that owns it (see git worktree list)`);
  }

  const cwdKey = normPath(cwd, platform);
  const entryKey = normPath(entry.path, platform);
  if (cwdKey === entryKey || cwdKey.startsWith(`${entryKey}/`)) {
    throw new Error(`your current directory is inside ${entry.path}: move to the main checkout first and run cb worktree remove again`);
  }

  if (entry.locked) {
    throw new Error(`${entry.path} is a locked worktree${entry.lockReason ? ` (${entry.lockReason})` : ''}: run git worktree unlock ${entry.path} before removing`);
  }

  const entryKind = classifyTopLevelPath(entry.path, platform);
  if (entryKind === 'link') {
    throw new Error(`${entry.path} is a symbolic link or junction: refusing to remove it. Inspect git worktree list and remove the link by hand`);
  }
  const onDisk = entryKind !== 'missing';

  // Check live seat ownership on the board BEFORE touching .pgdata, probing handles, unlinking links, or calling git.
  const unchecked = await checkWorktreeOwner(entry.path, opts, platform);

  let hasTrackedSymlink = false;
  if (onDisk) {
    const idx = inspectIndex(entry.path, cwd);
    if (idx.hasInitializedSubmodule) {
      throw new Error(`${entry.path} contains an initialized submodule: deinit or remove the submodule first, or run git worktree remove --force --force`);
    }
    hasTrackedSymlink = idx.hasTrackedSymlink;
  }

  if (!force && onDisk) {
    const st = spawnSync('git', ['-C', entry.path, 'status', '--porcelain', '--untracked-files=normal'],
      { cwd, encoding: 'utf8', windowsHide: true });
    if (st.status !== 0) {
      throw new Error(`could not check worktree status for ${entry.path}: ${(st.stderr || st.stdout || `exit ${st.status}`).trim()}. Inspect git -C ${entry.path} status`);
    }
    if ((st.stdout ?? '').trim()) {
      throw new Error(`${entry.path} has modified or untracked files: commit or discard them, or pass --force (permanently discards them)`);
    }
  }

  // Stop any worktree-owned Windows test Postgres cluster before touching files or git registration (#4413, #5007).
  let cluster: string | null = null;
  if (onDisk && existsSync(join(entry.path, '.pgdata', 'PG_VERSION')) && ownTestPg(entry.path, platform)) {
    const stopped = stopCluster(entry.path);
    if (!stopped.ok) {
      throw new Error(`could not stop the test Postgres cluster in ${join(entry.path, '.pgdata')}: ${stopped.message}. Stop it with node db/setup.ts --test --stop and retry`);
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
      throw new Error(`could not restore ${probe} to ${entry.path} (${e?.code ?? e?.message}): rename it back and retry`);
    }
  }

  // Remove every symlink, NTFS junction, and volume-GUID mount point inside the worktree BEFORE calling git worktree
  // remove: Git for Windows follows live junctions and deletes their outside targets, and fails on dangling pnpm
  // junctions with "Directory not empty". Never recurse into link targets; fail closed before git if the walk fails.
  let unlinked = 0;
  if (onDisk) {
    try {
      unlinked = unlinkLinks(entry.path, platform);
    } catch (e: any) {
      throw new Error(`could not scan or unlink links inside ${entry.path} (${e?.message ?? e}): git worktree remove was not run. Fix permissions or remove the link by hand, then run cb worktree remove again`);
    }
  }

  // If clean worktree had a git-tracked symlink that we just unlinked above, pass --force to git so it doesn't
  // refuse on the link we intentionally removed (cleanliness was already verified before unlinkAllLinks).
  const gitForce = force || (hasTrackedSymlink && unlinked > 0);
  const rmArgs = ['worktree', 'remove', ...(gitForce ? ['--force'] : []), '--', entry.path];
  const r = spawnSync('git', rmArgs, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && !lstatOrNull(entry.path)) {
    return { removed: entry.path, unlinked, fallback: false, cluster, unchecked };
  }

  // Only remove leftover files if git itself accepted the removal and unregistered this exact worktree.
  const stillRegistered = listWorktrees(cwd).slice(1).some((e) => normPath(e.path, platform) === entryKey);
  if (stillRegistered) {
    const why = (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim();
    throw new Error(`git worktree remove failed for ${entry.path}: ${why}. Inspect git worktree list and git -C ${entry.path} status, then retry`);
  }

  const leftoverKind = classifyTopLevelPath(entry.path, platform);
  if (leftoverKind !== 'missing') {
    if (leftoverKind === 'link') {
      throw new Error(`${entry.path} became a symbolic link or junction: refusing to remove it. Inspect and remove the link by hand`);
    }
    try {
      rmSync(entry.path, { recursive: true, force: true });
    } catch (e: any) {
      throw new Error(`git unregistered ${entry.path}, but removing leftover files failed (${e?.code ?? e?.message}): stop any process holding a file inside it and remove the leftover folder`);
    }
    if (lstatOrNull(entry.path)) {
      throw new Error(`git unregistered ${entry.path}, but the folder still exists: inspect and remove the leftover folder`);
    }
  }

  return { removed: entry.path, unlinked, fallback: true, cluster, unchecked };
}

export async function worktreeCmd(args: string[], opts: RemoveOpts = {}): Promise<{ out: string; json: RemoveResult }> {
  if (args[0] !== 'remove' || args.length !== 2) {
    throw new Error('usage: cb worktree remove <path> [--force]. Details: cb help worktree');
  }
  const r = await removeWorktree(args[1]!, opts);
  const lines: string[] = [];
  if (r.cluster && /^database lost:/m.test(r.cluster)) lines.push(r.cluster);
  if (r.unchecked > 0) {
    lines.push(`note: ${r.unchecked} live seat${r.unchecked === 1 ? '' : 's'} on this machine had no recorded working folder and ${r.unchecked === 1 ? 'was' : 'were'} not checked (run cb iam inside a worktree to record it)`);
  }
  lines.push(`removed worktree ${r.removed}${r.fallback ? ' (cleaned leftover files after git unregister)' : ''}`);
  return { out: lines.join('\n'), json: r };
}
