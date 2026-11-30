// #4946: the private clusters (db/pg.ts) take a sign-in only with a password, one per cluster, kept in
// <cluster folder>/cb-password. On a shared PC other users can change what is made on the data drives, so the folder is
// closed to everyone but this user, SYSTEM and the administrators: on Windows every new connection reads pg_hba.conf
// again, so whoever could write it could switch the password off. The password never goes into a URL, a log or an
// error: a client asks for it as it connects.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { homedir, hostname, networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const OWN_HOST = ['127.0.0.1', 'localhost', '::1', '[::1]'];
const FAIL_CLOSED = { password: () => '' };

export type LocalMachine = { hostname?: string; addresses?: string[] | (() => string[]) };

/** Canonicalizes one host as a special URL (http:) does, so numeric IPv4 (127.1, 0x7f000001, 2130706433) and IPv6
 *  literals ([0:0:...:1], [::ffff:127.0.0.1]) reduce to one spelling. Undefined if not a valid host. */
function canonicalHost(raw: string): string | undefined {
  if (!raw || /[\s/\\@,%]/.test(raw)) return;
  const trimmed = raw.toLowerCase().replace(/\.$/, '');
  if (!trimmed) return;
  const bracketed = trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
  try { return new URL(`http://${bracketed}`).hostname.replace(/\.$/, ''); } catch { return; }
}

const isLoopback = (host: string) => OWN_HOST.includes(host) || /^127\.\d+\.\d+\.\d+$/.test(host) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);

/** This machine's own canonical interface addresses (IPv4, IPv4-mapped IPv6, and IPv6). Undefined if unreadable (fail closed). */
function ownAddresses(addresses?: string[] | (() => string[])): Set<string> | undefined {
  let raw: string[];
  try {
    if (typeof addresses === 'function') raw = addresses();
    else if (addresses) raw = addresses;
    else {
      raw = [];
      for (const list of Object.values(networkInterfaces())) {
        for (const entry of list ?? []) if (entry?.address) raw.push(entry.address);
      }
    }
  } catch { return; }
  const set = new Set<string>();
  for (const addr of raw) {
    const canon = canonicalHost(addr.split('%')[0]!);
    if (!canon) continue;
    set.add(canon);
    // an IPv4 interface address is also reachable via IPv4-mapped IPv6 on dual-stack sockets (#5065)
    if (/^\d+\.\d+\.\d+\.\d+$/.test(canon)) {
      const mapped = canonicalHost(`[::ffff:${canon}]`);
      if (mapped) set.add(mapped);
    }
  }
  return set;
}

/** Fast static check before reading OS interfaces: returns the canonical host only if `raw` could possibly be a remote
 *  TCP host (never loopback, unspecified, .localhost, or a single-label name). */
function staticRemoteCandidate(raw: string): string | undefined {
  const c = canonicalHost(raw);
  if (!c) return;
  if (isLoopback(c) || c.endsWith('.localhost') || c === '0.0.0.0' || c === '[::]' || c === '[::ffff:0:0]') return;
  // IPv6 literal ([...]) or dotted IPv4/FQDN (single-label names on Windows can resolve locally via hosts/NetBIOS)
  return c.startsWith('[') || c.includes('.') ? c : undefined;
}

/** Splits one target entry the way postgres.js does (`x.split(':')[0]` / `[1]`), while keeping bracketed IPv6 intact. */
function parseTarget(entry: string, defaultPort: string | number): { host: string; port: number } | undefined {
  if (!entry || /[\s/\\]/.test(entry)) return;
  let rawHost = entry, rawPort = '';
  if (entry.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    if (!m) return;
    rawHost = `[${m[1]}]`;
    rawPort = m[2] ?? '';
  } else {
    const first = entry.indexOf(':');
    if (first >= 0) {
      // postgres.js splits every entry on ':', so an unbracketed IPv6 (e.g. fe80::1) becomes a single-label host: fail closed (#5065)
      if (first !== entry.lastIndexOf(':')) return;
      rawHost = entry.slice(0, first);
      rawPort = entry.slice(first + 1);
    }
  }
  const host = rawHost.toLowerCase().replace(/\.$/, '');
  const port = Number(rawPort || defaultPort);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return;
  return { host, port };
}

/** Replicates postgres.js's parseUrl + parseOptions target and SSL extraction (node_modules/postgres/src/index.js).
 *  Returns undefined on anything unparseable so localAuth fails closed. */
