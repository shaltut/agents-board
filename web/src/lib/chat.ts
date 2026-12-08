// The huddle thread as a chat (#6851). No imports: test/chat.test.ts runs it in node.

// Keep boundaries and longest literal member selection in sync with cb._huddle_post.
const starts = /(?<![^\s(\[])@/gu
const ends = /^[\]).,!?;:]*(?:\s|$)/u
function memberAt(tail: string, members: readonly string[]) {
  let longest = ''
  for (const name of members) {
    if (name.length > longest.length && tail.startsWith(name) && ends.test(tail.slice(name.length))) longest = name
  }
  return longest
}

export function mentionSpans(text: string, members: readonly string[]) {
  const spans: { start: number; end: number }[] = []
  for (const { index: start } of text.matchAll(starts)) {
    if (spans.length && start < spans[spans.length - 1].end) continue
    const name = memberAt(text.slice(start + 1), members)
    if (name) spans.push({ start, end: start + 1 + name.length })
  }
  return spans
}

export function mentionAt(text: string, caret: number, members: readonly string[] = []) {
  const matches = Array.from(text.slice(0, caret).matchAll(starts))
  const start = matches.at(-1)?.index
  if (start === undefined) return null
  const query = text.slice(start + 1, caret)
  if (/\s/u.test(query) && !members.some(name => name.toLowerCase().startsWith(query.toLowerCase()))) return null
  const full = memberAt(text.slice(start + 1), members)
  const rest = /^[^\s,;!?()[\]]*/u.exec(text.slice(caret))![0].replace(/[.:]+$/u, '')
  return { start, end: full ? Math.max(caret, start + 1 + full.length) : caret + rest.length, query }
}

export function completeMention(text: string, token: { start: number; end: number }, member: string) {
  const tail = text.slice(token.end)
  const name = text.slice(0, token.start) + '@' + member
  if (tail && ends.test(tail)) return { text: name + tail, caret: name.length + (tail.startsWith(' ') ? 1 : 0) }
  return { text: name + ' ' + tail, caret: name.length + 1 }
}

/** Pages arrive newest first, each oldest to newest inside: the thread is them reversed and joined. */
export const joinPages = <L>(pages: readonly { lines: L[] }[]): L[] => pages.toReversed().flatMap((p) => p.lines)

/** A day separator goes before the first line and wherever the local date changes. */
export const newDay = (prev: string | undefined, at: string) => !prev || new Date(prev).toDateString() !== new Date(at).toDateString()

/** Lines after an id (the "N new below" pill, the first unread line); none when there is no mark yet. */
export const after = <L extends { id: number }>(lines: readonly L[], id: number | undefined): L[] =>
  id == null ? [] : lines.filter((l) => l.id > id)

/** What this browser last saw of a huddle: its line count and newest line id. */
export interface Seen { count: number; lastId: number }

/** Unread lines for the list. A huddle never opened here counts as all new only if it was opened after this browser
 *  started keeping marks (`since`): the first visit does not flag the whole week. */
export const unread = (seen: Seen | undefined, messages: number, openedAt: string, since: string) =>
  seen ? Math.max(0, messages - seen.count) : Date.parse(openedAt) > Date.parse(since) ? messages : 0
