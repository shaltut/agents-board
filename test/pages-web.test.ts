import { test } from 'node:test';
import assert from 'node:assert/strict';
import { questionNumber } from '../web/src/lib/pages.ts';

test('the Approve box takes a question number, Q12 or 12, and nothing else (#6898)', () => {
  assert.equal(questionNumber(''), null);
  assert.equal(questionNumber('  '), null);
  assert.equal(questionNumber('Q4125'), 4125);
  assert.equal(questionNumber(' q12 '), 12);
  assert.equal(questionNumber('4128'), 4128);
  for (const bad of ['abc', 'Q', 'Q12x', '1.5', '-3', '0', '99999999999999999999'])
    assert.equal(questionNumber(bad), undefined, bad);
});
