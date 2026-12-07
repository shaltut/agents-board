// #4942: a relay runs detached with its output ignored, so an error nothing caught used to end it without a line anywhere.
// A file of its own: relay.ts runs on import.
import { isNetworkError } from './survive.ts';

const word = (v: unknown) => (typeof v === 'string' && /^\w{1,40}$/.test(v) ? v : '');
/** The error's name and code only. Its message is left out: an unknown error's may hold anything it was reading. */
const named = (e: any) => [word(e?.name), word(e?.code)].filter(Boolean).join(' ') || 'unknown error';

/** What the dying relay tries to say on the board: a few tries, as a restarting board takes a moment. Stops once another
 *  relay holds the seat. Returns a log line. */
async function tellBoard(tell: () => Promise<unknown>, taken: () => boolean): Promise<string> {
  for (let i = 0; i < 12; i++) {
    if (taken()) return 'another relay holds the seat: the board was not told';
    let limit: NodeJS.Timeout | undefined;
    try {
      // #6798: cb.relay_exit always has the row (it makes one for a pane with none): an answer is told
      await Promise.race([tell(), new Promise<never>((_, no) => { limit = setTimeout(() => no(new Error('no answer')), 5000); })]);
      return 'told the board';
    } catch (e: any) {
      if (e?.code === '42883') return 'the board is older than this code: not told';
      await new Promise((r) => setTimeout(r, 5000));
    } finally { clearTimeout(limit); }
  }
  return 'the board was not told: it did not take the call';
}

/** A lost connection that nothing awaited is logged and survived (cli/survive.ts's rule; a relay has nobody to restart
 *  it, so before it is up too). Any other uncaught error ends the relay, as Node would, but says so: the log gets where
 *  it broke, leaving() stops work and frees the seat once pending side effects settle, and the board is told why, so
 *  cb tick lists the seat. */
export function watchCrashes(o: { log: (m: string) => void; leaving: () => void | Promise<void>; tell: (why: string) => Promise<unknown>; taken: () => boolean }) {
  let dying = false;
  const handle = (e: any) => {
    if (isNetworkError(e)) return o.log(`lost the board connection: ${e?.message} (${e?.code ?? 'network'}); carrying on`);
    // Remove the complete header first: a multiline message can contain a convincing "    at ..." line.
    // Unknown/custom stack formats get no frames rather than copying any part of an exception's message.
    const message = String(e?.message ?? '');
    const header = String(e?.name ?? 'Error') + (message ? ': ' + message : '');
    const stack = String(e?.stack ?? '');
    const at = (stack.startsWith(header + '\n') ? stack.slice(header.length + 1) : '')
      .split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 12).join('\n');
    o.log(`crashed: ${named(e)}\n${at}`);
    if (dying) return;
    dying = true;
    const done = (said: string) => { o.log(said); process.exit(1); };
    try {
      const left = o.leaving(); // starts synchronously: no new work may begin after this handler
      Promise.resolve(left).then(() => tellBoard(() => o.tell(`crashed (${named(e)})`), o.taken))
        .then(done, () => done('the board was not told'));
    } catch { done('the board was not told'); }
  };
  process.on('uncaughtException', handle);
  process.on('unhandledRejection', handle);
}
