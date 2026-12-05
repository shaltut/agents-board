// #6673: how much memory this machine can still give a new DB test stack, in MB, and whether that is too little. The runner
// starts no DB-lane job below runner.json's minFreeMb: on the PC 8 itest stacks beside a seat's own stacks took free RAM
// under 10 GB. os.freemem() is right only on Windows (the available physical memory). On Linux it is MemFree, which leaves
// out the page cache the kernel hands back at once (MemAvailable counts it); on macOS it is the free pages alone, a few
// hundred MB on a busy Mac. Container memory needs no reading of its own: a running container's memory is the host's (on
// Windows and macOS, Docker Desktop's VM process holds it), so it is already out of these numbers. Stdlib only.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';

const MB = 1024 * 1024;
export type MemSources = { platform: string; meminfo: () => string; vmStat: () => string; free: () => number; total: () => number };
const real: MemSources = {
  platform: process.platform,
  meminfo: () => readFileSync('/proc/meminfo', 'utf8'),
  vmStat: () => execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }),
  free: freemem,
  total: totalmem,
};

/** Linux: MemAvailable in MB, or null when the kernel has none (before 3.14). */
export function linuxAvailableMb(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+) kB/m.exec(meminfo);
  return m ? Math.floor(Number(m[1]) / 1024) : null;
}

/** macOS: the total less what Activity Monitor calls used (app memory, that is anonymous less purgeable pages, plus wired
 *  and compressed). A vm_stat with no anonymous pages line: free + inactive + speculative. Null when it is not vm_stat. */
export function macAvailableMb(vmStat: string, totalBytes: number): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1]);
  const n = (label: string) => { const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, 'm').exec(vmStat); return m ? Number(m[1]) : null; };
  if (!page) return null;
  const anon = n('Anonymous pages'), purge = n('Pages purgeable'), wired = n('Pages wired down'), comp = n('Pages occupied by compressor');
  if (anon !== null && purge !== null && wired !== null && comp !== null) {
    return Math.max(0, Math.floor((totalBytes - (anon - purge + wired + comp) * page) / MB));
  }
  const free = n('Pages free'), inactive = n('Pages inactive'), spec = n('Pages speculative');
  return free === null || inactive === null ? null : Math.floor((free + inactive + (spec ?? 0)) * page / MB);
}

/** Free memory in MB, by the OS's own measure; os.freemem when that cannot be read (never a refusal for a read). */
export function freeMemoryMb(src: MemSources = real): number {
  const fallback = Math.floor(src.free() / MB);
  try {
    if (src.platform === 'linux') return linuxAvailableMb(src.meminfo()) ?? fallback;
    if (src.platform === 'darwin') return macAvailableMb(src.vmStat(), src.total()) ?? fallback;
  } catch {}
  return fallback;
}

/** 16384 → "16", 9830 → "9.6": GB with one decimal, none when whole. */
export const gb = (mb: number) => (mb / 1024).toFixed(1).replace(/\.0$/, '');

/** The free memory a DB job needs now: the minimum, or 1 GB more once DB jobs are held (held), so memory sitting at the minimum
 *  does not start a job and hand it back every round (rv455). 0: no check. */
export const RESUME_MARGIN_MB = 1024;
export const needMb = (minMb: number, held = false) => (minMb > 0 && held ? minMb + RESUME_MARGIN_MB : minMb);

/** Why no DB job starts now, or null: free memory is at or above what is needed (needMb), or the minimum is 0 (off). */
export function memoryHeld(freeMb: number, minMb: number, held = false): string | null {
  const need = needMb(minMb, held);
  if (minMb <= 0 || freeMb >= need) return null;
  return freeMb >= minMb
    ? `free memory ${gb(freeMb)} GB is under the ${gb(need)} GB this runner waits for before it starts DB jobs again (runner.json minFreeMb, plus 1 GB once it held them)`
    : `free memory ${gb(freeMb)} GB is under the ${gb(minMb)} GB this runner keeps free (runner.json minFreeMb)`;
}

/** The minimum: runner.json's minFreeMb, else 16 GB, or a quarter of the machine's memory when that is less (a 32 GB Mac
 *  would otherwise never start a DB job). */
export function minFreeMbFor(fromFile: number | undefined, totalBytes: number): number {
  return fromFile ?? Math.min(16384, Math.floor(totalBytes / MB / 4));
}
