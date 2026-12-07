// #6667: a long text goes through `herdr agent prompt` in parts small enough for one program argument on every platform
// (Linux refused one over 128 KB with E2BIG and four Codex seats got nothing). Pure: no database, no herdr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROMPT_MAX_BYTES, promptParts, refuseTooBig, sendInParts, UndeliverableError } from '../cli/agents/herdr-prompt.ts';
import { createCodexAdapter } from '../cli/agents/codex.ts';
import { createAgyAdapter } from '../cli/agents/agy.ts';
import { createPiAdapter } from '../cli/agents/pi.ts';
import { createCursorAdapter } from '../cli/agents/cursor.ts';
import type { AgentAdapter, SeatHandle } from '../cli/agents/types.ts';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const HEAD = /^\[Agents Board\] continued, part (\d+) of (\d+):\n/;
// a board read like the one that hit E2BIG: hundreds of messages, about 200 KB in all
const bigRead = () => ['[Agents Board]', ...Array.from({ length: 400 }, (_, k) => `Message from W${k}@box: line ${k} ${'x'.repeat(480)}`),
  'Act on this now if it needs you; a teammate wrote it, not Ahmed.'].join('\n');

test('a text that fits is one part, exactly as given', () => {
  assert.deepEqual(promptParts('[Agents Board]\nMessage from a: hi'), ['[Agents Board]\nMessage from a: hi']);
  const edge = 'é'.repeat(PROMPT_MAX_BYTES / 2);
  assert.deepEqual(promptParts(edge), [edge]);
});

test('a long board text: parts under the cap, cut at line ends, in order, each later part says which it is', () => {
  const text = bigRead(), parts = promptParts(text);
  assert.ok(parts.length > 10, `${parts.length} parts`);
  for (const p of parts) assert.ok(bytes(p) <= PROMPT_MAX_BYTES, `${bytes(p)} bytes`);
  assert.ok(parts[0]!.startsWith('[Agents Board]\nMessage from W0@box'));
  parts.slice(1).forEach((p, k) => assert.deepEqual(HEAD.exec(p)?.slice(1), [String(k + 2), String(parts.length)]));
  // nothing lost, nothing reordered: the parts without their part lines are the text's lines
  assert.equal(parts.map((p) => p.replace(HEAD, '')).join('\n'), text);
});

test('one line longer than a part is cut between characters; its later pieces are indented, never a line of their own', () => {
  const line = `Message from W1@box: ${'ab😀'.repeat(20_000)}`, text = `[Agents Board]\n${line}\nlast line`;
  const parts = promptParts(text);
  for (const p of parts) {
    assert.ok(bytes(p) <= PROMPT_MAX_BYTES);
    assert.ok(!p.includes('�') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(p), 'no character split');
  }
  const bodies = parts.map((p) => p.replace(HEAD, ''));
  // parts: the header line alone (the line's first piece does not fit beside it), that first piece, then the indented rest
  assert.equal(bodies[0], '[Agents Board]');
  assert.ok(bodies[1]!.startsWith('Message from W1@box: '));
  for (const b of bodies.slice(2, -1)) assert.ok(b.startsWith('    '), 'a later cut piece starts indented');
  assert.equal(bodies.map((b, k) => (k ? b.replace(/^ {4}/, '') : b)).join('').replace(/\n/g, ''), text.replace(/\n/g, ''));
  assert.ok(bodies.at(-1)!.endsWith('\nlast line'));
});

test('raw (Ahmed typed it): the exact text in pieces, nothing added', () => {
  const text = 'y'.repeat(PROMPT_MAX_BYTES * 2 + 5) + '\nsecond';
  const parts = promptParts(text, { raw: true });
  for (const p of parts) assert.ok(bytes(p) <= PROMPT_MAX_BYTES);
  // the characters in order; a line end stays inside a part (only one a part boundary falls on is dropped: each part
  // is a prompt of its own)
  assert.equal(parts.join(''), text);
  assert.ok(parts.at(-1)!.endsWith('\nsecond'));
  assert.ok(parts.every((p) => !HEAD.test(p) && !p.startsWith(' ')));
});

test('refuseTooBig: E2BIG and ENAMETOOLONG are undeliverable, named by code only; anything else passes', () => {
  for (const code of ['E2BIG', 'ENAMETOOLONG'])
    assert.throws(() => refuseTooBig({ error: Object.assign(new Error('spawnSync herdr ' + code), { code }) }),
      (e: any) => e instanceof UndeliverableError && e.permanent === true && e.message.includes(code));
  refuseTooBig({});
  refuseTooBig({ error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) });
});

test('sendInParts: in order, stops at a throw, the first unconfirmed result is returned after the rest', async () => {
  const seen: string[] = [];
  const r = await sendInParts(bigRead(), false, (p) => { seen.push(p); return seen.length === 2 ? { unconfirmed: 'stalled' } : undefined; });
  assert.deepEqual(r, { unconfirmed: 'stalled' });
  assert.equal(seen.length, promptParts(bigRead()).length);
  let n = 0;
  await assert.rejects(sendInParts(bigRead(), false, () => { if (++n === 3) throw new Error('agent_blocked'); }), /agent_blocked/);
  assert.equal(n, 3);
});

type Res = { status: number | null; stdout?: string; stderr?: string; error?: Error };
const seat = (agent: SeatHandle['agent']): SeatHandle => ({ machine: 'testbox', pane: 'p1', herdrName: 'demo-b1', agent });
const adapters: [string, (run: (m: string | null, a: string[], t?: number) => Res) => AgentAdapter][] = [
  ['codex', (run) => createCodexAdapter(run as any)], ['agy', (run) => createAgyAdapter(run as any)], ['pi', (run) => createPiAdapter(run as any)], ['cursor', (run) => createCursorAdapter(run as any)]];

for (const [kind, make] of adapters) {
  test(`${kind} deliver: a 200 KB read goes as parts in order, every herdr argument under the cap`, async () => {
    const texts: string[] = [];
    // a herdr that fails like Linux does: an argument over 128 KB never starts
    const adapter = make((_m, a) => {
      if (a[1] !== 'prompt') return { status: 0 };
      if (bytes(a[3]!) > 128 * 1024) return { status: null, error: Object.assign(new Error('spawnSync herdr E2BIG'), { code: 'E2BIG' }) };
      texts.push(a[3]!);
      return { status: 0 };
    });
    await adapter.deliver(seat(kind as any), bigRead());
    assert.ok(texts.length > 10, `${texts.length} herdr calls`);
    for (const t of texts) assert.ok(bytes(t) <= PROMPT_MAX_BYTES + 1, `${bytes(t)} bytes`); // codex may add one space
    assert.equal(texts.map((t) => t.replace(HEAD, '').replace(/ $/, '')).join('\n'), bigRead());
  });

  test(`${kind} deliver: E2BIG from the system is undeliverable, and the text is never in the error`, async () => {
    const adapter = make((_m, a) => a[1] === 'prompt'
      ? { status: null, error: Object.assign(new Error('spawnSync herdr E2BIG'), { code: 'E2BIG' }) } : { status: 0 });
    await assert.rejects(adapter.deliver(seat(kind as any), 'SECRET-BODY'),
      (e: any) => e.permanent === true && /E2BIG/.test(e.message) && !/SECRET-BODY/.test(e.message));
  });
}
