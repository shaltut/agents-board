// #6644: a card closes itself when its own PR merges (its branch names it, or a "Fixes #<card>" line of its own), never
// on a PR that only mentions it (the #6566 slip). The rules are SQL (cb._pr_own_cards, cb.github_pr_merged); the GitHub
// poller only hands them each merge, against a fake gh runner: never the real gh or GitHub.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, postgres, TEST_URL } from './helpers.ts'; // sets CB_DATABASE_URL before the server's db client loads

const gh = await import('../server/github.ts');
const { sql: serverSql } = await import('../server/db.ts');
const clients: any[] = [];
after(() => Promise.all([...clients.map((c) => c.end()), serverSql.end()]));
const conn = (name: string) => { const c = postgres(TEST_URL, { onnotice: () => {}, connection: { application_name: name } }); clients.push(c); return c; };

const R = 'acme/widgets', WEB = `https://github.com/${R}`;
const T0 = '2026-11-11T10:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString().replace('.000', '');
const NOW = new Date(Date.parse(T0) + 180 * 60_000);
const OLD = '2026-10-01T00:00:00Z';
const pr = (n: number, o: any = {}) => ({ number: n, title: `Change ${n}`, html_url: `${WEB}/pull/${n}`, state: 'open', body: '',
  user: { login: 'dev1' }, author_association: 'MEMBER', created_at: OLD, updated_at: at(30), merged_at: null, closed_at: null,
  head: { ref: `topic-${n}`, repo: { full_name: R } }, ...o });
const merged = (n: number, o: any = {}) => pr(n, { state: 'closed', merged_at: at(20), closed_at: at(20), merge_commit_sha: `${n}abc123def`, ...o });

/** `gh api` stand-in: the PR list (page 1 only, every state: the poller filters) of R and of the other repos given,
 *  nothing else. Records calls. */
function fakeGh(pulls: () => any[], others: Record<string, () => any[]> = {}) {
  const calls: string[] = [];
  const lists: Record<string, () => any[]> = { [R]: pulls, ...others };
  return { calls, run: async (args: string[]) => {
    const path = args.find((a) => a.startsWith('repos/'))!;
    calls.push(path);
    const [p, q] = path.split('?'), repo = /^repos\/([^/]+\/[^/]+)\/pulls$/.exec(p)?.[1];
    const out = repo && lists[repo] && new URLSearchParams(q).get('page') === '1' ? lists[repo]() : [];
    if (out instanceof Error) throw out; // a list may stand for GitHub failing
    return JSON.stringify(args.includes('--slurp') ? [out] : out);
  } };
}

async function board(o: { cardProjects?: string[] } = {}) {
  const sql = await freshDb(); clients.push(sql);
  await sql`select cb.ensure_project('iris'), cb.ensure_project('iris-squad'), cb.ensure_project('elsewhere')`;
  const watch = Number((await sql`select cb.task_add(project => 'claude-board', title => 'GitHub repo events to orch', actor => 'W1@pc') as id`)[0].id);
  await sql`insert into cb.settings (key, value) values (${'github:' + R},
    ${sql.json({ since: T0, to: 'orch@shaltoot', project: 'iris', card_projects: o.cardProjects ?? ['iris-squad'], last_ok: null, last_error: null, prs: {} })})`;
  // the test's merges are dated before today: closing counts from before them (a real board counts from its deploy)
  await sql`update cb.projects set merge_close_since = ${OLD}`;
  const add = async (title: string, project = 'iris', priority = 'P2') =>
    Number((await sql`select cb.task_add(project => ${project}, title => ${title}, status => 'next', priority => ${priority}, actor => 'W1@pc') as id`)[0].id);
  return { sql, watch, add };
}
const status = async (sql: any, id: number) => (await sql`select status from cb.tasks where id = ${id}`)[0].status;
const notes = async (sql: any, id: number) => (await sql`select summary from cb.events where task_id = ${id} and kind = 'note' order by id`).map((e: any) => e.summary as string);
const poll = (f: ReturnType<typeof fakeGh>, watch: number, now = NOW) => gh.pollRepo(R, { run: f.run, now, logTask: watch });