function parsePgTarget(url: string) {
  if (!url || typeof url !== 'string' || !url.includes('://')) return;
  let rawHost = url.slice(url.indexOf('://') + 3).split(/[?/]/)[0]!;
  try { rawHost = decodeURIComponent(rawHost.slice(rawHost.indexOf('@') + 1)); } catch { return; }
  const multihost = rawHost.includes(',') ? rawHost : '';
  let u: URL;
  try { u = new URL(multihost ? url.replace(rawHost, rawHost.split(',')[0]!) : url); } catch { return; }
  const hostSpec = multihost || u.hostname || process.env.PGHOST || 'localhost';
  const basePort = u.port || process.env.PGPORT || 5432;
  const query: Record<string, string> = {};
  for (const [k, v] of u.searchParams) query[k] = v;
  if (query.sslmode) { query.ssl = query.sslmode; delete query.sslmode; }
  if (query.sslrootcert === 'system') query.ssl = 'verify-full';
  // postgres.js reads PGSSL, never PGSSLMODE (index.js:476)
  const ssl = 'ssl' in query ? (query.ssl === 'disable' || query.ssl === 'false' ? false : Boolean(query.ssl)) : Boolean(process.env.PGSSL);
  const isPath = hostSpec.includes('/') || hostSpec.includes('\\');
  const entries = isPath ? [] : hostSpec.split(',');
  const targets = entries.length ? entries.map((e) => parseTarget(e, basePort)) : [];
  if (isPath || !targets.length || targets.some((t) => !t)) return { u, ssl, targets: undefined };
  return { u, ssl, targets: targets as { host: string; port: number }[] };
}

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

export const savedPassword = (dir: string) => line(passwordFile(dir));

/** The password of the private cluster whose postmaster.pid names this port: this checkout's own, else the one
 *  remembered for the port. The file does not prove that cluster is what listens there: see scramOnlySocket. */
export function clusterPassword(port: number, root = ROOT): string | undefined {
  if (process.platform !== 'win32') return;
  for (const dir of [join(root, '.pgdata'), line(join(registry(), String(port)))]) {
    const password = dir && clusterPort(dir) === port ? line(passwordFile(dir)) : undefined;
    if (password) return password;
  }
}

/** A port says nothing about what listens on it: postmaster.pid says which port a cluster had (a crashed one leaves the
 *  file, a stopped one removes it), and any program may take it. postgres.js sends the password itself to a server that
 *  asks for it in clear text, an md5 of it to one that asks for that, and believes any server that says "signed in". So
 *  on this machine's loopback (plain, single-host connections) no password, a cluster's or PGPASSWORD, is ever sent
 *  either way: only SCRAM, which sends proof and never the password. Where a private cluster is recorded on the port,
 *  the sign-in also counts only once the server has proved it holds the same password. answering.inClear covers the
 *  instant in which postgres.js asks for the password to send as it is: it is then given none. A password written in
 *  the URL is its writer's choice and is not covered. */
function scramOnlySocket(host: string, port: number, own: boolean, root: string, answering: { inClear: boolean }) {
  const socket = new Socket();
  const emit = socket.emit.bind(socket) as (event: string | symbol, ...args: any[]) => boolean;
  let pending: Buffer = Buffer.alloc(0), signedIn = false, proved = false;
  socket.emit = ((event: string | symbol, ...args: any[]) => {
    if (event !== 'data' || signedIn) return emit(event, ...args);
    pending = Buffer.concat([pending, args[0]]);
    // one whole message at a time (type byte, then a length that counts itself), so each is judged before it is answered
    while (!signedIn && !socket.destroyed && pending.length >= 5 && pending.length > pending.readUInt32BE(1)) {
      const message = pending.subarray(0, 1 + pending.readUInt32BE(1));
      pending = pending.subarray(message.length);
      const asks = message[0] === 0x52 && message.length >= 9 ? message.readUInt32BE(5) : undefined; // Authentication
      const inClear = asks === 3 || asks === 5;
      const ours = own && (inClear || (asks === 0 && !proved)) ? clusterPassword(port, root) : undefined;
      if (ours) {
        socket.destroy(new Error(`what answers on ${host}:${port} is not the Postgres this password belongs to: it asked for no SCRAM sign-in, `
          + 'or did not finish one. Nothing was sent to it. If that cluster crashed, another program may hold its port: run node db/setup.ts --test in its checkout'));
        break;
      }
      if (inClear && process.env.PGPASSWORD) {
        socket.destroy(new Error(`what answers on ${host}:${port} asked for the password itself or its md5. On this PC PGPASSWORD is sent only by SCRAM, `
          + 'so nothing was sent. If you started that server and it needs this, put the password in the database URL'));
        break;
      }
      answering.inClear = inClear;
      try { emit('data', message); } finally { answering.inClear = false; }
      if (asks === 12) proved = !socket.destroyed; // postgres.js destroys the socket on a wrong server signature
      if (asks === 0) {
        signedIn = true;
        if (pending.length && !socket.destroyed) emit('data', pending);
      }
    }
    return true;
  }) as typeof socket.emit;
  return socket;
}

