// The one way a client process gets a connection call() (cli/board.ts) runs on: the transport choice (transport.ts,
// page 3222 3.8) with the seat's relay in front of it. A file of its own: board.ts is imported by transport's users,
// and the hooks and cb import this one.
import { join } from 'node:path';
import { connect, databaseUrl } from '../server/db.ts';
import { apiBoard } from './board.ts';
import { openBridge } from './bridge.ts';
import { releaseSha } from './release.ts';
import { chooseTransport, type Kind } from './transport.ts';

type Seat = { key: string; who?: { machine: string; pane: string } };

/** The seat's relay when it serves the same board (its connection is open), else a connection of this process's own:
 *  the worker API with this kind's key, or the database. The relay names the board it serves by the same address: the
 *  board's in API mode, the database's otherwise. app names a database connection. A board address with no key throws:
 *  the API never falls back to the database. code is the commit the API is told this process runs; without one it is an
 *  installed release's, else 'unknown'. Nothing here starts a child process, which a hook must never do (#4482). */
export async function openBoard(o: { app: string; kind?: Kind; seat?: Seat; code?: string }): Promise<any> {
  const t = chooseTransport(o.kind ?? 'machine');
  const url = t.mode === 'api' ? t.url : databaseUrl();
  const relay = o.seat ? await openBridge(o.seat.key, url, o.seat.who).catch(() => null) : null;
  if (relay) return relay;
  if (t.mode === 'db') return connect(url, { app: o.app, max: 1 });
  return apiBoard({ url, keyFile: t.keyFile, code: o.code ?? releaseSha(join(import.meta.dirname, '..')) ?? 'unknown', kind: o.kind });
}
