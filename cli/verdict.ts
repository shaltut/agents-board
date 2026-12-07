// cb verdict / cb verdicts (#6643): a reviewer's GO, QA's PASS, FAIL (#6738), the lead's LEAD and the words seat's WORDS as rows naming the PR's full
// head sha. Who may record which is cb.verdict_add's rule; the head is GitHub's, read through cb tick's gh lookup.
import { call } from './board.ts';
import { github, prRef } from './tick.ts';

const SHA = /^[0-9a-f]{40}$/;
const KINDS = ['GO', 'NO-GO', 'PASS', 'FAIL', 'LEAD', 'WORDS'];
// the pane roles (CB_ROLE, the guard's) that may record a kind (#6817); null: not a role's (the words seat)
const PANE_ROLES: Record<string, string[] | null> = { GO: ['reviewer'], 'NO-GO': ['reviewer'], PASS: ['qa', 'architect'], FAIL: ['qa', 'architect'], LEAD: ['lead', 'architect'], WORDS: null };
// #6854: the same by capability (cb.verdict_add's checks): an architect is the steer capability
const PANE_CAPS: Record<string, string[] | null> = { GO: ['review'], 'NO-GO': ['review'], PASS: ['qa', 'steer'], FAIL: ['qa', 'steer'], LEAD: ['lead', 'steer'], WORDS: null };

