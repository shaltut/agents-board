// #5190: after a paste, retain only the delivery marks so a replacement retries acknowledgement, never the paste.
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { seatKey } from './bridge.ts';

/** As far back as a relay's ordinary held copy; an older receipt must not advance a current seat's cursor. */
export const RECEIPT_MAX_AGE_MS = 24 * 60 * 60_000;
/** A failed acknowledgement gets this retry budget, then a receipt/fault handoff, rather than an OS socket wait. */
export const RECEIPT_RETRY_MS = 20_000;
export type ReceiptMark = { fn: 'relay_hold' | 'broadcast_seen' | 'ask_delivered' | 'answer_delivered'; args: Record<string, any> };
export type DeliveryReceipt = { key: string; at: number; fault_at?: number; sql_at?: number; after?: number;
  scope: { machine: string; pane: string; actor: string; project: string | null }; marks: ReceiptMark[] };

const id = (x: unknown) => (typeof x === 'number' && Number.isSafeInteger(x) && x > 0)
  || (typeof x === 'string' && /^\d{1,15}$/.test(x));
// SQL's identifiers here are nonblank text, including Unicode. Restrict mark functions/fields, not valid seat names.
const name = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0;
const stamp = (x: unknown) => x === null || (typeof x === 'string' && /^[0-9TtZz:+. -]{1,64}$/.test(x));
function valid(r: any): r is DeliveryReceipt {
  if (!r || Object.keys(r).some((k) => !['key', 'at', 'fault_at', 'sql_at', 'after', 'scope', 'marks'].includes(k))
      || !Number.isFinite(r.at) || (r.fault_at !== undefined && !Number.isFinite(r.fault_at))
      || (r.sql_at !== undefined && !Number.isFinite(r.sql_at))
      || (r.after !== undefined && (!Number.isSafeInteger(r.after) || r.after < 0))) return false;
  const s = r.scope;
  if (!s || Object.keys(s).some((k) => !['machine', 'pane', 'actor', 'project'].includes(k))
      || !name(s.machine) || !name(s.pane) || !name(s.actor) || !(s.project === null || name(s.project))
      || seatKey(s.machine, s.pane) !== r.key || !Array.isArray(r.marks) || !r.marks.length) return false;
  return r.marks.every((m: any) => {
    if (!m || Object.keys(m).some((k) => !['fn', 'args'].includes(k)) || !m.args || Array.isArray(m.args)) return false;
    const a = m.args, keys = Object.keys(a);
    if (m.fn === 'relay_hold') return keys.every((k) => ['machine', 'pane', 'from_event'].includes(k))
      && a.machine === s.machine && a.pane === s.pane && a.from_event === null;
    if (m.fn === 'broadcast_seen') return keys.every((k) => ['machine', 'pane', 'upto'].includes(k))
      && a.machine === s.machine && a.pane === s.pane && id(a.upto);
    if (m.fn === 'ask_delivered') return keys.every((k) => ['id', 'upto', 'delivered_to', 'reminder'].includes(k))
      && id(a.id) && id(a.upto) && a.delivered_to === s.actor && (a.reminder === undefined || typeof a.reminder === 'boolean');
    return m.fn === 'answer_delivered' && keys.every((k) => ['id', 'delivered_to', 'actor', 'sent_back_at', 'answered_at'].includes(k))
      && id(a.id) && a.delivered_to === s.actor && a.actor === 'relay'
      && (a.sent_back_at === undefined || stamp(a.sent_back_at)) && (a.answered_at === undefined || stamp(a.answered_at));
  });
}

export function writeReceipt(file: string, r: DeliveryReceipt) {
  if (!valid(r)) throw new Error('invalid delivery receipt scope');
  const tmp = `${file}.tmp.${process.pid}`;
  rmSync(tmp, { force: true });
  try { writeFileSync(tmp, JSON.stringify(r), { mode: 0o600, flag: 'wx' }); renameSync(tmp, file); }
  finally { rmSync(tmp, { force: true }); }
}

export function readReceipt(file: string, key: string, now = Date.now()): { receipt?: DeliveryReceipt; discarded?: 'foreign' | 'stale' | 'corrupt' } {
  let raw: any;
  try {
    if (statSync(file).size > 1024 * 1024) throw new Error('oversized');
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e: any) {
    if (e?.code === 'ENOENT') return {};
    // An unusable path may be a directory or read-only. Discard it in memory; never remove a directory recursively.
    try { rmSync(file, { force: true }); } catch {}
    return { discarded: 'corrupt' };
  }
  const discarded = typeof raw?.key === 'string' && raw.key !== key ? 'foreign'
    : Number.isFinite(raw?.at) && now - raw.at > RECEIPT_MAX_AGE_MS ? 'stale'
    : !valid(raw) || raw.at > now + 5 * 60_000 ? 'corrupt' : undefined;
  if (discarded) { try { rmSync(file, { force: true }); } catch {} return { discarded }; }
  return { receipt: raw };
}
