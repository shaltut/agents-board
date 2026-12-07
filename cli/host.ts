// #6867: one reading of this machine's health, for cb.host_report. Stdlib only, async (a relay's lock reads abandoned
// after 15 s, so nothing here blocks), and no path or command line ever leaves it: disks are labelled, processes named.
import os from 'node:os';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, parse } from 'node:path';

export type Cpu = { idle: number; all: number };
export type Proc = { name: string; kb: number };
export type Disk = { label: string; free_gb?: number; total_gb?: number; free_pct?: number; error?: string };

const QUICK = 5_000;
const gb = (bytes: number) => +(bytes / 2 ** 30).toFixed(1);

export function cpuTotals(): Cpu {
  return os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.all += t.idle + t.user + t.nice + t.sys + t.irq; return a; }, { idle: 0, all: 0 });
}

/** CPU busy % since the previous reading on this machine; null with none, no time passed, or counters reset (a reboot). */
export function busyPct(prev: Cpu | null, cur: Cpu): number | null {
  if (!prev) return null;
  const all = cur.all - prev.all, idle = cur.idle - prev.idle;
  if (all <= 0 || idle < 0) return null;
  return Math.round(100 * (1 - idle / all));
}

/** `tasklist /fo csv /nh`: the memory column's thousands separator follows the locale, so every non-digit goes. */
export function parseTasklist(csv: string): Proc[] {
  const out: Proc[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const f = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1]!.replace(/""/g, '"'));
    if (f.length < 5) continue;
    out.push({ name: f[0]!.replace(/\.exe$/i, '').toLowerCase(), kb: Number(f[f.length - 1]!.replace(/\D/g, '')) || 0 });
  }
  return out;
}

/** `ps -eo comm=,rss=`: macOS gives the executable's full path, which can name a person; only its base name is kept. */
export function parsePs(text: string): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(.+?)\s+(\d+)\s*$/.exec(line);
    if (m) out.push({ name: m[1]!.split('/').pop()!, kb: Number(m[2]) });
  }
  return out;
}

export function topProcesses(rows: Proc[], n = 5): { name: string; count: number; mb: number }[] {
  const by = new Map<string, { name: string; count: number; kb: number }>();
  for (const r of rows) { const g = by.get(r.name) ?? { name: r.name, count: 0, kb: 0 }; g.count++; g.kb += r.kb; by.set(r.name, g); }
  return [...by.values()].sort((a, b) => b.kb - a.kb).slice(0, n).map((g) => ({ name: g.name, count: g.count, mb: Math.round(g.kb / 1024) }));
}

export function diskOf(label: string, path: string): Disk {
  try {
    const s = statfsSync(path), total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    return { label, free_gb: gb(free), total_gb: gb(total), free_pct: total ? Math.round(100 * free / total) : 0 };
  } catch (e: any) { return { label, error: e?.code ?? 'unreadable' }; }
}

const run = (cmd: string, args: string[]) => new Promise<string>((res, rej) =>
  execFile(cmd, args, { timeout: QUICK, windowsHide: true, maxBuffer: 8 << 20, encoding: 'utf8' }, (e, out) => (e ? rej(e) : res(out))));

export async function processes(platform = process.platform): Promise<Proc[]> {
  return platform === 'win32' ? parseTasklist(await run('tasklist', ['/fo', 'csv', '/nh'])) : parsePs(await run('ps', ['-eo', 'comm=,rss=']));
}

export async function worktreesOf(root: string): Promise<string[]> {
  const out = await run('git', ['-C', root, 'worktree', 'list', '--porcelain']);
  return [...out.matchAll(/^worktree (.+?)\r?$/gm)].map((m) => m[1]!);
}

