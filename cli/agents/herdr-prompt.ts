// #6667: `herdr agent prompt <name> <text>` carries the whole text as one program argument. Linux refuses one over 128 KB
// (MAX_ARG_STRLEN: spawn fails E2BIG) and Windows a command line over 32767 characters (ENAMETOOLONG), and the relay never
// moves past a push that fails: four Codex seats got nothing for hours behind one too-big read. So the adapters that
// deliver through herdr (codex, agy, pi) send a long text in parts, in order, each small enough for every platform.
// Pure: no database, no spawn.
import { createHash } from 'node:crypto';
import type { DeliveryResult } from './types.ts';

/** The most UTF-8 bytes one herdr argument carries. A UTF-8 byte count is never below the UTF-16 length, and Windows
 *  quoting at most doubles it (every `"` becomes `\"`), so a part stays under Windows' 32767 with room for the rest of
 *  the command line; Linux's 128 KB is far above it. */
export const PROMPT_MAX_BYTES = 12 * 1024;
// room for the "continued, part k of n" line every later part of a board text starts with
const PART_LINE_ROOM = 64;
// a cut line's later pieces start indented, as relay.ts indents every continuation line of someone's text, so none of
// it can start a line of its own and pass for a header
const PAD = '    ';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** The parts a text is sent in: [text] when it fits. Cut at line ends; a line longer than a part is cut between characters.
 *  raw (Ahmed's own typed words): the exact text in pieces, nothing added. Otherwise a board text: a cut line's later
 *  pieces are indented and every part after the first starts with a line that says which part it is. */
export function promptParts(text: string, o: { raw?: boolean; max?: number } = {}): string[] {
  const max = o.max ?? PROMPT_MAX_BYTES;
  if (bytes(text) <= max) return [text];
  const room = o.raw ? max : max - PART_LINE_ROOM, pad = o.raw ? '' : PAD;
  const pieces: string[] = [];
  for (const line of text.split('\n')) {
    if (bytes(line) <= room) { pieces.push(line); continue; }
    let cur = '', n = 0;
    for (const ch of line) { // by code point: a character is never split
      const b = bytes(ch);
      if (n + b > room) { pieces.push(cur); cur = pad; n = bytes(pad); }
      cur += ch; n += b;
    }
    pieces.push(cur);
  }
  // Packing joins pieces with the line end that stood between them. Two pieces of one cut line are never joined: the
  // first is full (its next character did not fit), so the second, at least that character long, cannot follow it.
  const parts: string[] = [];
  let cur: string | undefined, n = 0;
  for (const p of pieces) {
    const b = bytes(p);
    if (cur !== undefined && n + 1 + b <= room) { cur += '\n' + p; n += 1 + b; continue; }
    if (cur !== undefined) parts.push(cur);
    cur = p; n = b;
  }
  if (cur !== undefined) parts.push(cur);
  return o.raw ? parts : parts.map((p, k) => (k ? `[Agents Board] continued, part ${k + 1} of ${parts.length}:\n${p}` : p));
}

/** A delivery that can never succeed as it is: the system refused to start herdr with this argument (E2BIG, ENAMETOOLONG).
 *  The relay does not try the same text again (cli/relay.ts) and the board shows the seat stuck. */
export class UndeliverableError extends Error {
  readonly permanent = true;
}

/** Throws UndeliverableError when herdr could not be started because the system refused its command line. The message
 *  names the system code only, never the text, and fits the 120 characters the relay logs (cli/relay.ts). #6702: the
 *  text already goes in parts, so this is the arguments and the environment together (Linux and macOS count both: a very
 *  large environment variable where the relay runs can do it), not a text "too big even in parts". */
export function refuseTooBig(r: { error?: unknown }): void {
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'E2BIG' || code === 'ENAMETOOLONG')
    throw new UndeliverableError(`herdr could not start (${code}): arguments plus environment over the system limit; parts are max ${PROMPT_MAX_BYTES} bytes`);
}

/** Where a text's parts stopped when one failed (#6702). One per adapter: a relay serves one seat, and the seat is in the
 *  key anyway. A restarted seat comes with a new relay, so with a new state. */
export type PartResume = { key?: string; next: number; first?: DeliveryResult };
export const partResume = (): PartResume => ({ next: 0 });

/** Sends the text's parts one after another through send, which throws on a failure (the relay then keeps the lines and
 *  tries again). With resume, a retry of the same lines to the same seat starts at the part that failed: the parts that
 *  went through are not sent again (a seat blocked at part 3 got parts 1 and 2 again on every poll). Other lines (new
 *  messages came meanwhile) start at part 1: a repeat, never a loss. An unconfirmed part does not stop the rest, and it
 *  counts as sent: it may be in the input box already, and is never pasted twice. The first such result is returned. */
export async function sendInParts(text: string, raw: boolean | undefined,
  send: (part: string) => DeliveryResult | Promise<DeliveryResult>,
  resume?: { state: PartResume; seat: string }): Promise<DeliveryResult> {
  const parts = promptParts(text, { raw });
  const key = resume && createHash('sha1').update(`${resume.seat}\n${raw ? 'raw' : 'board'}\n${text}`).digest('hex');
  const same = resume && resume.state.key === key;
  let k = same ? resume.state.next : 0;
  // #6702: an unconfirmed part before the failure is kept with the place, so the retry that finishes still returns it
  let first: DeliveryResult = same ? resume.state.first : undefined;
  if (resume) Object.assign(resume.state, { key, next: k, first });
  for (; k < parts.length; k++) {
    const r = await send(parts[k]!);
    if (r?.unconfirmed && !first) first = r;
    if (resume) Object.assign(resume.state, { next: k + 1, first });
  }
  if (resume) Object.assign(resume.state, { key: undefined, next: 0, first: undefined });
  return first;
}
