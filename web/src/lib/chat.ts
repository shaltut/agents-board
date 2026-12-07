// The huddle thread as a chat (#6851). No imports: test/chat.test.ts runs it in node.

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
