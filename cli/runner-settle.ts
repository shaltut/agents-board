// #6233: the first start after the runner was stopped exited on "orphan cleanup unconfirmed" while the processes of the jobs
// it had aborted were still dying (the second start, ten seconds later, came up). Cleanup is looked at again until the
// records settle or a deadline passes, then it gives up as before.
export type Settle = {
  reap: () => Promise<number>; // one reap of the state folder: how many processes it killed
  left: () => boolean; // records still kept after it
  say: (m: string) => void;
  waitMs: number;
  everyMs: number;
};

export async function settleOrphans(o: Settle): Promise<{ reaped: number; unsettled: boolean }> {
  let reaped = await o.reap();
  const until = Date.now() + o.waitMs;
  let said = false;
  while (o.left() && Date.now() < until) {
    if (!said) o.say(`orphan cleanup unconfirmed; looking again every ${o.everyMs / 1000} s for up to ${o.waitMs / 1000} s`);
    said = true;
    await new Promise((r) => setTimeout(r, Math.min(o.everyMs, Math.max(1, until - Date.now()))));
    reaped += await o.reap();
  }
  return { reaped, unsettled: o.left() };
}
