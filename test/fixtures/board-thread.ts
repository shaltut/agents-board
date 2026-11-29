// #4934: the board's server on a thread of the test process, for tests that wait on cb with spawnSync. Their own thread
// is stopped until cb ends, so a board on it could answer nothing. The thread takes the test's environment as it is
// when it starts (the test database), and posts the port it listens on, on this machine only.
import { parentPort } from 'node:worker_threads';
import type { AddressInfo } from 'node:net';

const { app } = await import('../../server/main.ts');
const { serve } = await import('@hono/node-server');
serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (at: AddressInfo) => parentPort!.postMessage(at.port));
