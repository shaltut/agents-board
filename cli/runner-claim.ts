// One claim round of the runner (cli/runner.ts): fill its free slots from the queue. A file of its own so the rule is tested
// without starting a runner.

/** freeSlot / freeLane: the lowest free slot, and the lowest DB lane no job holds and none is set aside (undefined: none).
 *  dbOk: free memory allows a DB job now (#6673). onePerRound: the memory check is on, so a round takes one DB job at most:
 *  jobs claimed together all saw one memory reading, and their stacks take their memory only once they are up (rv455).
 *  round: what this round has taken, kept across the claim loop's repeats within one round. */
export type FillOpts = {
  freeSlot: () => number | undefined;
  freeLane: () => number | undefined;
  dbOk: boolean;
  onePerRound: boolean;
  stopping: () => boolean;
  claim: (allowDb: boolean) => Promise<any>;
  start: (slot: number, j: any, lane: number | undefined) => void;
};

export async function fillSlots(o: FillOpts, round: { db: boolean }): Promise<void> {
  while (!o.stopping()) {
    const slot = o.freeSlot();
    if (slot === undefined) return;
    const lane = o.freeLane();
    const j = await o.claim(lane !== undefined && o.dbOk && !(o.onePerRound && round.db));
    if (!j) return;
    if (j.db === true) round.db = true;
    o.start(slot, j, j.db === true ? lane : undefined); // a job claimed as a drain began still runs: the drain waits for it
  }
}
