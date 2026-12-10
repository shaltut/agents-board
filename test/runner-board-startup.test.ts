import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boardHello } from '../cli/runner-board.ts';

test('a board registration that never settles is bounded by the startup timeout', { timeout: 100 }, async () => {
  const cfg: any = { name: 'pc', slots: 1, dbLanes: 0, projects: {} };
  const board = () => new Promise(() => {});
  await assert.rejects(boardHello(board as any, 'pc', 'http://127.0.0.1:1', '{}', cfg, () => {}, 10), /startup.*timed out/);
});
