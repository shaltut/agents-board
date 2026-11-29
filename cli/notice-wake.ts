// When the relay reads after a board notice (#4935). A read follows QUIET_MS without a further notice, so a burst is
// one read. Notices that never leave that gap still get a read MAX_MS after the first one not yet read: waiting only
// for quiet, a busy board was read by the 30 s poll alone. And two notice reads start at least FLOOR_MS apart: over the
// worker API every read of every seat counts against one limit a minute for the whole machine (#4931).
const QUIET_MS = 250, MAX_MS = 1000, FLOOR_MS = 1000;

/** The notice handler: call it for every notice; read runs when one is due, and always after the last notice. */
export function noticeWake(read: () => unknown): () => void {
  let first: number | null = null, last = -Infinity, timer: NodeJS.Timeout | undefined;
  return () => {
    const now = Date.now();
    first ??= now;
    const due = Math.max(Math.min(now + QUIET_MS, first + MAX_MS), last + FLOOR_MS);
    clearTimeout(timer);
    timer = setTimeout(() => { first = null; last = Date.now(); read(); }, due - now);
  };
}
