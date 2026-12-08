// #4787: whether a pane's tail ends in the CLI's own limit message. detectQuotaStop is broad and only tells; this is the
// narrow check a switch needs, so a seat whose own output quotes the words is not closed. A miss only means no switch.

// where the CLI's input area starts: a prompt glyph, or the edge of its box or rule
const INPUT = /^[ \t]*[>❯›│┃╭╰╌─━▌]/;
// a CLI prompt line at the left margin (or boxed with │/┃, or an empty indented prompt like agy's "  > ");
// excludes indented markdown blockquotes ("  > quote") inside a multiline prompt
const PROMPT = /^(?:[│┃][ \t]*)?[>❯›]|^[ \t]*[>❯›][ \t]*$/;
// fallback for a non-empty indented prompt (e.g. agy's "  > check ...") when no outer PROMPT is present
const INDENTED_PROMPT = /^[ \t]+[>❯›]/;
// box/rule chrome framing an input area
const CHROME = /^[ \t]*[│┃╭╰╌─━▌]/;
// what the CLIs put before what the agent itself says or runs
const OUTPUT = /^[ \t]*[●⏺•⎿]/;
// top-level (column-0) agent turn output, so indented bullets/markers quoted inside an indented prompt cannot reset inputAreaStart
const TOP_OUTPUT = /^[●⏺•]/;
// lines the limit message may wrap or continue over, plus a status line, before the input area
const MORE_LINES = 3;

/** An empty input line at the bottom of the screen. A draft, menu or unknown footer keeps the seat running. */
export function emptyInputPrompt(tail: string): boolean {
  // Keep the left margin: an indented prompt glyph can be part of a multiline draft.
  const lines = tail.trimEnd().split(/\r?\n/).filter((line) => line.trim());
  const prompt = lines.findLastIndex((line) => /^(?:[│┃]\s*)?[>❯›]\s*(?:[│┃])?$/.test(line));
  return prompt >= 0 && lines.slice(prompt + 1).every((line) =>
    /^[─━╰╯│┃\s]+$/.test(line) || /^\s*\? for shortcuts\s*$/i.test(line) || /^\s*gpt-[\w.-]+\b/i.test(line));
}

/** Index where the current input area (prompt + framing rules + footer) begins, or lines.length when none is present. */
function inputAreaStart(lines: string[]): number {
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (PROMPT.test(lines[i]!)) { at = i; break; }
  if (at < 0) {
    let lastOutput = -1;
    for (let i = lines.length - 1; i >= 0; i--) if (TOP_OUTPUT.test(lines[i]!)) { lastOutput = i; break; }
    for (let i = lastOutput + 1; i < lines.length; i++) if (INDENTED_PROMPT.test(lines[i]!)) { at = i; break; }
  }
  if (at < 0) for (let i = lines.length - 1; i >= 0; i--) if (CHROME.test(lines[i]!)) { at = i; break; }
  if (at < 0) return lines.length;
  while (at > 0 && CHROME.test(lines[at - 1]!)) at--;
  return at;
}

/** True when a line above the current input area (`at < inputAreaStart`) starts a banner block (at most MORE_LINES
 *  lines after `at` before the input area, with no agent output or input delimiter below `at`) and `match(block)` is
 *  true. Input-area continuation and footer lines are never considered as banner starts. */
export function atBannerBlock(tail: string, match: (block: string) => boolean): boolean {
  const lines = tail.split(/\r?\n/).filter((l) => l.trim());
  const end = inputAreaStart(lines);
  for (let at = Math.max(0, end - 1 - MORE_LINES); at < end; at++) {
    if (INPUT.test(lines[at]!)) continue;
    const below = lines.slice(at + 1);
    if (below.some((l) => OUTPUT.test(l))) continue;
    if (lines.slice(at + 1, end).some((l) => INPUT.test(l))) continue;
    if (match(lines.slice(at, end).join('\n'))) return true;
  }
  return false;
}

/** True when a line above the current input area (`at < inputAreaStart`) begins as banner says (anchored with ^;
 *  it may match across wrapped lines before the input area), at most MORE_LINES lines follow before the input area,
 *  and no agent output or input delimiter follows. Input-area continuation and footer lines are never scanned (#5062). */
export function atBannerSpot(tail: string, banner: RegExp): boolean {
  return atBannerBlock(tail, (block) => banner.test(block));
}
