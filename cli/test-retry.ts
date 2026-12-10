// #4433: recognize Node's file-load failures, not EBUSY assertions inside a running test.
import { resolve } from 'node:path';
import { summarize } from './summary.ts';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const clean = (line: string) => line.replace(ANSI, '').replace(/\r$/, '');
const name = (line: string) => /^\s*✖ (.+?) \(\d+(?:\.\d+)?ms\)\s*$/.exec(clean(line))?.[1]
  ?? /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/.exec(clean(line))?.[1];
// Windows directories may be case-sensitive too. An inexact spelling stays failed rather than choosing another file.
const pathKey = (file: string) => file.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');

const BOOLEAN_OPTIONS = new Set(['--test', '--test-force-exit', '--test-only', '--test-update-snapshots',
  '--experimental-test-coverage', '--no-warnings', '--enable-source-maps', '--experimental-strip-types',
  '--no-experimental-strip-types', '--experimental-transform-types', '--no-experimental-transform-types']);
const VALUE_OPTIONS = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader', '--conditions', '-C',
  '--env-file', '--env-file-if-exists', '--test-reporter', '--test-reporter-destination', '--test-name-pattern',
  '--test-skip-pattern', '--test-timeout', '--test-concurrency', '--test-isolation', '--test-shard']);

// Parse all original explicit operands, including fixed recipe files. Unknown layouts are ineligible for recovery.
function testOperands(argv: string[]): { inputs: string[]; prefix: string[] } | null {
  const positions = new Set<number>();
  let ended = false, filesStarted = false, testMode = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!ended && !filesStarted && arg === '--') { ended = true; continue; }
    if (!ended && arg.startsWith('-')) {
      if (filesStarted) return null;
      if (BOOLEAN_OPTIONS.has(arg)) { if (arg === '--test') testMode = true; continue; }
      if (/^--[\w-]+=/.test(arg)) continue;
      if (VALUE_OPTIONS.has(arg) && argv[i + 1] !== undefined) { i++; continue; }
      return null;
    }
    if (!/\.[cm]?[jt]sx?$/.test(arg) || /[*?\[\]{}]/.test(arg)) return null;
    filesStarted = true;
    positions.add(i);
  }
  return testMode ? { inputs: [...new Set([...positions].map((i) => argv[i]!))], prefix: argv.filter((_, i) => !positions.has(i)) } : null;
}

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
const COUNT_LINE = /^(?:ℹ|#)?\s*(pass|fail|cancelled|skipped|todo)\s+(\d+)$/;
// #6730: summaries add every count block up, so the retried output keeps only the totals block appended below
const withoutCounts = (output: string) => output.split('\n').filter((raw) => !COUNT_LINE.test(clean(raw).trim())).join('\n');
function counts(output: string): Counts | null {
  const c: Partial<Counts> = {};
  for (const raw of output.split('\n')) {
    const m = COUNT_LINE.exec(clean(raw).trim());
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
  const operands = testOperands(argv);
  const node = /^(?:node|node\.exe)$/i.test(argv[0]?.replace(/\\/g, '/').split('/').at(-1) ?? '');
  if (!node || !operands || !total || first.r.code === 0 || first.r.code === null
      || first.r.stopped || first.r.timedOut || first.r.startFailed || files.some((f) => !operands.inputs.includes(f)))
    return { ...first, retried: [] as string[] };
  const { inputs, prefix } = operands;
  const candidates = ebusyFiles(lines, inputs, cwd);
  if (!candidates.length || total.fail < candidates.length) return { ...first, retried: [] as string[] };
  let output = withoutCounts(first.out), failure: R | undefined;
  const retried: string[] = [];
  for (const file of candidates) {
    if (stopped()) return { r: { ...first.r, stopped: true }, out: output, retried };
    const next = await run([...prefix, file], file);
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
    output += `\n${withoutCounts(next.out)}`;
    if (next.r.stopped || next.r.timedOut || next.r.startFailed) { failure = next.r; break; }
  }
  output += '\n' + KEYS.map((key) => `ℹ ${key} ${total[key]}`).join('\n');
  const s = summarize(output);
  return { r: failure ?? { ...first.r, code: s.failed === 0 && s.named === 0 ? 0 : first.r.code }, out: output, retried };
}
