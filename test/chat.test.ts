// #6851: the huddle thread as a chat. Pure functions from web/src/lib/chat.ts; no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { after, completeMention, joinPages, mentionAt, mentionSpans, newDay, unread } from '../web/src/lib/chat.ts';

test('completing a mention preserves draft punctuation and places the caret before it', () => {
  const members = ['review', 'review.docs'];
  for (const [draft, expected] of [
    ['Ask @rev: please check.', 'Ask @review: please check.'],
    ['Ask @rev.', 'Ask @review.'],
    ['Ask @review.docs.', 'Ask @review.'],
  ]) {
    const token = mentionAt(draft, 'Ask @rev'.length, members);
    assert.ok(token);
    assert.deepEqual(completeMention(draft, token, 'review'), { text: expected, caret: 'Ask @review'.length });
  }
});

test('mention picking and highlighting preserve exact names and skip email', () => {
  const names = ['review', 'review+docs@demo'];
  assert.equal(mentionAt('help!@example.org', 8, names), null);
  assert.deepEqual(mentionAt('@review+docs@demo', 8, names), { start: 0, end: 17, query: 'review+' });
  assert.deepEqual(mentionSpans('(@review+docs@demo), @review+other help!@review', names),
    [{ start: 1, end: 18 }]);
});

test('the mention picker replaces the whole name at the caret and ignores email addresses', () => {
  assert.deepEqual(mentionAt('Ask @wo@pc now', 7), { start: 4, end: 10, query: 'wo' });
  assert.deepEqual(mentionAt('@', 1), { start: 0, end: 1, query: '' });
  assert.equal(mentionAt('help@example.org', 8), null);
});

const line = (id: number, at = '2026-12-06T10:00:00') => ({ id, at });

test('pages come newest first; the thread reads oldest to newest', () => {
  assert.deepEqual(joinPages([{ lines: [line(4), line(5)] }, { lines: [line(2), line(3)] }, { lines: [line(1)] }]).map((l) => l.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(joinPages([]), []);
});

test('a day break before the first line and wherever the local date changes', () => {
  assert.equal(newDay(undefined, '2026-12-06T10:00:00'), true);
  assert.equal(newDay('2026-12-06T08:00:00', '2026-12-06T23:59:00'), false);
  assert.equal(newDay('2026-12-05T23:59:00', '2026-12-06T00:01:00'), true);
});

test('lines after an id: the "N new below" pill and the first unread line', () => {
  const lines = [line(3), line(5), line(8)];
  assert.deepEqual(after(lines, 3).map((l) => l.id), [5, 8]);
  assert.deepEqual(after(lines, 8), []);
  assert.deepEqual(after(lines, undefined), [], 'no mark yet: nothing is new');
});

test('unread count in the list: lines since he last opened the huddle', () => {
  const since = '2026-12-06T00:00:00Z'; // when this browser started keeping marks
  assert.equal(unread({ count: 7, lastId: 70 }, 10, '2026-12-01T00:00:00Z', since), 3);
  assert.equal(unread({ count: 10, lastId: 99 }, 10, '2026-12-01T00:00:00Z', since), 0);
  assert.equal(unread({ count: 12, lastId: 99 }, 10, '2026-12-01T00:00:00Z', since), 0, 'never below 0');
  assert.equal(unread(undefined, 4, '2026-12-06T09:00:00Z', since), 4, 'opened after marks began, never read: all new');
  assert.equal(unread(undefined, 4, '2026-12-01T00:00:00Z', since), 0, 'older than the marks: not flagged on the first visit');
});
