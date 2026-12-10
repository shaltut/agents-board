// cb tick: the actions due now in one project, most urgent first, one person and one command per line.
// Board data from cb.tick (read-only); PR state from GitHub through gh, cached 5 minutes (1 for a PR about to be merged, for good once merged).
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call } from './board.ts';
import { dotenv } from '../server/db.ts';
import { backWhy, reaskHint, flat } from './help.ts';

export const dur = (m: number) => (m === Infinity ? 'never' : m < 60 ? `${Math.round(m)}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`);
const mins = (t: any) => (t ? (Date.now() - +new Date(t)) / 60000 : Infinity);
const ago = (t: any) => dur(mins(t));
const cut = (s: any, n = 100) => { const v = String(s ?? '').replace(/\s+/g, ' ').trim(); return v.length > n ? v.slice(0, n - 1) + '…' : v; };
// One shell argument, inert in bash and PowerShell: a safe word as is, else single-quoted with every quote doubled.
// PowerShell also reads ‘ ’ ‚ ‛ as single quotes; in bash '' just closes and reopens the quote.
export const q = (s: any) => { const v = String(s); return /^\w[\w@.:/=-]*$/.test(v) ? v : `'${v.replace(/['‘’‚‛]/g, "''")}'`; };

/** #4860: why messages to a seat wait (cb._unreachable's answer): what shows it, and the pane its name is still on. */
export const noRelayWhy = (u: any) => [
  u.exit ? `its relay left ${dur(u.exit_mins)} ago: ${flat(u.exit)}` : '', // #4942: what the relay said as it went
  u.waiting ? `${u.waiting} message${u.waiting === 1 ? '' : 's'} waiting` : '',
  u.wrote_mins === null ? '' : `wrote to the board ${dur(u.wrote_mins)} ago`,
].filter(Boolean).join(', ') + (u.pane ? `; last bound to ${u.pane}@${u.machine} (relay last seen ${dur(u.relay_mins)} ago)` : '; never bound to a pane');
/** #6798: a seat's relay state for cb sessions (web/src/lib/relay.ts says the same): live, refused or down with the relay's own
 *  reason (cb.relay_exit, kept until a relay checks in), else no relay. */
export const relayHead = (r: { live: boolean; relay_down?: string | null }) =>
  r.live ? 'relay live' : !r.relay_down ? 'no relay' : /^refused: /.test(r.relay_down) ? `relay ${r.relay_down}` : `relay down: ${r.relay_down}`;
export const NO_RELAY_FIX = 'if its agent was started by hand, first close the pane its agent runs in now (find it with herdr agent list; it is not the pane the board last had)';

type Item = { section: string; who: string; text: string; cmd: string | null; detail?: string };
type Pr = { state: string; head: string; mergeable: string; merge?: string };

const SECTIONS: [string, string][] = [
  ['asks', "AHMED'S ASKS, LATE"], ['answers', 'ANSWERS NOT ACTED ON'], ['questions', 'YOUR OPEN QUESTIONS'], ['no_relay', 'SEATS WITH NO RELAY'], ['ready', 'READY TO MERGE'],
  ['conditional', 'GO WITH CONDITIONS (check first)'], ['stuck', 'STUCK'],
  ['idle', 'IDLE'], ['github', 'BOARD VS GITHUB'], ['locks', 'LOCKS'], ['huddles', 'HUDDLES'],
];
// ponytail: wording heuristic until Ahmed sets a GO policy (e.g. a GO-IF marker): a condition word or a Q<n> after the GO
const CONDITION = /\b(if|after|once|until|pending|conditional|conditions?|waits?|blocked on)\b|\bQ\d+\b/i;
const conditional = (verdict: string) => { const i = verdict.search(/\bGO\b/); return i >= 0 && CONDITION.test(verdict.slice(i + 2)); };
const REPO = /^[\w.-]+\/[\w.-]+$/;
const SHA = /^[0-9a-f]{40}$/;

