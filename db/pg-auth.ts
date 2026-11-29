// #4946: the private clusters (db/pg.ts) take a sign-in only with a password, one per cluster, kept in
// <cluster folder>/cb-password. On a shared PC other users can change what is made on the data drives, so the folder is
// closed to everyone but this user, SYSTEM and the administrators: on Windows every new connection reads pg_hba.conf
// again, so whoever could write it could switch the password off. The password never goes into a URL, a log or an
// error: a client asks for it as it connects.
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const LOOPBACK = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export const passwordFile = (dir: string) => join(dir, 'cb-password');

const line = (file: string, n = 0) => {
  try { return readFileSync(file, 'utf8').split(/\r?\n/)[n]?.trim() || undefined; } catch { return; }
};

/** The port a running cluster listens on (a stopped one removes its postmaster.pid). */
export const clusterPort = (dir: string) => Number(line(join(dir, 'postmaster.pid'), 3)) || undefined;

// Which folder holds the cluster on a port, for a checkout other than its own (an installed release, a worktree, cb on
// 5434). It names the folder, never the password, and lives in the user's profile, which other users cannot open.
const registry = () => process.env.CB_PG_REGISTRY
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'agents-board', 'pg-ports');

export function rememberCluster(port: number, dir: string): void {
  mkdirSync(registry(), { recursive: true });
  writeFileSync(join(registry(), String(port)), `${resolve(dir)}\n`);
}

/** The password of the private cluster running on this port: this checkout's own, else the one remembered for the port.
 *  Only a cluster whose postmaster.pid names the port: whatever else listens there is never sent a password. */
export function clusterPassword(port: number, root = ROOT): string | undefined {
  if (process.platform !== 'win32') return;
  for (const dir of [join(root, '.pgdata'), line(join(registry(), String(port)))]) {
    const password = dir && clusterPort(dir) === port ? line(passwordFile(dir)) : undefined;
    if (password) return password;
  }
}

/** postgres.js options for a URL: on Windows, a password-free URL on this machine asks for the cluster's password as it
 *  connects (cb builds its client before it starts a stopped cluster). A cluster started by hand keeps PGPASSWORD. */
export function localAuth(url: string, root = ROOT): { password?: () => string } {
  if (process.platform !== 'win32') return {};
  let u: URL;
  try { u = new URL(url); } catch { return {}; } // a list of hosts: not one of the private clusters
  if (u.password || u.searchParams.has('password') || !LOOPBACK.includes(u.hostname)) return {};
  const port = Number(u.port || 5432);
  return { password: () => clusterPassword(port, root) ?? process.env.PGPASSWORD ?? '' };
}

/** This cluster's password: the one already in its folder (a conversion cut short), else a new one. */
export function savePassword(dir: string, password = newPassword()): string {
  try { writeFileSync(passwordFile(dir), `${password}\n`, { flag: 'wx' }); } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e;
  }
  return line(passwordFile(dir))!;
}
export const newPassword = () => randomBytes(24).toString('base64url');

/** What Postgres stores for a SCRAM password: sent instead of the password, which then never reaches the server or its log. */
export function scramVerifier(password: string, salt = randomBytes(16), rounds = 4096): string {
  const salted = pbkdf2Sync(password, salt, rounds, 32, 'sha256');
  const key = (name: string) => createHmac('sha256', salted).update(name).digest();
  const b64 = (b: Buffer) => b.toString('base64');
  return `SCRAM-SHA-256$${rounds}:${b64(salt)}$${b64(createHash('sha256').update(key('Client Key')).digest())}:${b64(key('Server Key'))}`;
}

const system32 = (exe: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);

/** Closes a folder, and what is inside it, to everyone but this user, SYSTEM and the administrators. Fails closed. */
export function lockDown(dir: string): void {
  try {
    const sid = /S-1-[\d-]+/.exec(execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 }))?.[0];
    if (!sid) throw new Error('whoami gave no user SID');
    execFileSync(system32('icacls.exe'), [dir, '/inheritance:r', '/grant:r', ...[sid, 'S-1-5-18', 'S-1-5-32-544'].map((s) => `*${s}:(OI)(CI)F`)],
      { stdio: 'pipe', windowsHide: true, timeout: 120_000 });
  } catch (e: any) {
    throw new Error(`could not close ${dir} to other users: ${String(e?.stderr || e?.message || e).trim()}`);
  }
}