test('_pr_own_cards: the branch <prefix>/<card>-word, or a body line that is only "Fixes #<card>" / "Closes #<card>"; nothing else', async () => {
  const { sql } = await board();
  const own = async (head: string | null, body: string | null) =>
    (await sql`select cb._pr_own_cards(${head}, ${body}) as r`)[0].r.map(Number).sort((a: number, b: number) => a - b);
  assert.deepEqual(await own('fix/6644-close-on-merge', ''), [6644]);
  assert.deepEqual(await own('Feat/12', null), [12]);
  assert.deepEqual(await own('topic', 'Summary\r\n\r\nFixes #6644\r\n'), [6644], 'CRLF bodies');
  assert.deepEqual(await own(null, '  closes #7.\nFixes #8'), [7, 8]);
  assert.deepEqual(await own('fix/5-x', 'Fixes #5'), [5], 'once');
  for (const [head, body] of [
    ['fix/4201-4205-two', ''], ['chore/2026-11-27-cleanup', ''], ['release/12', ''], ['fix-12-x', ''], ['fix/12x', ''],
    [null, 'see #6566'], [null, 'card 6566'], [null, 'Card: 6566'], [null, 'Fixes #6566 and #6567'], [null, 'This fixes #6566'],
    [null, 'Fixes 6566'], [null, '- Fixes #6566'], [null, 'Fixes #'], [null, 'Fixes #1234567890'],
    [null, 'Fixes #1\nFixes #2\nFixes #3\nFixes #4'],  // more than 3 cards: none
    // #6682: a Fixes line inside a fence is a pasted example; a leading zero is not a card id (06644 must not close 6644)
    [null, '```md\nFixes #6644\n```'], [null, '~~~\nCloses #6644\n~~~'], [null, 'Fixes #06644'], ['fix/06644-x', ''],
  ] as [string | null, string][]) assert.deepEqual(await own(head, body), [], JSON.stringify([head, body]));
  assert.deepEqual(await own(null, '```\nFixes #1\n```\nFixes #8'), [8], 'a Fixes line after the fence still counts');
  // #6682, R4 NO-GO #967: a shorter fence, or the other marker, does not close a longer one. The Fixes line stays an example.
  assert.deepEqual(await own(null, '````\n```\nFixes #1\n```\n````\nFixes #8'), [8], 'a shorter inner fence does not close');
  assert.deepEqual(await own(null, '```\n~~~\nFixes #1\n~~~\n```\nFixes #8'), [8], 'the other marker does not close');
  assert.deepEqual(await own(null, '```\nFixes #1\n```md\nFixes #8'), [], 'a marker with trailing text does not close');
  // #6682, R4 NO-GO #971: the tail is only what follows that same-character run, so ```~ does not close ```.
  assert.deepEqual(await own(null, '```\n```~\nFixes #123\n```\nFixes #8'), [8], 'a tilde after the backtick run does not close');
  // #6682, R4 NO-GO #977: an inline span is not a fence, and a tab is four columns so it is not a delimiter.
  assert.deepEqual(await own(null, '```sample```\n```\nFixes #123\n```\nFixes #8'), [8], 'an inline code span does not open a fence');
  assert.deepEqual(await own(null, '```\n\t```\nFixes #123\n```\nFixes #8'), [8], 'a tab before a fence does not close it');
  // a lone CR is a line ending. Deleting it would join the next line on (Fixes #1<CR>2 would close 12).
  assert.deepEqual(await own(null, 'Fixes #1\r2'), [1], 'a CR-only break does not join the next line');
  assert.deepEqual(await own(null, 'Fixes #66\r44'), [66], 'digits after a CR are not part of the card');
  // GitHub's longest body (65,536 characters) of lines parses quickly
  const t0 = performance.now();
  assert.deepEqual(await own(null, '\n'.repeat(65_535) + 'x'), []);
  assert.deepEqual(await own(null, ' \n'.repeat(30_000) + 'Fixes #9'), [9]);
  assert.ok(performance.now() - t0 < 1000, `took ${Math.round(performance.now() - t0)} ms`);
});

test('#6682: a PR that only Fixes a card closes that card and makes no mirror card', async () => {
  const { sql, watch, add } = await board();
  const c = await add('the work');
  await poll(fakeGh(() => [merged(50, { body: `Fixes #${c}` })]), watch);
  assert.equal(await status(sql, c), 'done');
  assert.deepEqual((await sql`select title from cb.tasks where created_by = 'github'`).map((t: any) => t.title), []);
});