/** owner/repo and number of a PR link: a GitHub URL, or a bare "#2800" (or "2800") with GITHUB_REPO_<PROJECT> from the
 *  env or .env. Any other link is null: an Azure DevOps PR in any spelling, or another site's, is not a PR of that repo,
 *  and gh can't read it (#3746). */
export function prRef(link: string, project: string) {
  const v = link.trim();
  // GitHub's from the start: another site's path may spell github.com/ too
  // #6714: the spellings cb._pr_ref reads: any case, /pull/ or /pulls/, anything after the number, or owner/repo#N
  const u = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pulls?\/(\d+)(?=$|[/?#])/i.exec(v) ?? /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(v);
  const bare = u ? undefined : /^#?(\d+)\/?$/.exec(v)?.[1];
  if (!u && !bare) return null;
  const key = `GITHUB_REPO_${project.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const repo = u ? u[1].toLowerCase() : process.env[key] || dotenv(key), n = u ? u[2] : bare;
  return n && repo && REPO.test(repo) ? { repo, n } : null;  // a repo that isn't owner/name never reaches gh
}

const cacheFile = () => process.env.CB_GH_CACHE || join(tmpdir(), 'cb-gh-cache.json');
const age = (e: any) => (e && typeof e === 'object' && typeof e.at === 'number' && e.at <= Date.now() ? Date.now() - e.at : Infinity);
const isPr = (e: any) => typeof e?.state === 'string' && typeof e?.head === 'string' && SHA.test(e.head);
function loadCache(file: string) {
  try { const c = JSON.parse(readFileSync(file, 'utf8')); if (c && typeof c === 'object' && !Array.isArray(c)) return c as Record<string, any>; } catch {}
  return {};
}

/** #6872: the merged PRs the cache holds ("owner/repo#n", lower case), newest first, at most max (the call's body is
 *  small, a cache lives for months). cb.tick leaves out the cards and verdicts of these: a merged PR never changes. */
export function mergedKeys(file = cacheFile(), max = 5000) {
  const c = loadCache(file);
  return Object.entries(c).filter(([k, e]) => isPr(e) && e.state === 'MERGED' && age(e) !== Infinity)
    .sort((x, y) => y[1].at - x[1].at).slice(0, max).map(([k]) => k.toLowerCase());
}

/** State of each PR ("owner/repo#n" → Pr): one gh graphql call per repo for what the cache doesn't hold fresh
 *  (ttl per PR; a merged PR never expires). A repo gh can't read is skipped, and its failure cached a minute. */
export function github(refs: { repo: string; n: string }[], ttl: (key: string) => number) {
  const file = cacheFile(), cache = loadCache(file);
  const prs: Record<string, Pr> = {}, skipped: string[] = [], want = new Map<string, Set<string>>();
  for (const { repo, n } of refs) {
    const k = `${repo}#${n}`;
    // #6379: a merged PR never changes again (head, merge commit, state), so it is asked once, however long ago
    // (a bad timestamp is Infinity old: Infinity < Infinity is false, so an entry nobody stamped is asked again)
    if (isPr(cache[k]) && age(cache[k]) < (cache[k].state === 'MERGED' ? Infinity : ttl(k))) prs[k] = cache[k];
    else (want.get(repo) ?? want.set(repo, new Set()).get(repo)!).add(n);
  }
  for (const [repo, ns] of want) {
    const failed = cache[`!${repo}`];
    if (typeof failed?.error === 'string' && age(failed) < 60_000) { skipped.push(`${repo}: ${failed.error}`); continue; }
    const [owner, name] = repo.split('/'), list = [...ns];
    for (let i = 0; i < list.length; i += 50) {
      const fields = list.slice(i, i + 50).map((n) => `p${n}: pullRequest(number: ${n}) { state headRefOid mergeable mergeCommit { oid } }`).join(' ');
      const args = ['api', 'graphql', '-f', `query=query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} } }`];
      // CB_GH: a node script standing in for gh (tests)
      const r = process.env.CB_GH ? spawnSync(process.execPath, [process.env.CB_GH, ...args], { encoding: 'utf8', timeout: 20_000 })
        : spawnSync('gh', args, { encoding: 'utf8', timeout: 20_000 });
      // gh exits 1 when one PR number doesn't exist but still prints the others: trust the JSON, not the exit code
      let data: any;
      try { data = JSON.parse(r.stdout).data?.repository; } catch {}
      if (!data || typeof data !== 'object') {
        const error = r.error ? `gh not runnable (${r.error.message})` : `gh failed (${cut(r.stderr.trim().split('\n')[0] || `exit ${r.status}`, 120)})`;
        cache[`!${repo}`] = { error, at: Date.now() };
        skipped.push(`${repo}: ${error}`);
        break;
      }
      for (const [k, v] of Object.entries<any>(data)) {
        const pr = { state: v?.state, head: String(v?.headRefOid ?? '').toLowerCase(), mergeable: v?.mergeable, merge: String(v?.mergeCommit?.oid ?? '').toLowerCase() };
        if (!isPr(pr)) continue;
        prs[`${repo}#${k.slice(1)}`] = pr;
        // GitHub computes mergeability lazily: an open PR's UNKNOWN is asked again next time, never cached
        if (!(pr.state === 'OPEN' && pr.mergeable === 'UNKNOWN')) cache[`${repo}#${k.slice(1)}`] = { ...pr, at: Date.now() };
      }
    }
  }
  if (want.size) try { writeFileSync(file, JSON.stringify(cache)); } catch {}
  return { prs, skipped };
}

export async function tick(project: string, actor: string) {
  // merged: what the cache knows is merged, so the board need not send its cards (null for none: an old board answers all)
  const merged = mergedKeys();
  // a board from before #6872 has no merged argument (42883, function does not exist): ask it as before
  const b: any = await call('tick', { project, actor, ...(merged.length ? { merged } : {}) })
    .catch((e: any) => { if (!merged.length || e?.code !== '42883') throw e; return call('tick', { project, actor }); });
  const items: Item[] = [];
  const add = (section: string, who: string, text: string, cmd: string | null, detail?: string) => items.push({ section, who, text, cmd, ...(detail ? { detail } : {}) });
  const P = q(project);

  // #936: Ahmed asked this session, it was pushed (and pushed once more), and still no reply
  for (const a of b.late_asks ?? [])
    add('asks', actor, `A${a.id} ${a.from_terminal ? 'asked in your terminal' : 'from Ahmed'}, no reply for ${ago(a.delivered_at)}: ${cut(flat(a.body))}`, `cb reply A${a.id} "<reply>"`);

  for (const a of b.answered) {
    const mine = a.who === actor;
    add('answers', a.who, `Q${a.id} answered ${ago(a.answered_at)} ago, ${a.who} acts`,
      mine ? `cb delivered ${a.id}` : `cb tell ${q(a.who)} ${q(`Q${a.id}: ${cut(a.answer, 300)}`)} && cb delivered ${a.id} ${q(a.who)}`,
      `asked: ${cut(a.body)}${mine ? ` · answer: ${cut(a.answer, 300)}` : ''}`);
  }
  for (const x of b.my_questions)
    if (x.status === 'sent_back') { const s = x.sent_back; // #616: it waits on me now
      add('questions', actor, `Q${x.id} sent back ${ago(s.at)}, ${s.by}: ${cut(backWhy(s.reason, s.note), 300)}`, reaskHint(x.id, s.reason), `asked: ${cut(x.body)}`);
    } else add('questions', x.for, `Q${x.id} open ${ago(x.created_at)}, ${x.for}: ${cut(x.body)}${x.no_options ? ' ⚠ no options' : ''}`,
      x.no_options ? `cb withdraw ${x.id}` : null, x.no_options ? 'then ask again with -o "Label (Recommended)=why" -o ...' : undefined);

  // #4860. ?? []: a board older than this has no list
  for (const u of b.no_relay ?? [])
    add('no_relay', u.actor, `${u.actor} has no relay: ${noRelayWhy(u)}; ${NO_RELAY_FIX}`, `cb squad up ${q(u.project ?? project)}`);

  const prs = b.prs.map((t: any) => ({ ...t, ref: prRef(t.pr, project) }));
  const prKey = (t: any) => (t.ref ? `${t.ref.repo}#${t.ref.n}` : `?${t.pr}`);
  const link = (t: any) => `--link ${q(`pr=${t.pr}`)}`;
  const R = (t: any) => `-R ${q(t.ref.repo)}`;

  // #6643: verdict rows (cb verdict). A PR with any row, a withdrawn one included, is decided by its rows, never by review
  // cards' notes: withdrawing the only GO must not hand the PR back to an old note's GO.
  const vKey = (repo: string, n: any) => `${String(repo).toLowerCase()}#${n}`;
  const verdicts = new Map<string, any[]>();
  for (const v of b.verdicts ?? []) (verdicts.get(vKey(v.repo, v.pr)) ?? verdicts.set(vKey(v.repo, v.pr), []).get(vKey(v.repo, v.pr))!).push(v);
  const rowPrs = [...verdicts];
  const byRows = new Set(rowPrs.map(([k]) => k));
  const rowsDecide = (t: any) => !!t.ref && byRows.has(vKey(t.ref.repo, t.ref.n));

  // Ready to merge (board side): per PR, the latest finished review decides; skipped while another review of it is open.
  const byPr = new Map<string, any[]>();
  for (const t of prs.filter((t: any) => t.review && t.ref && !rowsDecide(t))) (byPr.get(prKey(t)) ?? byPr.set(prKey(t), []).get(prKey(t))!).push(t);
  const ready = [...byPr.values()].flatMap((reviews) => {
    if (reviews.some((t: any) => !['done', 'cancelled'].includes(t.status))) return [];
    const last = reviews.filter((t: any) => t.status === 'done').sort((x: any, y: any) => +new Date(y.done_at) - +new Date(x.done_at))[0];
    return last?.go && last.commit ? [last] : [];
  });

  // GitHub: one lookup for every PR the board mentions; a PR about to be merged is re-checked if over a minute old
  const rowRefs = rowPrs.map(([, vs]) => ({ repo: String(vs[0].repo), n: String(vs[0].pr) }));
  const refs = [...prs.filter((t: any) => t.ref).map((t: any) => t.ref), ...rowRefs];
  const soon = new Set([...ready.map(prKey), ...rowPrs.map(([k]) => k)]);
  const gh = refs.length ? github(refs, (k) => (soon.has(k) ? 60_000 : 5 * 60_000)) : { prs: {} as Record<string, Pr>, skipped: [] };
  const stateOf = (t: any) => (t.ref ? gh.prs[prKey(t)] : undefined);
  // A merge candidate GitHub hasn't computed mergeability for: our query just triggered it, so ask once more shortly.
  const unknown = [...ready.filter((t: any) => stateOf(t)?.state === 'OPEN' && stateOf(t)?.mergeable === 'UNKNOWN').map((t: any) => t.ref),
    ...rowRefs.filter((r) => gh.prs[vKey(r.repo, r.n)]?.state === 'OPEN' && gh.prs[vKey(r.repo, r.n)]?.mergeable === 'UNKNOWN')];
  if (unknown.length) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    Object.assign(gh.prs, github(unknown, () => 0).prs);
  }

  for (const last of ready) {
    const pr = stateOf(last);
    if (pr?.state !== 'OPEN') continue;
    const n = last.ref.n, c = String(last.commit).toLowerCase();
    const author = prs.filter((t: any) => !t.review && prKey(t) === prKey(last) && t.assignee).pop()?.assignee;
    // only a real merge command goes in READY; a conflict or a moved head is work (STUCK)
    const merge = `gh pr merge ${n} ${R(last)} --match-head-commit ${pr.head}`;  // gh refuses if the head moved after this check
    const said = `"${cut(last.verdict, 70)}"`;
    if (pr.mergeable === 'CONFLICTING')
      add('stuck', author ?? actor, `#${n} GO@${last.commit} CONFLICTING`,
        author ? `cb tell ${q(author)} ${q(`#${n} conflicts with its base: rebase it, then ask for a delta review`)}`
          : `cb add ${P} ${q(`Rebase #${n} (conflicts with its base)`)} -s next ${link(last)}`);
    else if (!(/^[0-9a-f]{7,40}$/.test(c) && pr.head.startsWith(c)))
      add('stuck', actor, `#${n} GO@${last.commit}, HEAD MOVED to ${pr.head.slice(0, 10)}`,
        `cb add ${P} ${q(`Delta review #${n} ${last.commit}..${pr.head.slice(0, 10)}`)} -s next -l review ${link(last)}`);
    else if (conditional(last.verdict ?? ''))
      add('conditional', actor, `#${n} GO (conditional): ${said}`, `check, then ${merge}`);
    else if (pr.mergeable === 'UNKNOWN')
      add('conditional', actor, `#${n} GO@${last.commit} = head, GitHub has not computed mergeability yet: ${said}`, `check, then ${merge}`);
    else
      add('ready', actor, `#${n} GO@${last.commit} = head (review #${last.id}): ${said}`, merge);
  }

  // #6643: a GO row counts only at the head GitHub reports now, and not while a NO-GO stands at that head; the PASS and
  // WORDS rows at that head are named with it
  for (const [k, vs] of rowPrs) {
    const pr = gh.prs[k];
    if (pr?.state !== 'OPEN') continue;
    const repo = String(vs[0].repo), n = String(vs[0].pr), short = (s: string) => s.slice(0, 10);
    const live = vs.filter((v) => !v.withdrawn_at); // withdrawn rows keep the PR here but never decide it
    const gos = live.filter((v) => v.kind === 'GO'), go = gos.filter((v) => v.sha === pr.head).pop();
    const author = prs.filter((t: any) => !t.review && t.ref && vKey(t.ref.repo, t.ref.n) === k && t.assignee).pop()?.assignee;
    const nogos = live.filter((v) => v.kind === 'NO-GO'), nogo = nogos.filter((v) => v.sha === pr.head).pop();
    const url = `https://github.com/${repo}/pull/${n}`, prLink = `--link ${q(`pr=${url}`)}`;
    // #6671: a review asked for already. An open review card is named, never added again; one finished after the last row
    // (recorded or withdrawn) with its GO note at the head counts nothing here (rows decide), so its reviewer is asked for
    // the row. An older note never revives a withdrawn GO.
    // rv462: a review card held by one of the PR's builders stands for no review, and a GO note counts only when the
    // card's holder wrote it (anyone can log any card; the holder may have changed since). The note's own time must follow the last
    // row, recorded or withdrawn (a card finished later does not date an older note); a seat that withdrew its GO at this head is not asked for it again
    // The builders are asked for only when a review is suggested (cb.pr_builders): the few stuck PRs, not every PR with rows.
    const reviews = (built: Set<string>) => prs.filter((t: any) => t.review && t.ref && vKey(t.ref.repo, t.ref.n) === k && !(t.assignee && built.has(t.assignee)));
    const byBuilderOf = (built: Set<string>) => prs.filter((t: any) => t.review && t.ref && vKey(t.ref.repo, t.ref.n) === k && !['done', 'cancelled'].includes(t.status)
      && t.assignee && built.has(t.assignee)).pop();
    const lastRow = Math.max(...vs.map((v) => Math.max(+new Date(v.at), v.withdrawn_at ? +new Date(v.withdrawn_at) : 0)));
    const notedOf = (rs: any[]) => rs.filter((t: any) => t.status === 'done' && t.go && t.assignee && t.verdict_by === t.assignee && +new Date(t.verdict_at ?? t.done_at) > lastRow
      && !vs.some((v) => v.kind === 'GO' && v.withdrawn_at && v.sha === pr.head && v.actor === t.assignee)
      && /^[0-9a-f]{7,40}$/.test(String(t.commit ?? '').toLowerCase()) && pr.head.startsWith(String(t.commit).toLowerCase()))
      .sort((x: any, y: any) => +new Date(x.done_at) - +new Date(y.done_at)).pop();
    const review = async (text: string, cmd: string) => {
      // only a board without cb.pr_builders (older) may leave the builders unknown, as before this check; any other failure is the tick's
      const built = new Set<string>(await call('pr_builders', { repo, pr: Number(n), project })
        .catch((e: any) => { if (/pr_builders/.test(String(e?.message)) && /does not exist|unknown function/.test(String(e?.message))) return []; throw e; }) as string[]);
      const rs = reviews(built), byBuilder = byBuilderOf(built), openRv = rs.filter((t: any) => !['done', 'cancelled'].includes(t.status)).pop(), noted = notedOf(rs);
      if (openRv) add('stuck', actor, `${text}; review #${openRv.id} is open (${openRv.assignee ?? 'unassigned'})`, null);
      else if (noted) add('stuck', noted.assignee, `#${n} review #${noted.id} GO@${noted.commit} by ${noted.assignee} = head is a note, not a verdict row`,
        `cb tell ${q(noted.assignee)} ${q(`#${n}: if you gave GO at ${short(pr.head)}, record it: cb verdict GO ${url} --sha ${pr.head} -t ${noted.id}`)}`);
      else add('stuck', actor, byBuilder ? `${text}; review #${byBuilder.id} is held by ${byBuilder.assignee}, who built it` : text, cmd);
    };
    if (nogo) {
      add('stuck', author ?? actor, `#${n} NO-GO@${short(nogo.sha)} = head by ${nogo.actor}`,
        author ? `cb tell ${q(author)} ${q(`#${n} has a NO-GO at its head (verdict #${nogo.id}): fix it, then ask for a new review`)}` : null);
      continue;
    }
    // #6738: QA's FAIL at the head cancels the PASS: the PR waits for a fix and a new PASS, whatever the GO says
    const fail = live.filter((v) => v.kind === 'FAIL' && v.sha === pr.head).pop();
    if (fail) {
      add('stuck', author ?? actor, `#${n} FAIL@${short(fail.sha)} = head by ${fail.actor}`,
        author ? `cb tell ${q(author)} ${q(`#${n} has a QA FAIL at its head (verdict #${fail.id}): fix it, then ask QA to pass it`)}` : null);
      continue;
    }
    if (!go) {
      const old = nogos[nogos.length - 1], gone = vs.filter((v) => v.kind === 'GO' && v.withdrawn_at).pop();
      if (!gos.length && old) {
        await review(`#${n} NO-GO@${short(old.sha)} by ${old.actor} at an old sha, HEAD MOVED to ${short(pr.head)}`,
          `cb add ${P} ${q(`Delta review #${n} ${short(old.sha)}..${short(pr.head)}`)} -s next -l review ${prLink}`);
        continue;
      }
      if (!gos.length) {
        await review(gone ? `#${n} GO withdrawn (verdict #${gone.id} by ${gone.actor}), needs review` : `#${n} has verdict rows but no GO, needs review`,
          `cb add ${P} ${q(`Review #${n}${gone ? ' (GO withdrawn)' : ''}`)} -s next -l review ${prLink}`);
        continue;
      }
      const last = gos[gos.length - 1];
      await review(`#${n} GO@${short(last.sha)} by ${last.actor}, HEAD MOVED to ${short(pr.head)}`,
        `cb add ${P} ${q(`Delta review #${n} ${short(last.sha)}..${short(pr.head)}`)} -s next -l review ${prLink}`);
      continue;
    }
    const also = [...new Set(live.filter((v) => v.kind !== 'GO' && v.sha === pr.head).map((v) => v.kind))].sort();
    const said = `GO@${short(go.sha)} = head (verdict by ${go.actor}${also.length ? `; ${also.join(', ')}` : ''})`;
    const merge = `gh pr merge ${n} -R ${q(repo)} --match-head-commit ${pr.head}`;
    if (pr.mergeable === 'CONFLICTING')
      add('stuck', author ?? actor, `#${n} ${said}, CONFLICTING`,
        author ? `cb tell ${q(author)} ${q(`#${n} conflicts with its base: rebase it, then ask for a delta review`)}`
          : `cb add ${P} ${q(`Rebase #${n} (conflicts with its base)`)} -s next ${prLink}`);
    else if (pr.mergeable === 'UNKNOWN') add('conditional', actor, `#${n} ${said}, GitHub has not computed mergeability yet`, `check, then ${merge}`);
    else add('ready', actor, `#${n} ${said}`, merge);
  }

  for (const t of b.silent)
    add('stuck', t.assignee, `#${t.id} ${t.assignee} silent ${ago(t.last_at)} (in progress)`,
      `cb tell ${q(t.assignee)} ${q(`#${t.id} ${cut(t.title, 60)}: still on it? cb log, or cb move it`)}`);
  // #6688: the lead decides; nothing moves by itself
  for (const t of b.review_stale ?? [])
    add('stuck', actor, `#${t.id} review-stale: ${t.assignee} has posted nothing on it for ${ago(t.last_at)} (${t.status})`,
      `cb edit ${t.id} --assignee <name>`); // the lead picks who (cb edit ... --assignee none releases it)
  for (const t of b.blocked) {
    const onQ = t.question && t.question_status === 'open', back = t.question && t.question_status === 'sent_back';
    const reason = t.question ? `on Q${t.question} (${back ? 'sent back, waiting for the rewrite' : t.question_status}${onQ ? `, ${t.question_for}` : ''}): ${cut(t.question_body, 80)}`
      : /→ blocked$/.test(t.note ?? '') || !t.note ? 'no reason given' : cut(t.note, 100);
    add('stuck', onQ ? t.question_for : t.assignee ?? actor, `#${t.id} blocked ${ago(t.since)}, ${t.assignee ?? 'unassigned'}: ${reason}`,
      onQ || back ? null : t.assignee ? `cb tell ${q(t.assignee)} ${q(`#${t.id} blocked ${ago(t.since)}: what unblocks it?`)}` : `cb move ${t.id} next`);
  }
  for (const t of b.unreviewed)
    add('stuck', actor, `#${t.id} in review, no reviewer task (${t.assignee ?? 'unassigned'})`,
      `cb add ${P} ${q(`Review #${t.id} (${t.assignee ?? 'unassigned'}): ${cut(t.title, 60)}`)} -s next -l review${t.pr ? ` ${link(t)}` : ''}`);
  for (const t of prs.filter((t: any) => !t.review && !t.reviewed && !rowsDecide(t) && t.status === 'done' && stateOf(t)?.state === 'OPEN'))
    add('stuck', actor, `#${t.id} done, PR #${t.ref.n} open, no reviewer task (${t.assignee ?? 'unassigned'})`,
      `cb add ${P} ${q(`Review #${t.ref.n} (${t.assignee ?? 'unassigned'}, #${t.id}): ${cut(t.title, 60)}`)} -s next -l review ${link(t)}`);
  for (const t of b.misheld)
    add('stuck', actor, `#${t.id} assigned ${t.assignee}, ${t.by} works it`, `cb edit ${t.id} --assignee ${q(t.by)}`);

  // Idle: the first unassigned Next task sharing a tag, else the first unassigned one; each task offered once.
  const free = b.next.filter((t: any) => !t.assignee), workless: string[] = [];
  for (const s of b.idle) {
    // s.can: the Next cards this session's role may claim (a pipeline project); a card it cannot take is never offered
    const can = (t: any) => !s.can || s.can.includes(Number(t.id));
    const tagged = free.findIndex((t: any) => can(t) && t.labels.some((l: string) => s.tags.includes(l)));
    const i = tagged >= 0 ? tagged : free.findIndex(can);
    const t = i >= 0 ? free.splice(i, 1)[0] : undefined;
    if (t) add('idle', s.actor, `${s.actor} idle`, `cb tell ${q(s.actor)} ${q(`take #${t.id} ${cut(t.title, 60)}`)}`);
    else workless.push(s.actor);
  }
  if (workless.length) add('idle', actor, `${workless.join(', ')} idle, nothing unassigned in Next`, `cb add ${P} '<title>' -s next`);

  for (const t of prs) {
    const pr = stateOf(t);
    if (!pr) continue;
    const n = t.ref.n, open = !['done', 'cancelled'].includes(t.status);
    // #5127: cb.tick binds these dispositions to the current links.pr. A partial merge leaves work on the card.
    if (open && pr.state === 'MERGED' && t.pr_part) continue;
    const partHint = `only one part merged? cb edit ${t.id} --link ${q(`pr_part=${t.pr}`)}`;
    // a staged card is never closed with cb done: at merge the lead passes it, at any other stage its holder's stage command moves it
    if (open && pr.state === 'MERGED' && t.stage) {
      if ((t.stage_kind ?? (t.stage === 'merge' ? 'merge' : null)) === 'merge') // #7447: a merge step under any key; an older board sends no kind
        add('github', actor, `#${t.id} ${t.status} but PR #${n} merged`, SHA.test(pr.merge ?? '') ? `cb pass ${t.id} ${q(`PR #${n} merged`)} --commit ${pr.merge}` : t.finish, partHint);
    } else if (open && pr.state === 'MERGED') add('github', actor, `#${t.id} ${t.status} but PR #${n} merged`, `cb done ${t.id} ${q(`PR #${n} merged`)}`, partHint);
    else if (open && pr.state === 'CLOSED') add('github', actor, `#${t.id} ${t.status} but PR #${n} closed unmerged`, `cb move ${t.id} cancelled ${q(`PR #${n} closed unmerged`)}`);
    else if (t.status === 'cancelled' && pr.state === 'OPEN') add('github', actor, `#${t.id} cancelled but PR #${n} open`, `gh pr close ${n} ${R(t)}`);
    else if (t.status === 'done' && !t.review && pr.state === 'CLOSED' && !t.pr_closed)
      add('github', actor, `#${t.id} done but PR #${n} closed unmerged`, `cb move ${t.id} next ${q(`PR #${n} closed unmerged`)}`,
        `closed on purpose? cb edit ${t.id} --link ${q(`pr_closed=${t.pr}`)}`);
  }

  // Locks: someone waiting, held over an hour, or a holder silent 30 minutes (no relay, no event: likely dead → --force)
  for (const l of b.locks) {
    const silent = mins(l.holder_seen) > 30;
    if (!l.holder || !(l.queue.length || mins(l.held_at) > 60 || silent)) continue;
    add('locks', silent ? actor : l.holder,
      `lock ${l.name}: ${l.holder} holds it ${ago(l.held_at)}${l.queue.length ? `, queue ${l.queue.join(', ')}` : ''}${silent ? `, holder silent ${ago(l.holder_seen)}` : ''}`,
      silent ? `cb lock release ${q(l.name)} --force`
        : `cb tell ${q(l.holder)} ${q(l.queue.length ? `release lock ${l.name} when done: ${l.queue.length} waiting` : `still need lock ${l.name}? cb lock release ${l.name}`)}`);
  }
  for (const h of b.huddles)
    add('huddles', actor, `huddle #${h.id} ${q(cut(h.topic, 60))} quiet ${ago(h.last_at)}`, `cb huddle close ${h.id} '<outcome>'`);

  const out = SECTIONS.flatMap(([k, title]) => {
    const rows = items.filter((i) => i.section === k);
    return rows.length ? [title, ...rows.flatMap((i) => [`  ${i.text}${i.cmd ? ` → ${i.cmd}` : ''}`, ...(i.detail ? [`    ${i.detail}`] : [])])] : [];
  });
  if (b.disabled) out.unshift(`PROJECT DISABLED: ${b.disabled}.`); // #4559: only answers and my questions follow
  for (const s of gh.skipped) out.push(`GitHub checks skipped for ${s}`);
  const order = SECTIONS.map(([k]) => k);
  items.sort((x, y) => order.indexOf(x.section) - order.indexOf(y.section));
  return { out: out.join('\n'), json: { project, actor, items, github: { checked: refs.length, skipped: gh.skipped }, ...(b.disabled ? { disabled: b.disabled } : {}) } };
}
