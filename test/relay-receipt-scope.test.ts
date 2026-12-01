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

test('#5190 review: pending SQL receipt persists only its event cursor and fault timestamp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-receipt-pending-')), file = join(dir, 'receipt');
  const key = seatKey('testbox', 'p-pending');
  const receipt = { key, at: Date.now(), after: 42, sql_at: Date.now(),
    scope: { machine: 'testbox', pane: 'p-pending', actor: 'W1@testbox', project: 'demo' },
    marks: [{ fn: 'relay_hold' as const, args: { machine: 'testbox', pane: 'p-pending', from_event: null } }] };
  try {
    writeReceipt(file, receipt);
    assert.deepEqual(readReceipt(file, key), { receipt });
    assert.throws(() => writeReceipt(file, { ...receipt, after: 'body' } as any), /invalid delivery receipt scope/);
    assert.throws(() => writeReceipt(file, { ...receipt, sql_at: 'token' } as any), /invalid delivery receipt scope/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