/** owner/repo (lower case) and number of the PR: --repo, its URL, the card's PR link, else GITHUB_REPO_<PROJECT>. */
async function target(prArg: string | undefined, o: { repo?: string; task?: string }, project: string | null) {
  const v = String(prArg ?? '').trim();
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(v);
  const n = url ? url[2] : /^#?(\d+)$/.exec(v)?.[1];
  if (!n || Number(n) <= 0) throw new Error(`"${v}" is not a pull request: give its number (12) or its GitHub URL`);
  let repo = o.repo?.trim() || url?.[1] || '', task: number | null = null, proj = project;
  if (o.task != null) {
    task = Number(String(o.task).replace(/^#/, ''));
    if (!Number.isInteger(task) || task <= 0) throw new Error(`bad card "${o.task}": give its number, like -t 12`);
    const [t] = await call('task_row', { id: task });
    if (!t) throw new Error(`no card #${task}: cb search finds it`);
    proj = t.project;
    if (!repo && t.links?.pr) repo = prRef(String(t.links.pr), t.project)?.repo ?? '';
  }
  if (!repo && proj) repo = prRef(`#${n}`, proj)?.repo ?? '';
  if (!repo) throw new Error(`which repo is PR #${n} in? give --repo <owner/name>, or -t <card> whose PR link names it`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`repo is owner/name (acme/app), not "${repo}"`);
  repo = repo.toLowerCase();
  return { repo, n, task, at: `${repo}#${n}` };
}

/** The PR as GitHub reports it now (ttl 0: asked again, but a merged PR is answered from the cache: it never changes), or why GitHub could not be read. */
function lookup(repo: string, n: string, ttl: number) {
  const gh = github([{ repo, n }], () => ttl);
  return { pr: gh.prs[`${repo}#${n}`], unread: gh.skipped[0] ?? null };
}

export async function verdictCmd(kindArg: string | undefined, prArg: string | undefined, o: any, project: string | null, actor: string) {
  if (kindArg === 'withdraw') {
    const id = String(prArg ?? '').replace(/^#/, '');
    if (!/^\d+$/.test(id)) throw new Error(`usage: cb verdict withdraw <id>; "${prArg ?? ''}" is not a verdict id (cb verdicts <pr> lists them)`);
    const v: any = await call('verdict_withdraw', { id, actor });
    return { out: `verdict #${v.id} (${v.kind} on ${v.repo}#${v.pr} at ${v.sha.slice(0, 10)}) withdrawn`, json: v };
  }
  // read exactly (as cb.verdict_add): NO-GO also as NOGO or NO GO, any case; a G-O or No_Go is refused
  const typed = String(kindArg ?? '').trim().toUpperCase(), kind = typed === 'NOGO' || typed === 'NO GO' ? 'NO-GO' : typed;
  if (!KINDS.includes(kind)) throw new Error(`usage: cb verdict GO|LEAD <pr> --sha <full sha> -t <card> [--repo <owner/name>], or NO-GO|PASS|FAIL|WORDS with -t optional; "${kindArg ?? ''}" is not a kind`);
  // #6817: the pane's guard role (CB_ROLE) must be the kind's role too: a seat re-bound with cb iam is still its old role to the guard
  const need = PANE_ROLES[kind], paneRole = process.env.CB_ROLE?.trim().toLowerCase();
  // #6854: a pane started with CB_CAPS records by its capabilities, as its guard reads them; without it, by the role name
  const paneCaps = process.env.CB_CAPS?.trim().toLowerCase(), caps = PANE_CAPS[kind];
  if (caps && paneCaps && !paneCaps.split(',').some((c) => caps.includes(c.trim())))
    throw new Error(`CB_CAPS is ${paneCaps} (this pane's command guard capabilities), but a ${kind} needs the ${caps.join(' or ')} capability: restart the seat with a role that has it (cb squad up)`);
  if (need && paneRole && !paneCaps && !need.includes(paneRole))
    throw new Error(`CB_ROLE is ${paneRole} (this pane's command guard role), but a ${kind} is a ${need.join(' or ')} seat's: restart the seat with that role (cb squad up); cb iam --role does not change the guard`);
  const sha = String(o.sha ?? '').trim().toLowerCase();
  if (!SHA.test(sha)) throw new Error('give --sha <the full 40-character head sha you reviewed> (gh pr view <pr> --json headRefOid)');
  const t = await target(prArg, o, project);
  const { pr, unread } = lookup(t.repo, t.n, 0);
  if (pr && pr.state !== 'OPEN') throw new Error(`${t.at} is ${pr.state.toLowerCase()}: a verdict is for an open pull request`);
  if (pr && pr.head !== sha) throw new Error(`${t.at}'s head is ${pr.head}, not ${sha}: review the head, then record the verdict at it`);
  if (!pr && !unread) throw new Error(`GitHub has no pull request ${t.at}: check the number and --repo`);
  const v: any = await call('verdict_add', { kind, repo: t.repo, pr: t.n, sha, task_id: t.task, actor });
  const where = pr ? ', the head now' : `; GitHub could not be read (${unread}), so it counts only once a reader sees ${t.at}'s head at this sha`;
  const effect = v.kind === 'NO-GO' ? `: every GO at this sha stops counting (so does a LEAD; cb verdict withdraw ${v.id} takes it back)`
    : v.kind === 'FAIL' ? `: every PASS at this sha stops counting (cb verdict withdraw ${v.id} takes it back)` : '';
  return { out: `${v.kind} recorded for ${t.at} at ${sha} (verdict #${v.id})${where}${effect}. Post it on the PR too, for people.`, json: v };
}

export async function verdictsCmd(prArg: string | undefined, o: any, project: string | null) {
  const t = await target(prArg, o, project);
  const { pr, unread } = lookup(t.repo, t.n, 60_000);
  const r: any = await call('verdict_list', { repo: t.repo, pr: t.n, head: pr?.head ?? null });
  const why = unread ? `GitHub could not be read: ${unread}` : 'GitHub has no such pull request';
  const when = (at: string) => new Date(at).toISOString().slice(5, 16).replace('T', ' ');
  const lines = [
    `${t.at} ${r.head ? `head ${r.head}${pr && pr.state !== 'OPEN' ? ` (${pr.state.toLowerCase()})` : ''}` : `head unknown (${why}): nothing counts`}`,
    ...r.rows.map((v: any) => `  #${v.id} ${v.kind.padEnd(5)} ${v.sha.slice(0, 10)} ${v.actor} ${when(v.at)}${v.task_id ? ` card #${v.task_id}` : ''} `
      + (v.state === 'stale' ? 'stale (the head moved past it)' : v.state === 'withdrawn' ? `withdrawn by ${v.withdrawn_by}` : v.state)),
    r.rows.length ? `counted: ${r.counted.join(', ') || 'none'}${(r.nogo ?? []).length ? ` (NO-GO ${r.nogo.map((i: number) => `#${i}`).join(', ')} at the head cancels the GO${r.rows.some((v: any) => v.kind === 'LEAD' && v.state === 'current') ? ' and LEAD' : ''})` : ''}${(r.fail ?? []).length ? ` (FAIL ${r.fail.map((i: number) => `#${i}`).join(', ')} at the head cancels the PASS)` : ''}`
      : 'no verdicts: counted: none',
  ];
  return { out: lines.join('\n'), json: { ...r, github: unread } };
}
