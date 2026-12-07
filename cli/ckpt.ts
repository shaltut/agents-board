// #6866: checkpoints of a seat's worktree as hidden git refs (refs/cb/ckpt/<seat>/<n>), never a commit on its branch.
// A bad reset or a bad edit becomes recoverable with cb ckpt restore. Core of T3 Code's checkpointing only (research
// page #6850, 4b items B and C): a throwaway index, a fixed identity, a private ref namespace, ignored files, secret
// names and nested checkouts left out, a pre-restore checkpoint before any restore, and a verify pass that rolls back.
// No LFS, sparse or submodule handling. Plain git plumbing: no hook runs, and HEAD, the branch, the real index and the
// working files are never touched by taking one.
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { can } from './roles.ts';
import { isSameOrInside, type SessionRow } from './worktree.ts';

/** Numbered checkpoints kept per seat; pre-restore ones are kept PRE_KEEP_MS. */
export const KEEP = 30;
const PRE_KEEP_MS = 7 * 24 * 3600_000;
const LOCK_STALE_MS = 10 * 60_000;
const NS = 'refs/cb/ckpt';
const READ_ONLY = ['reviewer', 'qa', 'investigator']; // the last fallback: a pane with no CB_CAPS and a role not in the library
// Never in a checkpoint even when a repo forgets to ignore them, in any letter case: the triage judge's secret-name family
// (cli/triage-agent.ts SECRET) as pathspec globs. A blob is shared by every worktree of the repo, so none is written.
const SECRETS = ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  '.pgpass', '.netrc', '.npmrc', '*credential*', '*secret*', '*token*', '*passw*', '*apikey*', '*api-key*', '*api_key*'];
// Fixed identity: the machine's git identity and signing never apply (Ahmed Q4143: these private refs are not signed).
const ID = { GIT_AUTHOR_NAME: 'cb-ckpt', GIT_AUTHOR_EMAIL: 'cb-ckpt@localhost', GIT_COMMITTER_NAME: 'cb-ckpt', GIT_COMMITTER_EMAIL: 'cb-ckpt@localhost' };

type Env = Record<string, string | undefined>;
function git(cwd: string, args: string[], env: Env = {}, input?: string): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', input, windowsHide: true, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}
const lstatOrNull = (p: string) => { try { return lstatSync(p); } catch { return null; } };
const tryGit = (cwd: string, args: string[]) => { try { return git(cwd, args).trim(); } catch { return null; } };

const seatOk = (seat: string) => { if (!/^[0-9a-f]{12}$/.test(seat)) throw new Error(`bad seat key "${seat}": 12 hex characters (cli/bridge.ts seatKey)`); return seat; };
const pad = (n: number) => String(n).padStart(6, '0');

function top(cwd: string): string {
  const t = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!t) throw new Error(`${cwd} is not inside a git worktree: run cb ckpt from your worktree`);
  return t;
}

/** The working files as a tree: tracked and untracked, minus ignored files, secret names and nested checkouts. */
function snapshotTree(root: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cb-ckpt-idx-'));
  const env = { GIT_INDEX_FILE: join(dir, 'index') };
  try {
    const head = tryGit(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    git(root, head ? ['read-tree', head] : ['read-tree', '--empty'], env);
    // excluded from the add itself: git add writes a blob for every file it reads, even one dropped from the index after
    git(root, ['add', '-A', '--', '.', ...SECRETS.map((s) => `:(exclude,glob,icase)**/${s}`)], env);
    git(root, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...SECRETS.map((s) => `:(glob,icase)**/${s}`)], env);
    // a nested checkout (git add records it as a gitlink) is not ours to keep; submodules HEAD has stay as HEAD has them
    const kept = new Set(head ? git(root, ['ls-tree', '-r', '-z', head]).split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.split('\t')[1]) : []);
    const links = git(root, ['ls-files', '-s', '-z'], env).split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.split('\t')[1]).filter((p) => !kept.has(p));
    if (links.length) git(root, ['update-index', '--force-remove', '-z', '--stdin'], env, links.join('\0') + '\0');
    return git(root, ['write-tree'], env).trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface Entry { n: number; ref: string; seat: string; at: string; worktree: string; head: string; tree: string }

