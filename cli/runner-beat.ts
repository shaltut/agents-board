export const RUNNER_BEAT_MS = 30_000;
export const RUNNER_BEAT_STALE_MS = 3 * 60_000;

/** A runner that cannot confirm a beat must stop holding jobs; the board requeues them after the same stale window. */
export function createBeatWatch(o: { onStale: () => void; staleMs?: number }) {
  let stale = false;
  const timeout = o.staleMs ?? RUNNER_BEAT_STALE_MS;
  const expire = () => { stale = true; o.onStale(); };
  let timer = setTimeout(expire, timeout);
  const reset = () => { clearTimeout(timer); timer = setTimeout(expire, timeout); };
  return {
    beat() { if (!stale) reset(); },
    stop() { clearTimeout(timer); },
  };
}
