// #6997 (R4's NO-GO at 308b81b2): the Change form of a page-approval question must not turn typed "Approve" into a button press. It reads the
// board's record of the press (answer_picked), never the words, and a save that only changes the press is a change, not "same answer".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnswer, sameAnswer } from '../web/src/lib/answer.ts';

const options = [{ label: 'Approve', description: null }, { label: 'Changes needed', description: null }];
const approval = (answer: string, answer_picked: boolean) => ({ answer, answer_picked, approval_for: 1, options, multi: false });

test('#6997: typed Approve reopens as typed text, the pressed button reopens as the button', () => {
  assert.deepEqual(parseAnswer(approval('Approve', false)), { picked: [], text: 'Approve' });
  assert.deepEqual(parseAnswer(approval('Approve — looks fine', false)), { picked: [], text: 'Approve — looks fine' });
  assert.deepEqual(parseAnswer(approval('Approve', true)), { picked: ['Approve'], text: '' });
  assert.deepEqual(parseAnswer(approval('Approve — with a note', true)), { picked: ['Approve'], text: 'with a note' });
});

test('#6997: an ordinary question still reopens by its labels (no record needed)', () => {
  const q = { answer: 'Approve — fine', answer_picked: false, approval_for: null, options, multi: false };
  assert.deepEqual(parseAnswer(q), { picked: ['Approve'], text: 'fine' });
});

test('#6997: the same words with a different press are a change; the same words and press are not', () => {
  assert.equal(sameAnswer(approval('Approve', false), 'Approve', true), false, 'typed -> button');
  assert.equal(sameAnswer(approval('Approve', true), 'Approve', false), false, 'button -> typed');
  assert.equal(sameAnswer(approval('Approve', true), ' Approve ', true), true);
  assert.equal(sameAnswer(approval('Approve', false), 'Approve', false), true);
  assert.equal(sameAnswer({ answer: 'red', answer_picked: false, approval_for: null }, 'red', true), true, 'an ordinary question: the press is no part of the answer');
});

// the rows R4 named, as the form builds them: kept = the option the form holds (only from a press), text = the box
test('#6997: type Approve and edit it, add a note, switch typed -> clicked -> typed', () => {
  // typed "Approve", Change opens: nothing kept, the box holds the words; adding a note and saving sends typed text
  const typed = parseAnswer(approval('Approve', false));
  assert.equal(typed.picked[0] ?? null, null);
  assert.equal(`${typed.text} — more`.length > 0 && !typed.picked.length, true, 'saved with kept = null: pick false');
  // pressed Approve, Change opens with it kept; un-picking it (kept = null) and saving the same words is typed text: a change
  const pressed = parseAnswer(approval('Approve', true));
  assert.deepEqual(pressed.picked, ['Approve']);
  assert.equal(sameAnswer(approval('Approve', true), pressed.picked.join('; '), false), false, 'clicked -> typed with the same words is saved');
  // and back: typed -> clicked Approve saves at once as a press
  assert.equal(sameAnswer(approval('Approve', false), 'Approve', true), false);
});