function entries(root: string, seat: string | null): Entry[] {
  const out = git(root, ['for-each-ref', '--format=%(refname)%09%(tree)%09%(committerdate:iso-strict)%09%(contents)', `${NS}/`]);
  const rows: Entry[] = [];
  for (const block of out.split(/\n(?=refs\/cb\/ckpt\/)/)) {
    const [ref, tree, at, body = ''] = block.split('\t');
    const m = ref?.match(/^refs\/cb\/ckpt\/([0-9a-f]{12})\/(\d{6})$/);
    if (!m || (seat && m[1] !== seat)) continue;
    rows.push({ n: Number(m[2]), ref, seat: m[1], at, worktree: body.match(/^worktree: (.*)$/m)?.[1] ?? '', head: body.match(/^head: (.*)$/m)?.[1] ?? '', tree: tree ?? '' });
  }
  return rows.sort((a, b) => b.n - a.n || a.seat.localeCompare(b.seat));
}

/** A seat's checkpoints of this worktree, newest first; seat null: every seat's, every worktree's. */
export function list(cwd: string, seat: string | null): Entry[] {
  const root = top(cwd);
  return seat ? entries(root, seatOk(seat)).filter((e) => e.worktree === root) : entries(root, null);
}

function commit(root: string, tree: string, msg: string): string {
  const head = tryGit(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  return git(root, ['commit-tree', '--no-gpg-sign', tree, ...(head ? ['-p', head] : []), '-m', `${msg}\n\nworktree: ${root}\nhead: ${head ?? 'none'}`], ID).trim();
}

function withLock<T>(root: string, fn: () => T): T {
  const lock = join(git(root, ['rev-parse', '--absolute-git-dir']).trim(), 'cb-ckpt.lock');
  try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); } catch {}
  const mine = randomUUID();
  try { const fd = openSync(lock, 'wx'); writeFileSync(fd, mine); closeSync(fd); }
  catch { throw new Error(`another checkpoint of ${root} is running (${lock}): try again in a moment`); }
  // a lock taken over as stale belongs to its new holder: only remove our own
  try { return fn(); } finally { try { if (readFileSync(lock, 'utf8') === mine) unlinkSync(lock); } catch {} }
}

function prune(root: string, seat: string, keep: number) {
  const all = entries(root, seat);
  const del = all.slice(keep).map((e) => e.ref);
  const pre = git(root, ['for-each-ref', '--format=%(refname)%09%(committerdate:unix)', `${NS}/${seat}/`]).split('\n')
    .map((l) => l.split('\t')).filter(([r, t]) => /\/pre-[^/]+$/.test(r ?? '') && Date.now() - Number(t) * 1000 > PRE_KEEP_MS).map(([r]) => r!);
  for (const r of [...del, ...pre]) git(root, ['update-ref', '-d', r]);
}

/** Takes a checkpoint of the worktree holding cwd, unless nothing changed since this seat's last one. */
/** How many files in the worktree (not ignored) are left out of a checkpoint by their name alone: the secret family also
 *  matches ordinary source (token-service.ts, password-reset.ts), which a restore then leaves as it is. */
function leftOut(root: string): number {
  return git(root, ['ls-files', '-z', '-co', '--exclude-standard', '--', ...SECRETS.map((s) => `:(glob,icase)**/${s}`)]).split('\0').filter(Boolean).length;
}

export function take(cwd: string, seat: string, keep = KEEP): { ref: string | null; n: number | null; skipped: boolean; left: number } {
  const root = top(cwd);
  seatOk(seat);
  return withLock(root, () => {
    const tree = snapshotTree(root);
    const left = leftOut(root);
    const mine = entries(root, seat);
    const last = mine.find((e) => e.worktree === root);
    if (last && last.tree === tree) return { ref: null, n: null, skipped: true, left };
    const n = (mine[0]?.n ?? 0) + 1;
    const ref = `${NS}/${seat}/${pad(n)}`;
    git(root, ['update-ref', ref, commit(root, tree, `cb ckpt ${n}`), '']);
    prune(root, seat, keep);
    return { ref, n, skipped: false, left };
  });
}

function find(root: string, seat: string, n: number): Entry {
  const e = entries(root, seatOk(seat)).find((x) => x.n === n && x.worktree === root);
  if (!e) throw new Error(`no checkpoint ${n} of this seat in ${root}: cb ckpt list shows them`);
  return e;
}

/** The change from checkpoint n to checkpoint m, or to the working files now (untracked files count). */
export function diffText(cwd: string, seat: string, n: number, m?: number): string {
  const root = top(cwd);
  const from = find(root, seat, n).tree;
  const to = m === undefined ? snapshotTree(root) : find(root, seat, m).tree;
  return git(root, ['diff', '--stat', '-p', from, to]);
}