/** A worktree's test cluster runs when its postmaster.pid names a live process (a crash leaves a stale file). */
function clusterRuns(tree: string): boolean {
  let pid: number;
  try { pid = Number(readFileSync(join(tree, '.pgdata', 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]); } catch { return false; }
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

export type ReadingInput = {
  prev: Cpu | null;
  disks: Record<string, string>; // label -> a folder on that volume
  worktrees?: () => Promise<string[]>;
  processes?: () => Promise<Proc[]>;
};

export async function takeReading(o: ReadingInput) {
  const cpu = cpuTotals();
  const [procs, trees] = await Promise.all([
    (o.processes ?? (() => processes()))().catch(() => [] as Proc[]),
    (o.worktrees ?? (async () => []))().catch(() => [] as string[]),
  ]);
  const total = os.totalmem(), free = os.freemem();
  return {
    cpu,
    reading: {
      platform: process.platform,
      cpus: os.cpus().length,
      mem_free_gb: gb(free), mem_total_gb: gb(total), mem_free_pct: Math.round(100 * free / total),
      cpu_busy_pct: busyPct(o.prev, cpu),
      loadavg: process.platform === 'win32' ? null : os.loadavg().map((x) => +x.toFixed(2)),
      disks: Object.entries(o.disks).map(([label, path]) => diskOf(label, path)),
      top: topProcesses(procs),
      test_clusters: trees.filter(clusterRuns).length,
    },
  };
}

const GAP_MS = 5 * 60_000;

/** A volume's label: the drive on Windows, else what the folder is for. Never the path itself (it can name a person). */
function volumes(folders: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}, seen = new Set<number>();
  for (const [what, dir] of Object.entries(folders)) {
    let dev: number;
    try { dev = statSync(dir).dev; } catch { continue; }
    if (seen.has(dev)) continue; // the same volume twice
    seen.add(dev);
    const root = parse(dir).root.replace(/[\\/]+$/, '');
    out[process.platform === 'win32' && /^[A-Za-z]:$/.test(root) ? root : what] = dir; // a share (\\server\share) is named by purpose
  }
  return out;
}

/** A board by where it is (scheme, host, port, database), never its credentials. */
function boardId(url = ''): string {
  try { const u = new URL(url); return `${u.protocol}//${u.host}${u.pathname}`; } catch { return url ? 'unparsed' : ''; }
}

/** #6867: a relay's turn at its machine's reading. A state file per machine (temp folder) keeps it to one every 5 minutes
 *  whichever relay asks, and holds the CPU times, so the busy share is since the machine's last reading. Never throws. */
export async function reportHost(o: {
  machine: string; cwd: string; send: (reading: object) => Promise<unknown>; stateDir?: string; now?: number;
  board?: string; // the board's URL: each board gets its own turn (a test relay on a test database never takes the live one's)
  processes?: () => Promise<Proc[]>; worktrees?: () => Promise<string[]>;
}): Promise<string> {
  const now = o.now ?? Date.now(), dir = o.stateDir ?? join(os.tmpdir(), 'cb-host');
  const file = join(dir, `${createHash('sha1').update(`${o.machine.trim().toLowerCase()}\0${boardId(o.board)}`).digest('hex').slice(0, 16)}.json`);
  let last: { at?: number; cpu?: Cpu } = {};
  try { last = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  if (last.at && now - last.at < GAP_MS && now >= last.at) return 'too soon';
  try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify({ ...last, at: now })); } catch {} // claimed first: the others wait
  const prev = last.at && last.cpu && now - last.at < 6 * GAP_MS ? last.cpu : null;
  const r = await takeReading({ prev, disks: volumes({ home: os.homedir(), work: o.cwd }),
    processes: o.processes, worktrees: o.worktrees ?? (() => worktreesOf(o.cwd)) });
  try { writeFileSync(file, JSON.stringify({ at: now, cpu: r.cpu })); } catch {}
  try { await o.send(r.reading); return 'sent'; } catch (e: any) { return `not sent: ${e?.message ?? e}`; }
}

type HostRow = { machine: string; state: string; stale: boolean; at: string | Date | null; pending?: string | null; reading: any };

/** One line per machine (cb sessions, cb hosts): memory, the fullest disk, CPU, and the board's state. */
export function hostLine(h: HostRow): string {
  const r = h.reading ?? {}, parts: string[] = [];
  if (typeof r.mem_free_pct === 'number') parts.push(`mem ${r.mem_free_pct}% free`);
  const disks = (Array.isArray(r.disks) ? r.disks : []).filter((d: any) => typeof d.free_pct === 'number');
  const low = disks.sort((a: any, b: any) => a.free_pct - b.free_pct)[0];
  if (low) parts.push(`disk ${low.free_pct}% free (${text(low.label)})`);
  if (typeof r.cpu_busy_pct === 'number') parts.push(`cpu ${r.cpu_busy_pct}% busy`);
  parts.push(h.state === 'ok' ? 'ok' : h.state.toUpperCase());
  if (h.stale) parts.push(h.at ? `no reading for ${Math.round((Date.now() - +new Date(h.at)) / 60_000)} min` : 'no reading yet');
  return `${text(h.machine)}  ${parts.join(' · ')}`;
}

// a reading comes from any machine: numbers print only when they are numbers, names lose control characters (as SQL's cb._host_text)
const num = (x: unknown) => (typeof x === 'number' ? String(x) : '?');
const text = (x: unknown) => String(x ?? '?').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 40);

/** cb hosts: the line, then every disk, the largest processes and the running test clusters. */
export function hostDetail(h: HostRow): string {
  const r = h.reading ?? {}, out = [hostLine(h)];
  const disks = Array.isArray(r.disks) ? r.disks : [];
  if (disks.length) out.push(`  disks: ${disks.map((d: any) => (d.error ? `${text(d.label)} unreadable (${text(d.error)})` : `${text(d.label)} ${num(d.free_pct)}% free (${num(d.free_gb)} GB)`)).join(', ')}`);
  if (Array.isArray(r.top) && r.top.length) out.push(`  largest: ${r.top.map((p: any) => `${text(p.name)} ×${num(p.count)} ${num(p.mb)} MB`).join(', ')}`);
  if (typeof r.test_clusters === 'number') out.push(`  test clusters running: ${r.test_clusters}`);
  if (h.pending) out.push(`  reading ${h.pending} lately: the state changes after enough readings in a row agree`);
  return out.join('\n');
}