test('the level: p2 by default (off | p2 | all); only Ahmed changes it, from the dashboard; the settings page shows it', async () => {
  const { sql } = await board();
  assert.equal((await sql`select cb.squad_page('iris') as r`)[0].r.close_on_merge, 'p2');
  const seat = conn('cb-test/session');
  await assert.rejects(seat`select cb.project_close_on_merge('iris', 'off', 'orch@pc')`, /only Ahmed can do this/);
  await assert.rejects(sql`select cb.project_close_on_merge('iris', 'off', 'cai')`, /only Ahmed/);
  for (const bad of [null, 'on', 'p1', ''])
    await assert.rejects(sql`select cb.project_close_on_merge('iris', ${bad}, 'ahmed')`, /one of off, p2 or all/, String(bad));
  await assert.rejects(sql`select cb.project_close_on_merge('nope', 'off', 'ahmed')`, /unknown project "nope"/);
  assert.equal((await sql`select cb.project_close_on_merge('iris', ' ALL ', 'ahmed') as r`)[0].r, 'all');
  assert.equal((await sql`select cb.project_close_on_merge('iris', 'off', 'ahmed') as r`)[0].r, 'off');
  assert.equal((await sql`select cb.squad_page('iris') as r`)[0].r.close_on_merge, 'off');
  assert.match((await sql`select summary from cb.events where project = 'iris' and kind = 'note' order by id desc limit 1`)[0].summary,
    /^closing cards on their own PR's merge: off for iris$/);
});

test('by priority: at the default P2 and P3 close, P0 and P1 stay open for a dev proof; at all a P1 closes; at off nothing does', async () => {
  const { sql, watch, add } = await board();
  const p0 = await add('P0', 'iris', 'P0'), p1 = await add('P1', 'iris', 'P1'), p2 = await add('P2', 'iris', 'P2'), p3 = await add('P3', 'iris', 'P3');
  let pulls = [merged(30, { body: `Fixes #${p0}\nFixes #${p1}\nFixes #${p2}` }), merged(31, { head: { ref: `fix/${p3}-x`, repo: { full_name: R } } })];
  const f = fakeGh(() => pulls);
  await poll(f, watch);
  assert.deepEqual([await status(sql, p0), await status(sql, p1), await status(sql, p2), await status(sql, p3)], ['next', 'next', 'done', 'done']);
  for (const [id, p] of [[p0, 'P0'], [p1, 'P1']] as const)
    assert.match((await notes(sql, id)).at(-1)!, new RegExp(`^\\[GitHub\\] widgets PR #30 merged; #${id} is ${p}: its priority needs a dev proof first, then cb done ${id} --pr \\S+/pull/30$`));
  // at all, a P1 closes; at off, a P3 does not
  await sql`select cb.project_close_on_merge('iris', 'all', 'ahmed')`;
  const q1 = await add('P1 again', 'iris', 'P1'), q3 = await add('P3 again', 'iris', 'P3');
  pulls = [merged(32, { body: `Fixes #${q1}`, merged_at: at(185), closed_at: at(185), updated_at: at(185) })];
  await poll(f, watch, new Date(+NOW + 10 * 60_000));
  assert.equal(await status(sql, q1), 'done');
  await sql`select cb.project_close_on_merge('iris', 'off', 'ahmed')`;
  pulls = [merged(33, { body: `Fixes #${q3}`, merged_at: at(195), closed_at: at(195), updated_at: at(195) })];
  await poll(f, watch, new Date(+NOW + 20 * 60_000));
  assert.equal(await status(sql, q3), 'next');
  assert.match((await notes(sql, q3)).at(-1)!, /^\[GitHub\] widgets PR #33 merged; closing cards on their own PR's merge is off for iris$/);
});

test('only the GitHub watch closes a card on a merge, and it must say so: no default actor', async () => {
  const { sql, add } = await board();
  const c = await add('X');
  for (const who of ['W1@pc', null, ''])
    await assert.rejects(sql`select cb.github_pr_merged(${R}, 5, ${`fix/${c}-x`}, '', 'abc1234', ${at(20)}, '[]', ${who})`,
      /only the GitHub watch/, String(who));
  assert.equal(await status(sql, c), 'next');
  // the link is built from the repo and the number, never GitHub's own url field
  // (merged now: with no polled_at the age is measured from the database's now)
  assert.deepEqual((await sql`select cb.github_pr_merged(${R}, 5, ${`fix/${c}-x`}, '', 'abc1234', now(), '[]', 'github') as r`)[0].r, [{ card: c, outcome: 'done' }]);
  assert.deepEqual((await sql`select links from cb.tasks where id = ${c}`)[0].links, { pr: `${WEB}/pull/5`, commit: 'abc1234' });
});

test('a merge from before merge_close_since (a catch-up replaying old merges) closes nothing and says nothing; off then on moves it', async () => {
  const { sql, watch, add } = await board();
  const old = await add('Old merge'), fresh = await add('Fresh merge');
  await sql`update cb.projects set merge_close_since = ${at(60)} where slug = 'iris'`;
  const f = fakeGh(() => [merged(40, { body: `Fixes #${old}`, merged_at: at(20) }), merged(41, { body: `Fixes #${fresh}`, merged_at: at(90), closed_at: at(90) })]);
  await poll(f, watch);
  assert.deepEqual([await status(sql, old), await status(sql, fresh)], ['next', 'done']);
  assert.deepEqual(await notes(sql, old), []);
  // p2 to all keeps the date; off and back on moves it to now, so merges made while off stay as they are
  const since = async () => +(await sql`select merge_close_since as s from cb.projects where slug = 'iris'`)[0].s;
  await sql`select cb.project_close_on_merge('iris', 'all', 'ahmed')`;
  assert.equal(await since(), Date.parse(at(60)));
  await sql`select cb.project_close_on_merge('iris', 'off', 'ahmed')`;
  assert.equal(await since(), Date.parse(at(60)));
  const t0 = Date.now();
  await sql`select cb.project_close_on_merge('iris', 'p2', 'ahmed')`;
  assert.ok(await since() >= t0 - 5_000, 'moved to now');
});

test('a catch-up after a stop closes nothing for merges over 24 h old, merge_close_since or not; a merge 30 min old closes', async () => {
  const { sql, watch, add } = await board();
  // deployed long ago (since OLD), the watch stopped 7 days ago: its first slice replays merges a week old
  const week = new Date(+NOW - 7 * 86_400_000).toISOString();
  await sql`update cb.settings set value = value || ${sql.json({ since: week })} where key = ${'github:' + R}`;
  const old = await add('Week-old merge');
  const ago = (min: number) => new Date(Date.parse(week) + min * 60_000).toISOString().replace('.000', '');
  const f = fakeGh(() => [merged(42, { body: `Fixes #${old}`, merged_at: ago(60), closed_at: ago(60), updated_at: ago(60) })]);
  assert.equal((await poll(f, watch)).ok, true);
  assert.equal(await status(sql, old), 'next');
  assert.deepEqual(await notes(sql, old), [], 'passed over without a word');
  // a live watch: a merge 30 minutes before the poll closes its card
  await sql`update cb.settings set value = value || ${sql.json({ since: new Date(+NOW - 3_600_000).toISOString() })} where key = ${'github:' + R}`;
  const fresh = await add('Fresh merge');
  const m30 = new Date(+NOW - 30 * 60_000).toISOString().replace('.000', '');
  const g = fakeGh(() => [merged(43, { body: `Fixes #${fresh}`, merged_at: m30, closed_at: m30, updated_at: m30 })]);
  await poll(g, watch);
  assert.equal(await status(sql, fresh), 'done');
});

test('a sibling repo whose open PRs cannot be read holds each own card with a note naming it; the slice still commits', async () => {
  const { sql, watch, add } = await board();
  const R2 = 'acme/reader';
  await sql`insert into cb.settings (key, value) values (${'github:' + R2}, ${sql.json({ since: T0, to: 'orch@shaltoot', project: 'iris-squad', prs: {} })})`;
  const c = await add('Card', 'iris-squad');
  const f = fakeGh(() => [merged(44, { body: `Fixes #${c}` })], { [R2]: () => new Error(`gh repos/${R2}/pulls: HTTP 404: Not Found`) });
  assert.equal((await poll(f, watch)).ok, true);
  assert.equal(await status(sql, c), 'next');
  assert.match((await notes(sql, c)).at(-1)!, new RegExp(`^\\[GitHub\\] widgets PR #44 merged; #${c} stays open: the open PRs of reader could not be read, so another PR of its own may be open there\\. Check \\(and, for a P0/P1, its dev proof\\), then cb done ${c} --pr ${WEB}/pull/44$`));
  assert.notEqual((await sql`select value from cb.settings where key = ${'github:' + R}`)[0].value.since, T0, 'the checkpoint moved');
});

test('tags that pass the priority gate: at p2 a P1 tagged tests-only closes and says which tag; untagged stays; off ignores tags', async () => {
  const { sql, watch, add } = await board();
  assert.deepEqual((await sql`select cb.squad_page('iris') as r`)[0].r.close_on_merge_tags, []);
  await sql`select cb.project_close_on_merge('iris', 'p2', 'ahmed', ${sql.json(['Tests-Only', ' main-red ', ''])})`;
  assert.deepEqual((await sql`select cb.squad_page('iris') as r`)[0].r.close_on_merge_tags, ['main-red', 'tests-only']);
  assert.match((await sql`select summary from cb.events where project = 'iris' and kind = 'note' order by id desc limit 1`)[0].summary,
    /^closing cards on their own PR's merge: p2 for iris; tags that pass the priority gate: main-red, tests-only$/);
  await assert.rejects(sql`select cb.project_close_on_merge('iris', 'p2', 'ahmed', '"tests-only"'::jsonb)`, /list of card tags/);
  const tagged = await add('Flaky test', 'iris', 'P1'), plain = await add('Behaviour', 'iris', 'P1');
  await sql`select cb.task_tag(${String(tagged)}, '["tests-only"]'::jsonb, '[]'::jsonb, 'W1@pc')`;
  let pulls = [merged(45, { body: `Fixes #${tagged}\nFixes #${plain}` })];
  const f = fakeGh(() => pulls);
  await poll(f, watch);
  assert.deepEqual([await status(sql, tagged), await status(sql, plain)], ['done', 'next']);
  assert.match((await sql`select summary from cb.events where task_id = ${tagged} and kind = 'done'`)[0].summary,
    /: its Fixes line names this card; P1, let through by its tag tests-only$/);
  assert.match((await notes(sql, plain)).at(-1)!, /is P1: its priority needs a dev proof first/);
  // a null tags argument keeps them; at off a tag changes nothing
  await sql`select cb.project_close_on_merge('iris', 'off', 'ahmed')`;
  assert.deepEqual((await sql`select cb.squad_page('iris') as r`)[0].r.close_on_merge_tags, ['main-red', 'tests-only']);
  await sql`update cb.projects set merge_close_since = ${OLD} where slug = 'iris'`;
  const off = await add('Off', 'iris', 'P1');
  await sql`select cb.task_tag(${String(off)}, '["tests-only"]'::jsonb, '[]'::jsonb, 'W1@pc')`;
  pulls = [merged(46, { body: `Fixes #${off}`, merged_at: at(185), closed_at: at(185), updated_at: at(185) })];
  await poll(f, watch, new Date(+NOW + 10 * 60_000));
  assert.equal(await status(sql, off), 'next');
});

test('another open PR holds the card before the priority gate: a P1 card is told it is held, not to prove and close', async () => {
  const { sql, watch, add } = await board();
  const c = await add('P1 in two PRs', 'iris', 'P1');
  const f = fakeGh(() => [merged(47, { body: `Fixes #${c}` }), pr(48, { body: `Fixes #${c}` })]);
  await poll(f, watch);
  assert.equal(await status(sql, c), 'next');
  assert.match((await notes(sql, c)).at(-1)!, new RegExp(`^\\[GitHub\\] widgets PR #47 merged; #${c} stays open: PR #48 of its own is still open$`));
});

test('an open PR in another watched repo feeding the same card projects holds the card too; one feeding others does not', async () => {
  const { sql, watch, add } = await board();
  const R2 = 'acme/reader', R3 = 'acme/unrelated';
  await sql`insert into cb.settings (key, value) values (${'github:' + R2}, ${sql.json({ since: T0, to: 'orch@shaltoot', project: 'iris-squad', prs: {} })}),
    (${'github:' + R3}, ${sql.json({ since: T0, to: 'orch@shaltoot', project: 'elsewhere', prs: {} })})`;
  const c = await add('Two repos', 'iris-squad'), d = await add('Other', 'iris-squad');
  const f = fakeGh(() => [merged(49, { body: `Fixes #${c}\nFixes #${d}` })], {
    [R2]: () => [pr(7, { html_url: `https://github.com/${R2}/pull/7`, body: `Fixes #${c}`, head: { ref: 'x', repo: { full_name: R2 } } })],
    [R3]: () => [pr(8, { html_url: `https://github.com/${R3}/pull/8`, body: `Fixes #${d}`, head: { ref: 'y', repo: { full_name: R3 } } })],
  });
  await poll(f, watch);
  assert.equal(await status(sql, c), 'next');
  assert.match((await notes(sql, c)).at(-1)!, new RegExp(`^\\[GitHub\\] widgets PR #49 merged; #${c} stays open: reader PR #7 of its own is still open$`));
  assert.equal(await status(sql, d), 'done', 'a repo feeding other projects is not asked');
  assert.ok(!f.calls.some((x) => x.startsWith(`repos/${R3}/`)), f.calls.join(' '));
});

test('its own branch closes the card: done with the PR url and merge sha, by github; a later poll does nothing again', async () => {
  const { sql, watch, add } = await board();
  const c = await add('Date parse');
  const f = fakeGh(() => [merged(50, { head: { ref: `fix/${c}-date-parse`, repo: { full_name: R } } })]);
  assert.equal((await poll(f, watch)).ok, true);
  assert.equal(await status(sql, c), 'done');
  const [d] = await sql`select actor, summary, data from cb.events where task_id = ${c} and kind = 'done'`;
  assert.equal(d.actor, 'github');
  assert.equal(d.summary, `[GitHub] widgets PR #50 merged at 50abc123def: its branch names this card`);
  assert.deepEqual((await sql`select links from cb.tasks where id = ${c}`)[0].links, { pr: `${WEB}/pull/50`, commit: '50abc123def' });
  assert.ok(f.calls.some((x) => x.startsWith(`repos/${R}/pulls?state=open`)), 'the open PRs were read: ' + f.calls.join(' '));
  await poll(f, watch, new Date(+NOW + 60_000));
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = ${c} and kind = 'done'`)[0].n, 1);
});

test('a "Fixes #<card>" or "Closes #<card>" line closes each card it names, in the card projects too', async () => {
  const { sql, watch, add } = await board();
  const a = await add('A'), b = await add('B', 'iris-squad');
  const f = fakeGh(() => [merged(51, { body: `Pages the rows.\r\n\r\nFixes #${a}\r\nCloses #${b}.\r\n` })]);
  await poll(f, watch);
  assert.deepEqual([await status(sql, a), await status(sql, b)], ['done', 'done']);
  assert.match((await sql`select summary from cb.events where task_id = ${b} and kind = 'done'`)[0].summary, /PR #51 merged at \S+: its Fixes line names this card$/);
});

test('a PR that only mentions a card never closes it (#6566): title, a body "card N" line, a #N in a sentence, two numbers in a branch', async () => {
  const { sql, watch, add } = await board();
  const a = await add('A'), b = await add('B'), c = await add('C'), d = await add('D'), e = await add('E');
  const f = fakeGh(() => [
    merged(60, { title: `fix: x (card ${a})` }),
    merged(61, { body: `card ${b}\nsee #${c}; this fixes #${c}\nFixes #${c} and more` }),
    merged(62, { head: { ref: `fix/${d}-${e}-both`, repo: { full_name: R } } }),
  ]);
  await poll(f, watch);
  for (const id of [a, b, c, d, e]) assert.equal(await status(sql, id), 'next', `#${id}`);
  assert.match((await notes(sql, a)).join('\n'), /PR #60 merged/, 'the named card still gets its merge note');
});

test('a card another open PR of its own still names stays open, with a note naming that PR', async () => {
  const { sql, watch, add } = await board();
  const c = await add('Two repos');
  const f = fakeGh(() => [merged(70, { head: { ref: `fix/${c}-api`, repo: { full_name: R } } }),
    pr(71, { body: `Fixes #${c}`, updated_at: OLD }),          // open, not updated in the slice: found by the open-PR read
    pr(72, { body: `see #${c}` })]);                            // open, only mentions it: no hold
  await poll(f, watch);
  assert.equal(await status(sql, c), 'next');
  assert.match((await notes(sql, c)).at(-1)!, new RegExp(`^\\[GitHub\\] widgets PR #70 merged; #${c} stays open: PR #71 of its own is still open$`));
});

test('a card in a project the repo is not watched for is not touched; nor by a fork PR of an outsider', async () => {
  const { sql, watch, add } = await board();
  const other = await add('Elsewhere', 'elsewhere'), mine = await add('Mine');
  const f = fakeGh(() => [merged(80, { head: { ref: `fix/${other}-x`, repo: { full_name: R } } }),
    merged(81, { body: `Fixes #${mine}`, author_association: 'NONE', head: { ref: `fix/${mine}-x`, repo: { full_name: 'rando/widgets' } } })]);
  await poll(f, watch);
  assert.equal(await status(sql, other), 'next');
  assert.deepEqual(await notes(sql, other), []);
  assert.equal(await status(sql, mine), 'next');
});

test('switched off, the card stays open with a note; a staged card in a pipeline project is left to its pipeline', async () => {
  const { sql, watch, add } = await board();
  const off = await add('Off', 'iris'), staged = await add('Staged', 'iris-squad');
  await sql`select cb.project_close_on_merge('iris', 'off', 'ahmed')`;
  await sql`select cb.project_pipeline('iris-squad', true, 'ahmed')`;
  await sql`update cb.tasks set stage = 'review' where id = ${staged}`;
  const f = fakeGh(() => [merged(90, { body: `Fixes #${off}` }), merged(91, { body: `Fixes #${staged}` })]);
  assert.equal((await poll(f, watch)).ok, true);
  assert.equal(await status(sql, off), 'next');
  assert.match((await notes(sql, off)).at(-1)!, /^\[GitHub\] widgets PR #90 merged; closing cards on their own PR's merge is off for iris$/);
  assert.equal(await status(sql, staged), 'next');
  assert.match((await notes(sql, staged)).at(-1)!, /^\[GitHub\] widgets PR #91 merged; #\d+ is at review: its pipeline finishes it$/);
});

test('a close the board refuses is a note on the card; the slice still commits and the other card closes', async () => {
  const { sql, watch, add } = await board();
  const no = await add('Refuse me'), yes = await add('Fine');
  await sql`create or replace function cb.test_refuse_6644() returns trigger language plpgsql as $$
    begin if new.title = 'Refuse me' and new.status = 'done' then raise exception 'refused by a test rule'; end if; return new; end $$`;
  await sql`create or replace trigger test_refuse_6644 before update on cb.tasks for each row execute function cb.test_refuse_6644()`;
  try {
    const f = fakeGh(() => [merged(97, { body: `Fixes #${no}\nFixes #${yes}` })]);
    assert.equal((await poll(f, watch)).ok, true);
    assert.deepEqual([await status(sql, no), await status(sql, yes)], ['next', 'done']);
    assert.match((await notes(sql, no)).at(-1)!, new RegExp(`^\\[GitHub\\] widgets PR #97 merged; closing #${no} was refused: refused by a test rule$`));
    assert.notEqual((await sql`select value from cb.settings where key = ${'github:' + R}`)[0].value.since, T0, 'the checkpoint moved');
  } finally {
    await sql`drop trigger if exists test_refuse_6644 on cb.tasks`;
    await sql`drop function if exists cb.test_refuse_6644()`;
  }
});

test('a card already closed is left as it is: no second done, no note', async () => {
  const { sql, watch, add } = await board();
  const done = await add('Done');
  await sql`select cb.iam('pc', 'w1', 'W1@pc', 'iris', 'builder')`;
  await sql`select cb.task_done(${String(done)}, 'by hand', '{}', 'W1@pc')`;
  const f = fakeGh(() => [merged(95, { body: `Fixes #${done}` })]);
  await poll(f, watch);
  assert.equal((await sql`select count(*)::int as n from cb.events where task_id = ${done} and kind = 'done'`)[0].n, 1);
  assert.deepEqual(await notes(sql, done), []);
});

test('no merge in the slice: the open PRs are not read', async () => {
  const { watch } = await board();
  const f = fakeGh(() => [pr(99)]);
  await poll(f, watch);
  assert.ok(!f.calls.some((x) => x.includes('state=open')), f.calls.join(' '));
});