/** Whether a folder above p (relative to root) is a link: a delete through it could land outside the worktree, which
 *  git's own checkout-index refuses too. */
export function underLink(root: string, p: string): boolean {
  const parts = p.split('/').slice(0, -1);
  let at = root;
  for (const part of parts) { at = join(at, part); if (lstatOrNull(at)?.isSymbolicLink()) return true; }
  return false;
}

/** Writes `to` over the working files, from what `from` holds: changed and added paths written, removed ones deleted.
 *  Ignored files are in neither tree, so they are never touched. */
function apply(root: string, from: string, to: string) {
  const names = (filter: string) => git(root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', `--diff-filter=${filter}`, from, to]).split('\0').filter(Boolean);
  const dir = mkdtempSync(join(tmpdir(), 'cb-ckpt-idx-'));
  const env = { GIT_INDEX_FILE: join(dir, 'index') };
  try {
    for (const p of names('D')) if (!underLink(root, p)) rmSync(join(root, p), { force: true }); // left: the verify then fails and rolls back
    const write = names('AMT');
    if (write.length) {
      git(root, ['read-tree', to], env);
      git(root, ['checkout-index', '-f', '-z', '--stdin'], env, write.join('\0') + '\0');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface RestoreOpts {
  yes: boolean;
  machine: string;
  pane: string;
  role?: string;
  caps?: string; // CB_CAPS: the seat's capabilities (#6854), which decide over the role's name
  readSessions: () => Promise<SessionRow[]>;
  platform?: NodeJS.Platform;
  afterApply?: () => void; // tests: change a file between apply and verify
}

/** Refuses a restore that could overwrite another live seat's work, or one by a seat that only reads. Fails closed
 *  when the board cannot be read. Self: the row bound to this pane. An accident guard, as cb worktree remove's (#5017). */
async function checkRestore(root: string, o: RestoreOpts) {
  let rows: SessionRow[];
  try {
    const raw = await o.readSessions();
    if (!Array.isArray(raw)) throw new Error('unexpected board response');
    rows = raw;
  } catch (e: any) {
    throw new Error(`could not read live sessions from the board (${e?.message ?? e}): refusing to restore ${root} without checking that no other seat works there. Retry once the board is reachable`);
  }
  const me = rows.find((s) => (s.pane ?? '').trim() === o.pane);
  const role = o.role?.trim() || me?.role?.trim() || '';
  if (!mayWrite(role, o.caps)) throw new Error(`a ${role || 'read-only'} seat does not restore files: it reads and reports. Post what you found (cb log, cb tell)`);
  const platform = o.platform ?? process.platform;
  for (const s of rows) {
    if (!s.live || s === me || (me && s.actor === me.actor) || typeof s.cwd !== 'string' || !s.cwd.trim()) continue;
    if (isSameOrInside(s.cwd, root, platform) || isSameOrInside(root, s.cwd, platform))
      throw new Error(`${s.cwd} is the working folder of live seat ${s.actor}${s.pane ? ` (${s.pane})` : ''}, which overlaps ${root}: refusing to restore over another seat's files. Ask ${s.actor} (cb tell) or wait until it has left`);
  }
}

/** Puts the worktree's files back as checkpoint n had them. Without yes: says what would change. */
/** A restore writes files: the write capability. CB_CAPS when the pane has it; else the role in the library (built-ins in
 *  the CLI); else the read-only names. No role at all: Ahmed's own terminal. */
function mayWrite(role: string, caps: string | undefined): boolean {
  const c = caps?.trim();
  if (c) return c.split(',').map((x) => x.trim()).includes('write');
  if (!role) return true;
  try { return can(role, 'write'); } catch { return !READ_ONLY.includes(role); }
}

export async function restore(cwd: string, seat: string, n: number, o: RestoreOpts): Promise<{ applied: boolean; out: string; pre: string }> {
  const root = top(cwd);
  const target = find(root, seat, n);
  await checkRestore(root, o);
  return withLock(root, () => {
    const now = snapshotTree(root);
    const changes = git(root, ['diff-tree', '-r', '--name-status', '--no-renames', now, target.tree]).trim();
    if (!o.yes) return { applied: false, pre: '', out: changes ? `restoring checkpoint ${n} would change:\n${changes}\nRun again with --yes to restore` : `the files already match checkpoint ${n}` };
    // a path the checkpoint adds that is already on disk is a file the snapshot cannot see (ignored now): writing it
    // would lose its content, which no checkpoint holds. Refused before anything changes.
    const unseen = git(root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=A', now, target.tree])
      .split('\0').filter((p) => p && lstatOrNull(join(root, p)));
    if (unseen.length) throw new Error(`restoring checkpoint ${n} would write over ${unseen.slice(0, 5).join(', ')}${unseen.length > 5 ? ` and ${unseen.length - 5} more` : ''}, which exist now but are not in a checkpoint (ignored now): nothing was changed. Move them aside, or stop ignoring them so they are kept, then restore again`);
    const pre = `${NS}/${seat}/pre-${pad(n)}-${Date.now()}`;
    git(root, ['update-ref', pre, commit(root, now, `cb ckpt pre-restore of ${n}`), '']);
    let ok = false;
    try {
      apply(root, now, target.tree);
      o.afterApply?.();
      ok = snapshotTree(root) === target.tree;
    } catch {}
    if (!ok) {
      apply(root, snapshotTree(root), now);
      throw new Error(`restore of ${target.ref} did not verify: the files are back as they were (${pre}). Look with cb ckpt diff ${n}`);
    }
    return { applied: true, pre, out: `restored checkpoint ${n} (${changes.split('\n').filter(Boolean).length} files); the files before it are ${pre}` };
  });
}

const ago = (iso: string) => { const m = Math.round((Date.now() - +new Date(iso)) / 60000); return m < 60 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };

/** cb ckpt <list|diff|take|restore>. The seat is this pane (seatKey of machine and pane). */
export async function ckptCmd(args: string[], o: { all: boolean; yes: boolean; machine: string; pane: string | null | undefined; role?: string; caps?: string; readSessions: () => Promise<SessionRow[]> }) {
  const { seatKey } = await import('./bridge.ts');
  const [sub, a, b] = args;
  const num = (x: string | undefined, what: string) => { if (!/^\d+$/.test(x ?? '')) throw new Error(`${what}: a checkpoint number from cb ckpt list`); return Number(x); };
  if (!o.pane) throw new Error('cb ckpt needs a herdr pane ($HERDR_PANE_ID): a checkpoint belongs to the seat in that pane');
  const seat = seatKey(o.machine, o.pane);
  const cwd = process.cwd();
  if (sub === 'list') {
    const rows = list(cwd, o.all ? null : seat);
    const out = rows.map((e) => `${e.n}  ${ago(e.at)}  head ${e.head.slice(0, 8)}${o.all ? `  ${e.seat === seat ? 'this seat' : `seat ${e.seat}`}  ${e.worktree}` : ''}`);
    return { out: out.join('\n') || 'no checkpoints yet: cb ckpt take, or the Stop hook where it is switched on', json: rows };
  }
  if (sub === 'diff') return { out: diffText(cwd, seat, num(a, 'cb ckpt diff <n> [<m>]'), b === undefined ? undefined : num(b, 'cb ckpt diff <n> [<m>]')) };
  if (sub === 'take') {
    const t = take(cwd, seat);
    const left = t.left ? `\n${t.left} file${t.left === 1 ? '' : 's'} left out by name (secret-like words: token, secret, passw, credential, apikey ...; a restore leaves them as they are): cb help ckpt` : '';
    return { out: (t.skipped ? 'nothing changed since your last checkpoint: none taken' : `checkpoint ${t.n} (${t.ref})`) + left, json: t };
  }
  if (sub === 'restore') {
    const r = await restore(cwd, seat, num(a, 'cb ckpt restore <n> [--yes]'), { yes: o.yes, machine: o.machine, pane: o.pane, role: o.role, caps: o.caps, readSessions: o.readSessions });
    return { out: r.out, json: r };
  }
  throw new Error(`unknown ckpt command "${sub ?? ''}": list, diff, take, restore. Details: cb help ckpt`);
}

/** For the Stop hook's child: node cli/ckpt.ts take <cwd> <pane>. Silent; a failure is just no checkpoint. */
if (import.meta.main && process.argv[2] === 'take') {
  const [cwd, pane] = process.argv.slice(3);
  try {
    const { seatKey } = await import('./bridge.ts');
    const { machine } = await import('../server/db.ts');
    if (cwd && pane) take(cwd, seatKey(machine(), pane));
  } catch {}
  process.exit(0);
}
