// #6667: a long text goes through `herdr agent prompt` in parts small enough for one program argument on every platform
// (Linux refused one over 128 KB with E2BIG and four Codex seats got nothing). Pure: no database, no herdr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROMPT_MAX_BYTES, partResume, promptParts, refuseTooBig, sendInParts, UndeliverableError } from '../cli/agents/herdr-prompt.ts';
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

// #6702: what the relay sees when herdr cannot start. The parts are already small, so an E2BIG now means the arguments
// and the environment together (a bloated environment), not "the text is too big even in parts".
test('#6702 refuseTooBig: says herdr could not start and why, fits the relay log line, and never blames the text alone', () => {
  for (const code of ['E2BIG', 'ENAMETOOLONG']) {
    let msg = '';
    try { refuseTooBig({ error: Object.assign(new Error('spawn ' + code), { code }) }); } catch (e: any) { msg = e.message; }
    assert.match(msg, new RegExp(`^herdr could not start \\(${code}\\)`));
    assert.match(msg, /environment/);
    assert.match(msg, new RegExp(String(PROMPT_MAX_BYTES)));
    assert.doesNotMatch(msg, /even in parts|too big for one/);
    assert.ok(msg.length <= 120, `${msg.length} chars: cli/relay.ts logs the first 120`);
  }
});

// #6702: a push that fails part way used to go again from part 1 on every retry, so a seat blocked at part 3 got parts
// 1 and 2 again on every poll. With a resume state the parts that went through are not sent again.
test('#6702 sendInParts resume: a retry of the same text starts at the part that failed; another text or seat starts at 1', async () => {
  const parts = promptParts(bigRead());
  const state = partResume();
  const seen: string[] = [];
  await assert.rejects(sendInParts(bigRead(), false, (p) => { if (seen.length === 2) throw new Error('agent_blocked'); seen.push(p); },
    { state, seat: 'm/demo-b1' }), /agent_blocked/);
  assert.deepEqual(seen, parts.slice(0, 2));
  // the same lines again: parts 3.. only, then the state is spent
  const again: string[] = [];
  await sendInParts(bigRead(), false, (p) => { again.push(p); }, { state, seat: 'm/demo-b1' });
  assert.deepEqual(again, parts.slice(2));
  const third: string[] = [];
  await sendInParts(bigRead(), false, (p) => { third.push(p); }, { state, seat: 'm/demo-b1' });
  assert.equal(third.length, parts.length, 'a finished text leaves nothing to resume');
  // a failure, then other lines (new messages came): those start at part 1
  let n = 0;
  await assert.rejects(sendInParts(bigRead(), false, () => { if (++n === 3) throw new Error('x'); }, { state, seat: 'm/demo-b1' }));
  const other: string[] = [];
  await sendInParts(bigRead() + '\nmore', false, (p) => { other.push(p); }, { state, seat: 'm/demo-b1' });
  assert.equal(other[0], promptParts(bigRead() + '\nmore')[0]);
  // a failure on one seat never skips parts for another
  n = 0;
  await assert.rejects(sendInParts(bigRead(), false, () => { if (++n === 3) throw new Error('x'); }, { state, seat: 'm/demo-b1' }));
  const elsewhere: string[] = [];
  await sendInParts(bigRead(), false, (p) => { elsewhere.push(p); }, { state, seat: 'm/demo-b2' });
  assert.equal(elsewhere.length, parts.length);
  // an unconfirmed part counts as sent: it may be in the input box, and is never pasted twice
  n = 0;
  const unconf = await sendInParts(bigRead(), false, () => { ++n; if (n === 2) return { unconfirmed: 'stalled' }; if (n === 3) throw new Error('x'); },
    { state, seat: 'm/demo-b1' }).catch((e) => e);
  assert.ok(unconf instanceof Error);
  const after: string[] = [];
  // the retry that finishes the text still returns the first unconfirmed result (the relay warns on it: cli/relay.ts)
  const warned = await sendInParts(bigRead(), false, (p) => { after.push(p); }, { state, seat: 'm/demo-b1' });
  assert.deepEqual(after, parts.slice(2));
  assert.deepEqual(warned, { unconfirmed: 'stalled' });
  // and the result is spent with the text: the next delivery, or another text after a failure, starts clean
  assert.equal(await sendInParts(bigRead(), false, () => {}, { state, seat: 'm/demo-b1' }), undefined);
  n = 0;
  await assert.rejects(sendInParts(bigRead(), false, () => { ++n; if (n === 1) return { unconfirmed: 'timeout' }; if (n === 2) throw new Error('x'); },
    { state, seat: 'm/demo-b1' }));
  assert.equal(await sendInParts(bigRead() + '\nmore', false, () => {}, { state, seat: 'm/demo-b1' }), undefined);
});

for (const [kind, make] of adapters) {
  test(`#6702 ${kind} deliver: a retry after a part failed sends each part once, in order`, async () => {
    const texts: string[] = [];
    let calls = 0;
    const adapter = make((_m, a) => {
      if (a[1] !== 'prompt') return { status: 0 };
      if (++calls === 4) return { status: 1, stderr: 'agent_blocked' };
      texts.push(a[3]!);
      return { status: 0 };
    });
    await assert.rejects(adapter.deliver(seat(kind as any), bigRead()), /agent_blocked/);
    await adapter.deliver(seat(kind as any), bigRead());
    assert.equal(texts.map((t) => t.replace(HEAD, '').replace(/ $/, '')).join('\n'), bigRead(), 'no part twice, none lost');
  });
}