// The Pages library's input checks (#6898). No imports: test/pages-web.test.ts runs it in node.

/** The Approve box's question: Q12 or 12 gives 12, an empty box null (no question), anything else undefined. */
export function questionNumber(s: string): number | null | undefined {
  const t = s.trim()
  if (!t) return null
  const m = /^q?(\d{1,15})$/i.exec(t) // 15 digits: always a safe integer, always a bigint
  return m && Number(m[1]) > 0 ? Number(m[1]) : undefined
}
