// Runner summaries: turn a job's log into a short, masked board summary. Pure apart from logTail's file read.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const MAX = 1000;
const MAX_NAMES = 5;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const cut = (s: string, max = MAX) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

function shape(counts: { passed: number; failed: number; skipped: number; cancelled?: number; todo?: number }, names: string[]) {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  // cancelled and todo only when there are some: node:test lists cancelled tests with the failing ones
  const cancelled = counts.cancelled ? `${counts.cancelled} cancelled, ` : '';
  let text = `${counts.passed} passed, ${counts.failed} failed, ${cancelled}${counts.skipped} skipped${counts.todo ? `, ${counts.todo} todo` : ''}.`;
  if (counts.failed > 0 || counts.cancelled || unique.length) {
    const shown = unique.slice(0, MAX_NAMES).join('; ');
    const more = unique.length > MAX_NAMES ? `; and ${unique.length - MAX_NAMES} more` : '';
    text += ` Failing: ${shown}${more}`;
  }
  // failed: what did not pass (failed or cancelled) in the last count block; named: the failing names in the whole
  // output (counts are last-wins, names add up: an earlier block's failure shows only here). Both 0 = no test failed (#4417)
  return { text: cut(text), ran: counts.passed + counts.failed, failed: counts.failed + (counts.cancelled ?? 0), named: unique.length, skipped: counts.skipped, none: false };
}

