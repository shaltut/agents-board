import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatKey } from '../cli/bridge.ts';
import { readReceipt, writeReceipt, type DeliveryReceipt } from '../cli/relay-receipt.ts';

test('#5190: receipt scope preserves names accepted by SQL without allowing body/token or arbitrary mark functions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-receipt-scope-')), file = join(dir, 'receipt');
  const key = seatKey('testbox', 'p-scope');
  const receipt: DeliveryReceipt = { key, at: Date.now(), scope: { machine: 'testbox', pane: 'p-scope',
    actor: 'Synthetic Ω worker@testbox', project: 'demo' },
    marks: [{ fn: 'ask_delivered', args: { id: 1, upto: 2, delivered_to: 'Synthetic Ω worker@testbox', reminder: false } }] };
  try {
    assert.doesNotThrow(() => writeReceipt(file, receipt), 'SQL requires a nonblank actor; receipt validation must not add an ASCII-only rule');
    assert.deepEqual(readReceipt(file, key), { receipt });
    for (const injected of [
      { ...receipt, token: 'synthetic' },
      { ...receipt, marks: [{ fn: 'tell', args: { body: 'synthetic' } }] },
      { ...receipt, marks: [{ ...receipt.marks[0], args: { ...receipt.marks[0].args, body: 'synthetic' } }] },
    ]) assert.throws(() => writeReceipt(file, injected as DeliveryReceipt), /invalid delivery receipt scope/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
