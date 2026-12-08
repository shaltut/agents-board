// #6647: PR heads merged onto the default branch's tip in the runner's slot clone (cb run --train; a --pr job is a train of one).
// Commits only (merge-tree and commit-tree), no work tree: runner-job's usual link drop, checkout and clean come after, so a link a job
// left in the slot is never followed by a merge.

/** What a git call gave: its exit code and, captured, its stdout. */
export type GitRan = { code: number | null; out: string };
/** Runs git in the slot clone (runner-job's git: hooks off, the job's base env); capture keeps stdout. */
export type Git = (args: string[], capture?: boolean) => Promise<GitRan>;
export type Merged = { branch: string; base: string; heads: { pr: number; sha: string }[]; merge: string; note: string };

const FULL = /^[0-9a-f]{40}$/;
const prList = (prs: number[]) => prs.map((n, i) => `${i ? '#' : 'PR #'}${n}`).join(', ');

// #7420: a fetch from origin that fails is tried again after each wait (3 tries in all): a short network failure on a runner's
// machine ended every job it held as an error. A test shortens the waits; a stop ends a wait at once
export const FETCH_WAITS_MS: readonly number[] = [5_000, 20_000];
export type Retry = { waits?: readonly number[]; log: (line: string) => void };
const pause = (ms: number, stop: AbortSignal) => new Promise<void>((done) => {
  if (stop.aborted) return done();
  const t = setTimeout(() => { stop.removeEventListener('abort', end); done(); }, ms);
  const end = () => { clearTimeout(t); done(); };
  stop.addEventListener('abort', end, { once: true });
});
/** The fetch, again after each wait while it fails. missing: asked after a failure, true when origin answered that it has no such
 *  ref (then no more tries). What the last try gave; missing set when origin said so. */
export async function fetchOrigin(git: Git, args: string[], stop: AbortSignal, log: (line: string) => void, waits: readonly number[] = FETCH_WAITS_MS,
  missing?: () => Promise<boolean>): Promise<GitRan & { missing?: true }> {
  for (let i = 0; ; i++) {
    const r = await git(args);
    if (r.code === 0 || stop.aborted) return r;
    if (missing && (await missing())) return { ...r, missing: true };
    if (i >= waits.length || stop.aborted) return r;
    const ms = waits[i]!;
    log(`runner: fetch failed, trying again in ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}\n`);
    await pause(ms, stop);
    if (stop.aborted) return r;
  }
}
/** #7436: whether a commit is on a branch of origin (refs/remotes/origin/ alone: a fork's head is on none). The slot fetched the
 *  branches before the PR's head: a push to the PR's branch in between leaves the new head on none it knows, so before saying no the
 *  branches are fetched once more and asked again. 'on' or 'fork' only from a query that worked ('fork' only after that fetch
 *  worked too); 'unreachable': the fetch failed and origin does not answer (#7420: the job is handed back); 'failed': git could not
 *  tell. null: stopped. */
