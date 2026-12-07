// A line diff for the Pages library (#6858): what changed between two versions of a page. No imports: test/diff.test.ts
// runs it in node.

export type DiffLine = { op: ' ' | '+' | '-'; text: string }

/** The lines of a turned into the lines of b: kept (' '), removed ('-') and added ('+'), in reading order.
 *  shortcut: a plain LCS table, n*m cells; fine for pages of a few hundred lines, switch to Myers if pages grow to thousands. */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a === '' ? [] : a.split(/\r?\n/), y = b === '' ? [] : b.split(/\r?\n/)
  const n = x.length, m = y.length
  // lcs[i][j]: the longest common run of x[i..] and y[j..]
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const out: DiffLine[] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ op: ' ', text: x[i] }); i++; j++ }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ op: '-', text: x[i++] })
    else out.push({ op: '+', text: y[j++] })
  }
  while (i < n) out.push({ op: '-', text: x[i++] })
  while (j < m) out.push({ op: '+', text: y[j++] })
  return out
}
