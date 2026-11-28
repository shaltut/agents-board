// How the seat's relay reaches the board (#3222 S3 part 2b, page 3222 3.4 and 3.8): the database as before, or the
// worker API with this machine's key, where it opens no database connection and never falls back to one. A file of its
// own: relay.ts runs on import.
import { apiBoard } from './board.ts';
import { withConnectRetry } from './connect-retry.ts';
import { chooseTransport, type Transport } from './transport.ts';
import { connect, databaseUrl } from '../server/db.ts';

/** board: what the relay's own calls run on. forward: where the bridge sends cb's calls, with no retry of its own (cb
 *  has one). url: the address cb names to the bridge, so the two are on one board. db or api, never both. */
export function openRelayBoard(via: Transport, o: { app: string; code: string }) {
  if (via.mode === 'db') {
    const db = connect(undefined, { app: o.app, max: 1 }); // check() runs one at a time (busy); LISTEN has its own
    return { board: db as any, forward: db as any, url: databaseUrl(), db, api: null };
  }
  const api = apiBoard({ url: via.url, keyFile: via.keyFile, code: o.code });
  // a call the board did not take (too many at once from this machine's key, a restart) is sent again: a delivery mark
  // that is lost has the same lines pushed again
  return { board: withConnectRetry(api), forward: api as any, url: via.url, db: null, api };
}

/** True when this machine's way to the board is now another one that can be used: the relay then restarts. A choice that
 *  cannot be used (a board address with no key) keeps the running relay as it is. */
export function transportChanged(was: Transport, choose: () => Transport = () => chooseTransport('machine')): boolean {
  let now: Transport;
  try { now = choose(); } catch { return false; }
  return JSON.stringify(now) !== JSON.stringify(was);
}

type Streams = Pick<ReturnType<typeof apiBoard>, 'events'>;

/** The board's notices for as long as the relay runs. Never awaited: a proxy may fail or buffer /w/v1/events while
 *  calls work, and the relay's 30 s read then still delivers; the client retries without a word, so it is said here. A
 *  stream the board refuses is tried again, so a replaced key needs no restart. */
export function followStream(api: Streams, channels: string[], on: (channel: string, data: string) => void,
  say: (m: string) => void, o: { quietMs?: number; againMs?: number } = {}) {
  const quietMs = o.quietMs ?? 10_000, againMs = o.againMs ?? 30_000;
  let opened = false, stream: { close: () => void }, later: NodeJS.Timeout | undefined;
  const open = () => {
    stream = api.events(channels, (channel, data) => { if (channel === 'listen') opened = true; on(channel, data); }, {
      refused: (e) => {
        say(`the board refused the notice stream (${e.message}): trying again in ${againMs / 1000} s`);
        later = setTimeout(open, againMs);
      },
    });
  };
  open();
  const quiet = setTimeout(() => {
    if (!opened) say(`the board's notice stream has not opened in ${quietMs / 1000} s: reading every 30 s, and still trying it. If this stays, check that the proxy passes /w/v1/events unbuffered`);
  }, quietMs);
  return { close: () => { clearTimeout(quiet); clearTimeout(later); stream.close(); } };
}
