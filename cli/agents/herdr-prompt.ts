// #6667: `herdr agent prompt <name> <text>` carries the whole text as one program argument. Linux refuses one over 128 KB
// (MAX_ARG_STRLEN: spawn fails E2BIG) and Windows a command line over 32767 characters (ENAMETOOLONG), and the relay never
// moves past a push that fails: four Codex seats got nothing for hours behind one too-big read. So the adapters that
// deliver through herdr (codex, agy, pi) send a long text in parts, in order, each small enough for every platform.
// Pure: no database, no spawn.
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

/** Throws UndeliverableError when herdr could not be started because its arguments were too big. The message names the
 *  system code only: never the text. */
export function refuseTooBig(r: { error?: unknown }): void {
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'E2BIG' || code === 'ENAMETOOLONG')
    throw new UndeliverableError(`the text is too big for one herdr call (${code}), even in parts of ${PROMPT_MAX_BYTES} bytes`);
}

/** Sends the text's parts one after another through send, which throws on a failure (the relay then keeps the lines and
 *  tries again; parts already sent go again with them: a repeat, never a loss). An unconfirmed part does not stop the
 *  rest; the first such result is returned. */
export async function sendInParts(text: string, raw: boolean | undefined,
  send: (part: string) => DeliveryResult | Promise<DeliveryResult>): Promise<DeliveryResult> {
  let first: DeliveryResult;
  for (const part of promptParts(text, { raw })) {
    const r = await send(part);
    if (r?.unconfirmed && !first) first = r;
  }
  return first;
}