// each line is cut to 2000 chars so the per-line regexes below cannot backtrack on a megabyte line
const split = (output: string) => output.replace(ANSI, '').replaceAll('\0', '').split(/\r?\n/).map((l) => l.slice(0, 2000));
const COUNT = /^\s*(?:\S{1,4}\s+)?(pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/;
// code-frame lines (a linted file's source: oxlint, prettier's `[error] 2 | code`, Babel's `> 12 | code`) stay off the
// board; so do pnpm's trailer lines, which would push the one real error out of the tail
const FRAME = /^\s*(?:\[\w+\]\s*)?>?\s*(?:\d+\s*[│|]|[│|·╭╰─])/;
const DROP = /ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL|^\s*Exit status \d+|^\s*WARN\s|^\s*(?:[A-Za-z]:)?[\\/]\S*:\s*$/;

// the last 5 lines that are not code frames or trailer lines; with nothing left but trailer lines, the last line that
// is not a code frame; '' when there is none
function lastLines(lines: string[]): string {
  const kept = lines.filter((l) => l.trim() && !FRAME.test(l));
  const tail = kept.filter((l) => !DROP.test(l)).slice(-5);
  return (tail.length ? tail : kept.slice(-1)).join('\n');
}

// node:test's closing block (tests, suites, pass ... todo, duration_ms) and vitest's (Test Files, Tests, Duration)
const CLOSING = /^\s*(?:\S{1,4}\s+)?(?:tests|suites|duration_ms)\s+[\d.]+\s*$|^\s*(?:Test Files|Tests|Duration)\s/;

/** Why a command that printed test counts still exited non-zero (#4417): its lines after the last count line
 *  (lefthook's `exit status 1` and the command it failed, a crash after the run), else its last lines that are not
 *  count lines (the counts follow in the summary anyway); '' for none. */
export function afterCounts(output: string): string {
  const lines = split(output);
  const isCount = (l: string) => COUNT.test(l) || CLOSING.test(l);
  const end = lines.findLastIndex(isCount);
  return lastLines(lines.slice(end + 1)) || lastLines(lines.filter((l) => !isCount(l)));
}

export type Summary = { text: string; ran: number | null; failed: number | null; named: number | null; skipped: number; none: boolean };

// #6697: vitest (passWithNoTests) and jest (--passWithNoTests) say this and exit 0 when no file matched
const NO_FILES = /^\s*No test files found, exiting with code \d+|^\s*No tests found, exiting with code \d+/;

type Counts = { passed: number; failed: number; skipped: number; cancelled: number; todo: number };
const zero = (): Counts => ({ passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0 });
const add = (a: Counts, b: Partial<Counts>) => { for (const k of Object.keys(a) as (keyof Counts)[]) a[k] += b[k] ?? 0; };
// "3 passed", "2 skipped" in a vitest or jest count line
const word = (line: string, w: string) => Number(new RegExp(`(\\d+) ${w}\\b`).exec(line)?.[1] ?? 0);
const byWords = (line: string): Partial<Counts> => ({ passed: word(line, 'passed'), failed: word(line, 'failed'), skipped: word(line, 'skipped'), todo: word(line, 'todo') });
// jest's warning headers use the same bullet as a failing test
const JEST_WARNING = /^(?:Validation|Deprecation) Warning:/;

/** The board summary for a log: counts and failing names for node:test / TAP / vitest / jest, else the last 5 lines that are not
 *  code frames or pnpm trailer lines. none: the tool said it found no test file (ran is then 0).
 *  #6730: every count block adds up (each vitest or jest run's line, each node:test block, across tools), so output where one run
 *  passed and another skipped everything never reads as nothing ran. A block is node:test's run of count lines: a key seen again
 *  starts the next one (the EBUSY retry leaves only its totals block, cli/test-retry.ts). */
export function summarize(output: string): Summary {
  const lines = split(output);
  const total = zero(), names: string[] = [];
  let found = false, block: Record<string, number> = {};
  const endBlock = () => {
    if (block.pass !== undefined || block.fail !== undefined || block.skipped !== undefined) {
      add(total, { passed: block.pass, failed: block.fail, skipped: block.skipped, cancelled: block.cancelled, todo: block.todo });
      found = true;
    }
    block = {};
  };
  const vitestRan = lines.some((l) => /^\s*Tests\s+(?:\d+ (?:failed|passed|skipped|todo)\b|no tests\s*$)/.test(l));
  const jestRan = lines.some((l) => /^\s*Tests:\s+.*\d+ total\s*$/.test(l));
  for (const l of lines) {
    const vt = /^\s*Tests\s+(\d+ (?:failed|passed|skipped|todo)\b.*|no tests)\s*$/.exec(l)?.[1];
    if (vt !== undefined) { add(total, byWords(vt)); found = true; }
    const jt = /^\s*Tests:\s+(.*\d+ total)\s*$/.exec(l)?.[1];
    if (jt !== undefined) { add(total, byWords(jt)); found = true; }
    const m = COUNT.exec(l);
    if (m) {
      if (block[m[1]!] !== undefined) endBlock();
      block[m[1]!] = Number(m[2]);
    }
    const name = /^\s*✖ (.+?) \(\d+(?:\.\d+)?ms\)\s*$/.exec(l)?.[1] ?? /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/.exec(l)?.[1]
      ?? (vitestRan ? /^\s*FAIL\s+(.+?)\s*$/.exec(l)?.[1] : undefined)
      ?? (jestRan ? /^\s*●\s+(.+?)\s*$/.exec(l)?.[1] : undefined);
    if (name && !JEST_WARNING.test(name)) names.push(name);
  }
  endBlock();
  if (found) return shape({ ...total, cancelled: total.cancelled || undefined, todo: total.todo || undefined }, names);
  const text = cut(lastLines(lines) || '(no output)'); // never an empty summary
  if (lines.some((l) => NO_FILES.test(l))) return { text, ran: 0, failed: 0, named: 0, skipped: 0, none: true };
  return { text, ran: null, failed: null, named: null, skipped: 0, none: false };
}

/** #6697: the words for a test run that ran nothing (every test skipped, no test file found, no test at all); null when tests ran
 *  or the output held no test counts (lint, build). The runner ends such a job failed unless its recipe says passIfNothingRan. */
export function nothingRan(s: Pick<Summary, 'ran' | 'skipped' | 'none'>): string | null {
  if (s.ran !== 0) return null;
  if (s.none) return 'nothing ran: no test file was found (check the file names and the recipe\'s folder).';
  if (s.skipped > 0) return `nothing ran: all ${s.skipped} skipped (a test that needs a database or a setting skips without it: does this recipe provide it?).`;
  return 'nothing ran: no test ran.';
}

const MASK = '[masked]';
const SAFE_LOGINS = new Set(['git', 'cb', 'opc', 'ubuntu', 'root', 'admin', 'postgres', 'ec2-user', 'azureuser', 'debian', 'deploy']);
const KEYED = /(?<![a-z0-9])[a-z0-9_]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|accountkey|token)["']?\s*[=:]\s*["']?([^\s<"',;]{6,})/gi;

/** Replaces what the board's cb._sensitive would refuse (patterns copied from db/schema.sql) with [masked]. */
export function mask(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g, MASK)
    .replace(/\bbearer\s+[a-z0-9._~+/=-]{20,}/gi, MASK)
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}[A-Za-z0-9._-]*/g, MASK)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY(?:-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY)?-*/g, MASK)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/gi, MASK)
    .replace(KEYED, (m, v: string) => (/[0-9!@#$%^&*+=/_.-]/.test(v) ? MASK : m))
    .replace(/--(?:password|passwd|secret|token|api-key)[ =][^\s<]+/gi, MASK)
    .replace(/\b[12][0-9]{9}\b/g, (m) => (m === '2147483647' || m === '2147483648' ? m : MASK))
    .replace(/([a-z0-9._%+-]+)@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi, (m, local: string) => (SAFE_LOGINS.has(local.toLowerCase()) ? m : MASK))
    .replace(/\+[0-9][0-9 -]{8,}[0-9]|\b05[0-9]{8}\b/g, MASK);
}

/** The last `bytes` of a file as text. */
export function logTail(path: string, bytes = 1_048_576): string {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}
