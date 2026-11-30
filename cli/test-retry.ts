// #4433: recognize Node's file-load failures, not EBUSY assertions inside a running test.
import { resolve } from 'node:path';
import { summarize } from './summary.ts';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const clean = (line: string) => line.replace(ANSI, '').replace(/\r$/, '');
const name = (line: string) => /^\s*✖ (.+?) \(\d+(?:\.\d+)?ms\)\s*$/.exec(clean(line))?.[1]
  ?? /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/.exec(clean(line))?.[1];
const pathKey = (file: string) => {
  const p = file.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
};

/** Only paths from the original command are candidates; log text never supplies a new argument. */
export function ebusyFiles(lines: Iterable<string>, files: string[], cwd: string): string[] {
  const find = (path: string) => files.find((f) => pathKey(path) === pathKey(f) || pathKey(path) === pathKey(resolve(cwd, f)));
  const busy = new Set<string>(), load = new Set<string>();
  let error = false, died = false;
  for (const raw of lines) {
    const line = clean(raw), text = line.replace(/^# ?/, '');
    if (/^Error: EBUSY: .*\bopen\b.*[\\/]node_modules[\\/]/.test(text)) { error = true; died = false; }
    if (error && /^Node\.js v\d/.test(text)) died = true;
    const failed = name(line);
    if (failed !== undefined) {
      const file = find(failed);
      if (file && error && died) busy.add(file);
      error = died = false;
    } else if (/^\s*(?:[✔﹣]|ok \d+ -)/.test(line)) error = died = false;
    const location = /^test at (.+):1:1$/.exec(text)?.[1]
      ?? /^\s*location: ['"]?(.+?):1:1['"]?\s*$/.exec(text)?.[1];
    const file = location && find(location);
    if (file) load.add(file);
  }
  return files.filter((file) => busy.has(file) && load.has(file));
}

const KEYS = ['pass', 'fail', 'cancelled', 'skipped', 'todo'] as const;
type Counts = Record<typeof KEYS[number], number>;
function counts(output: string): Counts | null {
  const c: Partial<Counts> = {};
  for (const raw of output.split('\n')) {
    const m = /^(?:ℹ|#)?\s*(pass|fail|cancelled|skipped|todo)\s+(\d+)$/.exec(clean(raw).trim());
    if (m) c[m[1] as keyof Counts] = Number(m[2]);
  }
  return c.pass === undefined || c.fail === undefined || c.skipped === undefined ? null
    : { pass: c.pass, fail: c.fail, skipped: c.skipped, cancelled: c.cancelled ?? 0, todo: c.todo ?? 0 };
}

type Step = { code: number | null; stopped: boolean; timedOut: boolean; startFailed: boolean };
type Attempt<R> = { r: R; out: string };

/** Retry each original load-failed file once, replacing its one failed-file count with the retry's counts. */
export async function retryEbusy<R extends Step>(first: Attempt<R>, argv: string[], files: string[], cwd: string,
  lines: Iterable<string>, run: (argv: string[], file: string) => Promise<Attempt<R>>, stopped: () => boolean) {
  const total = counts(first.out);
  const inputs = [...new Set(files.length ? files : argv.slice(1).filter((a) => /\.test\.[cm]?[jt]sx?$/.test(a)))];
  const node = /^(?:node|node\.exe)$/i.test(argv[0]?.replace(/\\/g, '/').split('/').at(-1) ?? '');
  if (!node || !argv.includes('--test') || !total || first.r.code === 0 || first.r.code === null
      || first.r.stopped || first.r.timedOut || first.r.startFailed || inputs.some((f) => !argv.includes(f)))
    return { ...first, retried: [] as string[] };
  const candidates = ebusyFiles(lines, inputs, cwd);
  if (!candidates.length || total.fail < candidates.length) return { ...first, retried: [] as string[] };
  let output = first.out, failure: R | undefined;
  const retried: string[] = [];
  for (const file of candidates) {
    if (stopped()) return { r: { ...first.r, stopped: true }, out: output, retried };
    const next = await run(argv.filter((a) => !inputs.includes(a) || a === file), file);
    retried.push(file);
    const c = counts(next.out);
    const passed = next.r.code === 0 && !next.r.stopped && !next.r.timedOut && !next.r.startFailed
      && c !== null && c.pass > 0 && c.fail === 0 && c.cancelled === 0;
    if (passed) output = output.split('\n').filter((line) => {
      const n = name(line);
      return n === undefined || (pathKey(n) !== pathKey(file) && pathKey(n) !== pathKey(resolve(cwd, file)));
    }).join('\n');
    else failure ??= { ...next.r, code: next.r.code || 1 };
    if (c) {
      total.fail--;
      for (const key of KEYS) total[key] += c[key];
      if (!passed && c.fail === 0 && c.cancelled === 0) total.fail++; // exit 0 with no tests is no recovery
    }
    output += `\n${next.out}`;
    if (next.r.stopped || next.r.timedOut || next.r.startFailed) { failure = next.r; break; }
  }
  output += '\n' + KEYS.map((key) => `ℹ ${key} ${total[key]}`).join('\n');
  const s = summarize(output);
  return { r: failure ?? { ...first.r, code: s.failed === 0 && s.named === 0 ? 0 : first.r.code }, out: output, retried };
}
