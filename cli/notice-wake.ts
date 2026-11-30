// When the relay reads after a board notice (#4935, #3219). A read follows QUIET_MS without a further notice, so a
// burst is one read. Notices that never leave that gap still get a read MAX_MS after the first one not yet read:
// waiting only for quiet, a busy board was read by the 30 s poll alone. Two notice reads start at least FLOOR_MS apart
// (#4931), and each wake cycle adds random jitter up to JITTER_MS (#3219) so a machine's relays spread their reads
// instead of hitting the worker API's per-key slot cap in lockstep.
const QUIET_MS = 250, MAX_MS = 1000, FLOOR_MS = 1000;
export const JITTER_MS = 500;

export type WakeOpts = { jitterMs?: number; random?: () => number };

/** The notice handler: call it for every notice; read runs when one is due, and always after the last notice. */
export function noticeWake(read: () => unknown, o: WakeOpts = {}): () => void {
  const jitterMs = Math.max(0, o.jitterMs ?? JITTER_MS);
  const random = o.random ?? Math.random;
  let first: number | null = null, last = -Infinity, jitter = 0, timer: NodeJS.Timeout | undefined;
  return () => {
    const now = Date.now();
    if (first === null) {
      first = now;
      const r = random();
      jitter = jitterMs > 0 ? Math.min(jitterMs, Math.max(0, Math.floor(r * (jitterMs + 1)))) : 0;
    }
    const due = Math.max(Math.min(now + QUIET_MS, first + MAX_MS), last + FLOOR_MS) + jitter;
    clearTimeout(timer);
    timer = setTimeout(() => { first = null; last = Date.now(); read(); }, Math.max(0, due - now));
  };
}

/** Recognized project-scoped 'cb' channel payload: "<scoped_table>:<project_slug>".
 *  Matches the 5 tables cb.notify() scopes in db/schema.sql and cb.slug()'s [a-z0-9_.-]+ character set. */
const SCOPED_PAYLOAD = /^(tasks|events|epics|huddles|memories):([a-z0-9_.-]+)$/;

/** #3219: true when a 'cb' channel notice may affect a relay bound to myProject.
 *  Skips ONLY when myProject is non-empty and payload is a complete recognized "<scoped_table>:<project_slug>" whose
 *  project differs from myProject. Bare tables, wildcards, unknown tables, extra colons, whitespace, empty or
 *  unrecognized payloads, and unbound/unvouched relays (myProject null/empty) always fail open (return true). */
export function noticeForProject(payload: unknown, myProject: string | null | undefined): boolean {
  if (!myProject) return true;
  if (typeof payload !== 'string') return true;
  const m = SCOPED_PAYLOAD.exec(payload);
  if (!m) return true;
  return m[2] === myProject;
}

/** #3219: the bare table name from a recognized scoped 'cb' payload ("events:claude-board" -> "events") for web SSE and Telegram. */
export function tableOf(payload: string): string {
  const m = SCOPED_PAYLOAD.exec(payload);
  return m ? m[1]! : payload;
}