export type OnBranch = 'on' | 'fork' | 'unreachable' | 'failed';
export async function onOriginBranch(git: Git, sha: string, stop: AbortSignal, retry: Retry): Promise<OnBranch | null> {
  const ask = async () => {
    const r = await git(['for-each-ref', '--count=1', '--contains', sha, '--format=%(refname)', 'refs/remotes/origin/'], true);
    return r.code !== 0 ? 'failed' : r.out.trim() ? 'on' : 'fork';
  };
  if ((await ask()) === 'on') return 'on';
  if (stop.aborted) return null;
  const f = await fetchOrigin(git, ['fetch', '--prune', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'], stop, retry.log, retry.waits);
  if (stop.aborted) return null;
  if (f.code !== 0) {
    const ls = await git(['ls-remote', '--exit-code', 'origin', 'HEAD'], true);
    return stop.aborted ? null : ls.code === 0 || ls.code === 2 ? 'failed' : 'unreachable';
  }
  const again = await ask();
  return stop.aborted ? null : again;
}
/** #7420: whether origin has a pull request's head: true when it answered and named none (ls-remote --exit-code: 2), false when
 *  it named one, null when it did not answer */
export async function pullMissing(git: Git, n: number): Promise<boolean | null> {
  const r = await git(['ls-remote', '--exit-code', 'origin', `refs/pull/${n}/head`], true);
  return r.code === 2 ? true : r.code === 0 ? false : null;
}

/** The first pair of PRs (in train order) that change one same file, and the first such file by name; null when they are
 *  file-disjoint. The board's cb._train_check applies the same rule at queue time to the files gh listed. */
export function trainOverlap(files: [number, string[]][]): { a: number; b: number; file: string } | null {
  for (let i = 0; i < files.length; i++) {
    const mine = new Set(files[i]![1]);
    for (let k = i + 1; k < files.length; k++) {
      const shared = files[k]![1].filter((f) => mine.has(f)).sort();
      if (shared.length) return { a: files[i]![0], b: files[k]![0], file: shared[0]! };
    }
  }
  return null;
}

/** The version `git version` printed ("git version 2.53.0.windows.3"), when it is below 2.38 (merge-tree --write-tree came then);
 *  null when it is new enough, or says no version (the merge itself then fails loudly). */
export function gitTooOld(out: string): string | null {
  const m = /git version (\d+)\.(\d+)(?:\.\d+)?/.exec(out);
  if (!m) return null;
  return Number(m[1]) < 2 || (Number(m[1]) === 2 && Number(m[2]) < 38) ? m[0].slice('git version '.length) : null;
}

/** Each PR's head (GitHub's refs/pull/<n>/head) is fetched and must be on a branch of origin (a fork's head is on none); two or more
 *  must change different files (git's own lists, from main's tip); then they are merged onto that tip in order.
 *  { error }: the words the job ends with. null: stopped. */
export async function mergeOnMain(git: Git, prs: number[], stop: AbortSignal, retry: Retry = { log: () => {} }): Promise<Merged | { error: string; unreachable?: true } | null> {
  const train = prs.length > 1;
  const v = await git(['version'], true);
  if (stop.aborted) return null;
  const old = gitTooOld(v.out);
  if (old) return { error: `error: git 2.38 or newer needed for trains, this runner has ${old}: update git on the runner's machine` };
  // main, then master: never origin/HEAD. A job's code owns the slot's .git between the runner's calls, and the fetch rewrites the
  // branch tips but never that symref, so a job could point it at any branch and every later merge in the slot would go onto it
  let branch = '', base = '';
  for (const b of ['main', 'master']) {
    const r = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}^{commit}`], true);
    if (stop.aborted) return null;
    if (r.code === 0 && FULL.test(r.out.trim())) { branch = b; base = r.out.trim(); break; }
  }
  if (!base) return { error: 'error: origin has no main or master branch to merge onto' };
  const heads: { pr: number; sha: string }[] = [];
  let fetched = false;
  // #6683: the fetch leaves refs/cb-train/<n> (and an older refs/cb-pr/<n>) in the slot clone. Drop them on the way out.
  const dropRefs = async () => {
    for (const n of prs) {
      for (const name of [`refs/cb-train/${n}`, `refs/cb-pr/${n}`]) {
        const has = await git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`], true);
        if (has.code === 0) await git(['update-ref', '-d', name], true);
      }
    }
  };
  try {
    for (const n of prs) {
      let answered: boolean | null = null;
      const f = await fetchOrigin(git, ['fetch', '--no-tags', 'origin', `+refs/pull/${n}/head:refs/cb-train/${n}`], stop, retry.log, retry.waits,
        async () => (answered = await pullMissing(git, n)) === true);
      fetched = true;
      if (stop.aborted) return null;
      // #7420: "no such pull request" only when origin answered so; an origin that did not answer is the network's, not the number's
      if (f.missing) return { error: `error: PR #${n} has no head on origin (no such pull request): check the number` };
      if (f.code !== 0) return answered === null ? { error: `error: PR #${n}: origin could not be reached`, unreachable: true } : { error: `error: PR #${n}: its head could not be fetched from origin` };
      const h = await git(['rev-parse', '--verify', '--quiet', `refs/cb-train/${n}^{commit}`], true);
      if (stop.aborted) return null;
      if (h.code !== 0 || !FULL.test(h.out.trim())) return { error: `error: PR #${n} has no head on origin: check the number` };
      const on = await onOriginBranch(git, h.out.trim(), stop, retry); // #7436: a push in between is fetched, not refused
      if (on === null) return null;
      if (on === 'unreachable') return { error: `error: PR #${n}: origin could not be reached`, unreachable: true };
      if (on === 'failed') return { error: `error: PR #${n}: could not tell whether its head is on a branch of origin: see the job log` };
      if (on === 'fork') return { error: `error: PR #${n} is not from a branch of this repo (its head is on no branch of origin: a fork, or a deleted branch): only this repo's branches are run` };
      heads.push({ pr: n, sha: h.out.trim() });
    }
    if (train) {
      // --no-renames: a rename counts as both its paths
      const files: [number, string[]][] = [];
      for (const { pr, sha } of heads) {
        const d = await git(['diff', '--no-renames', '--name-only', '-z', `${base}...${sha}`], true);
        if (stop.aborted) return null;
        if (d.code !== 0) throw new Error(`git diff exited ${d.code}`);
        files.push([pr, d.out.split('\0').filter(Boolean)]);
      }
      const hit = trainOverlap(files);
      if (hit) return { error: `error: PR #${hit.a} and PR #${hit.b} both change ${hit.file}: a train takes PRs that change different files` };
    }
    let cur = base;
    const done: number[] = [];
    for (const { pr, sha } of heads) {
      // exit 0: merged, the tree first; 1: conflicts, the tree then the conflicted paths; anything else: git could not (before 2.38
      // merge-tree has no --write-tree)
      const m = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', cur, sha], true);
      if (stop.aborted) return null;
      const [tree, ...conflicted] = m.out.split('\0').filter(Boolean);
      if (m.code === 1) {
        const names = [...new Set(conflicted)];
        const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ', ...' : '');
        return { error: `error: merge conflict: PR #${pr} does not merge onto ${branch} ${base.slice(0, 12)}${done.length ? ` + ${prList(done)}` : ''}${shown ? ` (${shown})` : ''}: rebase it on ${branch}${train ? ', or leave it out of the train' : ''}` };
      }
      if (m.code !== 0 || !tree || !FULL.test(tree)) throw new Error(`git merge-tree --write-tree exited ${m.code} (git 2.38 or newer is needed)`);
      // a throwaway merge in the slot clone, never pushed: a fixed name, and no signing (a key prompt would hang the job)
      const c = await git(['-c', 'user.name=cb-runner', '-c', 'user.email=cb-runner@localhost', 'commit-tree', '--no-gpg-sign', tree, '-p', cur, '-p', sha, '-m', `train: merge PR #${pr}`], true);
      if (stop.aborted) return null;
      if (c.code !== 0 || !FULL.test(c.out.trim())) throw new Error(`git commit-tree exited ${c.code}`);
      cur = c.out.trim();
      done.push(pr);
    }
    const note = `train ${prList(prs)} on ${branch} ${base.slice(0, 12)}: merge ${cur.slice(0, 12)} (heads ${heads.map((h) => `#${h.pr} ${h.sha.slice(0, 12)}`).join(', ')}). `;
    return { branch, base, heads, merge: cur, note };
  } finally {
    if (fetched) await dropRefs();
  }
}
