// cb merge-green (#6646): the lead merges a PR when cb.merge_check says every rule holds at GitHub's head and main tip
// now. A dry run unless --go. With --go: a lock per repo, the facts read again and checked again right before
// gh pr merge --match-head-commit, at most one merge per repo per pass (main moves, so the next PR needs a new test run).
// GitHub's view is read fresh each time, never cached; what it cannot tell, merge_check refuses.
import { spawnSync } from 'node:child_process';
import { call } from './board.ts';

const short = (s: any) => String(s ?? '').slice(0, 10);

// CB_GH: a node script standing in for gh (tests)
const gh = (args: string[]) => process.env.CB_GH
  ? spawnSync(process.execPath, [process.env.CB_GH, ...args], { encoding: 'utf8', timeout: 60_000 })
  : spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000 });
// gh's own words never reach the board or the lead (rv448 S4): what a fixed sentence and the exit code can say is enough
const failed = (r: any) => (r.error ? 'gh did not run' : `exit ${r.status}`);

/** The PR as GitHub reports it now, in merge_check's shape; head and base_tip null when it could not be read. */
function factsOf(repo: string, n: number | string) {
  const [owner, name] = repo.split('/');
  const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Number(n)}) { `
    + 'state isDraft headRefOid mergeable baseRefName baseRef { target { oid } } labels(first: 50) { nodes { name } } files(first: 100) { totalCount nodes { path } } } '
    + 'defaultBranchRef { name } } }';
  const r = gh(['api', 'graphql', '-f', `query=${query}`]);
  let repoNode: any, p: any;
  try { repoNode = JSON.parse(r.stdout).data?.repository; p = repoNode?.pullRequest; } catch {}
  if (!p || typeof p !== 'object') return { facts: { head: null, base_tip: null }, unread: r.status === 0 ? 'no PR in its reply' : failed(r) };
  return { unread: null, facts: {
    state: p.state, draft: !!p.isDraft, head: String(p.headRefOid ?? '').toLowerCase(), base_tip: String(p.baseRef?.target?.oid ?? '').toLowerCase(),
    base_ref: p.baseRefName ?? null, default_branch: repoNode?.defaultBranchRef?.name ?? null,
    mergeable: p.mergeable, labels: (p.labels?.nodes ?? []).map((x: any) => String(x?.name ?? '')),
    files: (p.files?.nodes ?? []).map((x: any) => String(x?.path ?? '')), files_total: p.files?.totalCount ?? null } };
}

export async function mergeGreen(project: string, o: { go?: boolean; pr?: string }, actor: string) {
  // the guard stops a non-lead's own gh pr merge; this command runs gh itself, so it checks too (and the SQL again)
  if (o.go && process.env.CB_ROLE && process.env.CB_ROLE !== 'lead')
    throw new Error(`only the lead of ${project} merges on green; this seat's role is ${process.env.CB_ROLE}. cb merge-green ${project} without --go shows what it would do`);
  const c: any = await call('merge_green_candidates', { project, actor, act: !!o.go });
  if (!c.settings) return { out: `merge on green is off for ${c.project}: Ahmed turns it on (cb help merge-green)`, json: { project: c.project, off: true, prs: [] } };
  const only = o.pr ? String(o.pr).replace(/^#/, '') : null;
  const prs: any[] = c.prs.filter((p: any) => !only || String(p.pr) === only);
  const lines: string[] = [], out: any[] = [], merged = new Map<string, number>();
  const note = (r: any, summary: string, data: any) => call('merge_green_note', { project: r.project, cards: r.cards, summary, data, actor }).catch(() => 0);
  for (const p of prs) {
    if (merged.has(p.repo)) {
      lines.push(`#${p.pr} waits: ${p.repo} merged #${merged.get(p.repo)} in this pass; main moves, so #${p.pr} needs a test run on the new main`);
      out.push({ ...p, outcome: 'waits' });
      continue;
    }
    const seen = factsOf(p.repo, p.pr);
    const r: any = await call('merge_check', { repo: p.repo, pr: p.pr, facts: seen.facts, actor, act: !!o.go });
    if (!r.ok) {
      const jobOnly = r.why.length === 1 && r.why[0].code === 'job_missing';
      const next = jobOnly ? (r.job_waiting ? ` (job #${r.job_waiting} is on its way)` : ` → cb run ${r.recipe} --pr ${p.pr}`) : '';
      lines.push(`#${p.pr} not ready: ${r.why.map((w: any) => w.text).join('; ')}${seen.unread ? ` (GitHub: ${seen.unread})` : ''}${next}`);
      out.push({ ...p, outcome: 'not_ready', check: r });
      continue;
    }
    const facts = `GO #${r.verdict}, job #${r.job}, main ${short(r.main)}`;
    if (!o.go) {
      lines.push(`#${p.pr} ready: would merge (${facts}). Dry run: cb merge-green ${c.project} --go merges`);
      out.push({ ...p, outcome: 'ready', check: r });
      continue;
    }
    const lock = `merge:${p.repo}`;
    const l: any = await call('merge_green_lock', { repo: p.repo, actor });
    if (!l?.fresh) { // this lead already holds or waits for it: another pass of its own, or a crashed one; not ours to release
      lines.push(`#${p.pr} not merged: lock ${lock} is already held by ${l?.holder ?? actor} (another pass, or a crashed one: cb lock release ${lock})`);
      out.push({ ...p, outcome: 'locked', check: r });
      continue;
    }
    if (l?.holder !== actor) {
      await call('lock_release', { name: lock, actor }).catch(() => null); // leave the queue: the next pass tries again
      lines.push(`#${p.pr} not merged: lock ${lock} is held by ${l?.holder}`);
      out.push({ ...p, outcome: 'locked', check: r });
      continue;
    }
    try {
      // the last check, right before the merge: GitHub read again, every rule again, the same head, main and job
      const again = factsOf(p.repo, p.pr);
      const r2: any = await call('merge_check', { repo: p.repo, pr: p.pr, facts: again.facts, actor, act: true });
      if (!r2.ok || r2.head !== r.head || r2.main !== r.main || r2.job !== r.job) {
        const why = r2.ok ? `head ${short(r2.head)}, main ${short(r2.main)}` : r2.why.map((w: any) => w.text).join('; ');
        await note(r, `merge on green: did not merge PR #${p.pr}: it changed before the merge (${why})`, { outcome: 'changed', head: r.head, main: r.main, job: r.job, why: r2.why });
        lines.push(`#${p.pr} not merged: it changed before the merge (${why})`);
        out.push({ ...p, outcome: 'changed', check: r2 });
        continue;
      }
      const m = gh(['pr', 'merge', String(p.pr), '-R', p.repo, '--match-head-commit', r2.head, `--${r2.method}`]);
      if (m.status !== 0) {
        await note(r2, `merge on green: gh pr merge of PR #${p.pr} failed (${failed(m)})`, { outcome: 'failed', head: r2.head, main: r2.main, job: r2.job });
        lines.push(`#${p.pr} not merged: gh pr merge failed (${failed(m)})`);
        out.push({ ...p, outcome: 'failed', check: r2 });
        continue;
      }
      merged.set(p.repo, p.pr);
      await note(r2, `merge on green: merged PR #${p.pr} at ${short(r2.head)} onto main ${short(r2.main)} (job #${r2.job}, GO #${r2.verdict})`,
        { outcome: 'merged', head: r2.head, main: r2.main, job: r2.job, verdict: r2.verdict, method: r2.method });
      lines.push(`#${p.pr} merged (${facts}, head ${short(r2.head)})`);
      out.push({ ...p, outcome: 'merged', check: r2 });
    } finally {
      await call('lock_release', { name: lock, actor }).catch(() => null);
    }
  }
  return { out: lines.join('\n') || `no PR of ${c.project} has a GO to look at`, json: { project: c.project, go: !!o.go, prs: out } };
}
