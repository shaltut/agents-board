import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineDiff } from '../web/src/lib/diff.ts';

const show = (a: string, b: string) => lineDiff(a, b).map((l) => l.op + l.text);

test('lineDiff: kept, added, removed and changed lines, in reading order (#6858)', () => {
  assert.deepEqual(show('a\nb', 'a\nb'), [' a', ' b']);
  assert.deepEqual(show('a\nc', 'a\nb\nc'), [' a', '+b', ' c']);
  assert.deepEqual(show('a\nb\nc', 'a\nc'), [' a', '-b', ' c']);
  assert.deepEqual(show('a\nold\nc', 'a\nnew\nc'), [' a', '-old', '+new', ' c']);
  assert.deepEqual(show('', 'x\ny'), ['+x', '+y']);
  assert.deepEqual(show('x', ''), ['-x']);
  assert.deepEqual(show('', ''), []);
  assert.deepEqual(show('a\r\nb', 'a\nb'), [' a', ' b'], 'CRLF and LF lines compare equal');
});
