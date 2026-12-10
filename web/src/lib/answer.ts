import type { Question } from './api.ts'

export const RECOMMENDED = /\s*\(recommended\)\s*$/i

type Answered = Pick<Question, 'answer' | 'options' | 'multi' | 'answer_picked' | 'approval_for'>

/** What an answer was made of, so Change opens with it in place: the option(s) clicked and the note typed after
 *  " — " (withNote in QuestionCard), or free text. An approval question (#6997) trusts the board's record of the press
 *  (answer_picked), never the words: typed "Approve" reopens as typed text, so saving it cannot become a button press. */
export function parseAnswer(q: Answered): { picked: string[]; text: string } {
  const a = q.answer ?? ''
  if (q.approval_for != null && !q.answer_picked) return { picked: [], text: a }
  const labels = (q.options ?? []).map((o) => o.label)
  const bare = (l: string) => l.replace(RECOMMENDED, '')
  const match = (part: string) => labels.find((l) => bare(l) === part.trim() || l === part.trim())
  const cut = a.indexOf(' — ')
  for (const [head, note] of cut >= 0 ? [[a.slice(0, cut), a.slice(cut + 3)], [a, '']] : [[a, '']]) {
    const parts = q.multi ? head.split('; ') : [head]
    const found = parts.map(match)
    if (parts.length && found.every(Boolean)) return { picked: found as string[], text: note }
  }
  return { picked: [], text: a }
}

/** Saving a changed answer is a no-op only when nothing changes: the words and, for an approval question, whether a
 *  button sent them (typed "Approve" -> the Approve button with the same words is a change). */
export function sameAnswer(q: Pick<Question, 'answer' | 'answer_picked' | 'approval_for'>, answer: string, pick: boolean): boolean {
  return answer.trim() === (q.answer ?? '').trim() && (q.approval_for == null || pick === !!q.answer_picked)
}