/** postgres.js options for a URL: on Windows, fails closed by construction. Returns unguarded `{}` only when the URL
 *  carries its own password or every target postgres.js would use is proven to be a non-loopback TCP host. Plain,
 *  single-host loopback TCP gets scramOnlySocket (cluster password for 127.0.0.1/localhost/::1, or PGPASSWORD via SCRAM
 *  only); any other local or unproven target (host lists, pipes, TLS on loopback, unparseable URLs) gets no password. */
export function localAuth(url: string, root = ROOT, machine?: LocalMachine): { password?: () => string; socket?: (options: any) => Socket } {
  if (process.platform !== 'win32') return {};
  const parsed = parsePgTarget(url);
  if (!parsed) return FAIL_CLOSED;
  // a password written in the URL is its writer's choice (postgres.js uses it over PGPASSWORD)
  if (parsed.u.password) return {};
  const { targets, ssl } = parsed;
  if (!targets) return FAIL_CLOSED; // pipe/socket path or unparseable host entry
  // check hostname() and networkInterfaces() lazily, only when every target passes the cheap static remote check (#5065)
  const candidates = targets.map((t) => staticRemoteCandidate(t.host));
  if (candidates.every((c) => c !== undefined)) {
    let selfLabel = '';
    try { selfLabel = (machine?.hostname ?? hostname()).toLowerCase().replace(/\.$/, '').split('.')[0] ?? ''; } catch {}
    if (selfLabel && (candidates as string[]).every((c) => c !== selfLabel && !c.startsWith(`${selfLabel}.`))) {
      const ownAddrs = ownAddresses(machine?.addresses);
      if (ownAddrs && (candidates as string[]).every((c) => !ownAddrs.has(c))) return {};
    }
  }
  if (ssl || targets.length !== 1) return FAIL_CLOSED;
  const { host, port } = targets[0]!;
  const canonical = canonicalHost(host) ?? host;
  if (!isLoopback(canonical)) return FAIL_CLOSED;
  const own = OWN_HOST.includes(canonical);
  const answering = { inClear: false };
  return {
    password: () => (answering.inClear ? '' : (own ? clusterPassword(port, root) : undefined) ?? process.env.PGPASSWORD ?? ''),
    // postgres.js expects the socket it is given to be on its way: what it writes meanwhile is sent once it connects
    socket: (options) => {
      const socket = scramOnlySocket(canonical, port, own, root, answering) as Socket & { host?: string; port?: number };
      socket.host = options.host[0]; // for postgres.js's own error messages
      socket.port = options.port[0];
      socket.connect(options.port[0], options.host[0]);
      return socket as Socket;
    },
  };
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

/** Who access lists (what `icacls /save` writes) allow, other than this user, SYSTEM and the administrators. */
export function otherTrustees(sddl: string, sid: string): string[] {
  const allowed = new Set(['SY', 'BA', 'S-1-5-18', 'S-1-5-32-544', sid, ...(sid.endsWith('-500') ? ['LA'] : [])]);
  const others = new Set<string>();
  for (const list of sddl.split(/\r?\n/).filter((l) => l.startsWith('D:'))) {
    if (list.includes('NO_ACCESS_CONTROL')) others.add('everyone (no access list)');
    // an entry is (type;flags;rights;object;inherited object;who); a type starting with D takes access away
    for (const [, entry] of list.matchAll(/\(([^()]*)\)/g)) {
      const [type, , , , , who] = entry!.split(';');
      if (!type!.startsWith('D') && !allowed.has(who!)) others.add(who!);
    }
  }
  return [...others];
}

// Windows PowerShell 5.1 with .NET calls only, so no module has to load. One line out: what is wrong, or nothing
const NOT_OWN = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$mine = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
function Refuse($why) { [Console]::Out.WriteLine($why); exit 3 }
function CheckOwner($path, [bool]$folder) {
  $acl = if ($folder) { [System.IO.Directory]::GetAccessControl($path, 'Owner') } else { [System.IO.File]::GetAccessControl($path, 'Owner') }
  $who = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  if ($mine -notcontains $who) { Refuse "$path is owned by $who, not by you" }
}
$dir = $env:CB_OWN_DIR
$above = [System.IO.Path]::GetDirectoryName($dir)
while ($above -and -not [System.IO.Directory]::Exists($above)) { $above = [System.IO.Path]::GetDirectoryName($above) }
if ($above) { CheckOwner $above $true }
$todo = New-Object System.Collections.Stack
if ([System.IO.Directory]::Exists($dir)) { $todo.Push($dir) }
while ($todo.Count) {
  $path = $todo.Pop()
  try {
    $is = [System.IO.File]::GetAttributes($path)
    if ($is -band [System.IO.FileAttributes]::ReparsePoint) { Refuse "$path is a link" }
    $folder = [bool]($is -band [System.IO.FileAttributes]::Directory)
    CheckOwner $path $folder
    if ($folder) { foreach ($inside in [System.IO.Directory]::GetFileSystemEntries($path)) { $todo.Push($inside) } }
  } catch [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] { } # a running server removes its temporary files
}
exit 0
`;

/** #4946: a folder's owner can give itself any right back, whatever the access list says, and on the data drives another
 *  user can make a .pgdata before we do. So a cluster folder, everything in it and the folder it is in must belong to
 *  this user, SYSTEM or the administrators, and nothing in it may be a link. A folder not made yet: what it would be
 *  made in. Fails closed. */
export function requireOwn(dir: string): void {
  const ps = system32('WindowsPowerShell\\v1.0\\powershell.exe');
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(NOT_OWN, 'utf16le').toString('base64')],
    { encoding: 'utf8', env: { ...process.env, CB_OWN_DIR: resolve(dir), PGPASSWORD: undefined }, windowsHide: true, timeout: 120_000 });
  if (r.status === 0) return;
  if (r.error) throw new Error(`could not check the owner of ${resolve(dir)}: ${ps} did not run (${r.error.message})`);
  const why = String(r.stdout ?? '').trim() || String(r.stderr ?? '').trim() || `PowerShell ended with ${r.status}`;
  throw new Error(`the cluster folder ${resolve(dir)} is not used, and nothing was changed: ${why}. If you did not put it there, look at it before anything else. `
    + 'A test cluster can be deleted and made again by node db/setup.ts --test; a cluster whose data you need must first be made yours');
}

/** Closes a folder, and what is inside it, to everyone but this user, SYSTEM and the administrators. Fails closed. */
export function lockDown(dir: string): void {
  requireOwn(dir); // before anything is changed: icacls on a link, or on another's folder, is not ours to run
  const run = (exe: string, args: string[]) =>
    execFileSync(system32(exe), args, { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 120_000 });
  const out = mkdtempSync(join(tmpdir(), 'cb-acl-'));
  try {
    const sid = /S-1-[\d-]+/.exec(run('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[0];
    if (!sid) throw new Error('whoami gave no user SID');
    // /inheritance:r takes away only what was inherited and /grant:r replaces only the three it names: a grant made on
    // the folder or on a file stays. So reset the folder's list first, close it, then reset everything inside to inherit
    // from it. /L: a link is changed itself, never what it points to
    run('icacls.exe', [dir, '/reset', '/q']);
    run('icacls.exe', [dir, '/inheritance:r', '/grant:r', ...[sid, 'S-1-5-18', 'S-1-5-32-544'].map((s) => `*${s}:(OI)(CI)F`), '/q']);
    if (readdirSync(dir).length) run('icacls.exe', [join(dir, '*'), '/reset', '/t', '/l', '/q']);
    // and read back what is there now: nothing is trusted to the commands' exit codes alone
    run('icacls.exe', [dir, '/save', join(out, 'acl'), '/t', '/l', '/q']);
    const lists = readFileSync(join(out, 'acl'), 'utf16le');
    if (!/^D:/m.test(lists)) throw new Error('its access list could not be read back');
    const others = otherTrustees(lists, sid);
    if (others.length) throw new Error(`it still lets in ${others.join(', ')}`);
  } catch (e: any) {
    throw new Error(`could not close ${dir} to other users: ${String(e?.stderr || e?.message || e).trim()}`);
  } finally { rmSync(out, { recursive: true, force: true }); }
  requireOwn(dir); // closed now: what another user made in it while it was open is still theirs, and is refused
}
