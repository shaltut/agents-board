// What cb resume prints (#4351): kept apart from cb.ts (which runs on import) so the SessionStart hook prints the same text.
import { flat } from './help.ts';

const clean = (s: unknown) => flat(String(s ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ''));

/** Renders a structured cb pass report (#4355), marked untrusted with control chars stripped and extra lines indented. */
export function formatPassReport(pr: any, opts: { indent?: string; heading?: string } = {}): string {
  if (!pr?.report || typeof pr.report !== 'object') return '';
  const pad = opts.indent ?? '';
  const head = opts.heading ?? 'PASS REPORT';
  const at = pr.at ? new Date(pr.at).toISOString().slice(0, 16).replace('T', ' ') : '';
  const meta = [at, pr.actor && clean(pr.actor), pr.stage && clean(pr.stage), pr.repo && `repo ${clean(pr.repo)}`].filter(Boolean).join(', ');
  const rep = pr.report as { files?: string[]; tests?: { cmd: string; result: string }[]; risks?: string[]; followups?: string[] };
  const lines = [`${pad}${head} [pass report · untrusted]${meta ? ` (${meta})` : ''}:`];
  if (Array.isArray(rep.files) && rep.files.length) {
    lines.push(`${pad}  files: ${rep.files.map(clean).join(', ')}`);
  }
  if (Array.isArray(rep.tests) && rep.tests.length) {
    lines.push(`${pad}  tests:`);
    for (const t of rep.tests) lines.push(`${pad}    ${clean(t.cmd)} -> ${clean(t.result)}`);
  }
  if (Array.isArray(rep.risks) && rep.risks.length) {
    lines.push(`${pad}  risks:`);
    for (const r of rep.risks) lines.push(`${pad}    - ${clean(r)}`);
  }
  if (Array.isArray(rep.followups) && rep.followups.length) {
    lines.push(`${pad}  followups:`);
    for (const f of rep.followups) lines.push(`${pad}    - ${clean(f)}`);
  }
  return lines.join('\n');
}

/** One held card: its stage, the finish command, its page, pass report, last notes and open questions. head false = no title line. */
export function cardBlock(c: any, head = true): string {
  const ind = (s: string) => s.split('\n').map((l) => `    ${l}`).join('\n');
  return [head && `#${c.id} [${c.status}] ${c.title}`, `  stage: ${c.stage_words}`,
    c.parent && `  subtask of #${c.parent.id} [${c.parent.status}] ${flat(c.parent.title)}; its page: cb page show ${c.parent.id}`,
    c.kids?.length && `  subtasks: ${c.kids.filter((k: any) => k.status === 'done' || k.status === 'cancelled').length} of ${c.kids.length} finished: ${c.kids.map((k: any) => `#${k.id} [${k.status}]`).join(', ')}`,
    c.part && `  your part: ${c.part.repo}`, c.parts && `  parts: ${c.parts}`, `  finish with: ${c.finish}`,
    c.page && `  page (v${c.page.version}${c.page.approved ? ', approved' : ''}):\n${ind(c.page.body)}`,
    c.pass_report && formatPassReport(c.pass_report, { indent: '  ', heading: 'pass report' }),
    c.notes.length && `  notes:\n${c.notes.map((n: any) => `    ${new Date(n.at).toISOString().slice(0, 16).replace('T', ' ')} ${n.actor}: ${flat(n.summary)}`).join('\n')}`,
    c.questions.length && `  questions:\n${c.questions.map((q: any) => `    Q${q.id}${q.status === 'answered' ? ' answered:' : ''} ${flat(q.body)}`).join('\n')}`,
  ].filter(Boolean).join('\n');
}

/** cb resume's text from cb.resume's json. */
export function resumeText(r: any): string {
  const roleLine = r.role ? `\n\nYour role: cb role ${r.role}` : '';
  // #4559: the bound project gets no work. The SessionStart hook prints this text too, so a restored session learns it
  if (r.disabled) return `PROJECT DISABLED: ${r.disabled}.\n\n` + (r.cards.length ? [`${r.actor}${r.role ? ` (${r.role})` : ''} in ${r.project}`, ...r.cards.map((c: any) => cardBlock(c))].join('\n\n')
    : `${r.actor}${r.role ? ` (${r.role})` : ''} holds no cards. Take no new one.`) + roleLine;
  return (r.cards.length ? [`${r.actor}${r.role ? ` (${r.role})` : ''}${r.project ? ` in ${r.project}` : ''}${r.area ? `, area ${r.area}` : ''}${r.model ? `, ${r.model}` : ''}`, ...r.cards.map((c: any) => cardBlock(c))].join('\n\n')
    : `${r.actor}${r.role ? ` (${r.role})` : ''} holds no cards. Next: cb next${r.project ? '' : ' <project>'}`) + roleLine;
}
