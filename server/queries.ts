// Read queries for the UI. Writes always go through cb.* functions.
import { sql } from './db.ts';

const proj = (p?: string) => (p ? sql`and project = ${p}` : sql``);
/** One project, or every one that gets work: the "All projects" views (Board, Backlog, Today, Sessions) leave a disabled
 *  or archived project out; chosen, it shows (with its banner) (#4559). A row with no project stays. */
const projLive = (p?: string) => (p ? proj(p) : sql`and cb._live(project)`);

/** Every project, archived ones included (#4559): state, who set it and when, so the Projects page can fold them and a
 *  link to a disabled project still finds its name. Pickers keep only the enabled ones. */
export const projects = () => sql`
  select p.slug, p.name, p.color, p.repo_path, p.pipeline, p.state, p.state_by, p.state_at,
    -- #6853: the Projects list's Supervisor column and a project's settings strip (as saved, not a draft)
    coalesce(p.squad ->> 'supervise' = 'true', false) as supervised, p.auto_backup,
    (select count(*)::int from cb.tasks t where t.project = p.slug and t.status not in ('done','cancelled','backlog')) as open_count,
    -- the Projects page's row counts (#4559 slice 2): cards held in progress, every card (an archived row), and seats seen
    -- in the last 90 seconds
    (select count(*)::int from cb.tasks t where t.project = p.slug) as cards_count,
    (select count(*)::int from cb.tasks t where t.project = p.slug and t.status = 'in_progress' and nullif(trim(t.assignee), '') is not null) as in_progress_count,
    (select count(distinct s.actor)::int from cb.sessions s where s.project = p.slug and s.last_seen > now() - interval '90 seconds') as seats_live,
    -- #4559 (Q3019): a disabled project's questions are out of the lamp until it is enabled
    case when p.state = 'enabled' then (select count(*)::int from cb.questions q where q.project = p.slug and q.status = 'open') else 0 end as question_count
  from cb.projects p order by p.name`;

/** The board's card list. No descriptions (`body`): no list view shows them, the panel reads them from task(id), and
 *  they were half of the ~2 MB every open page re-read on each board change.
 *  live: the Board and Backlog with no project chosen leave a disabled or archived project out (#4559). Every other
 *  reader (card search, a seat's page) gets every card: its cards keep their holders and stay readable. */
export async function tasks(project?: string, status?: string, live = false) {
  return (await taskRows(project, status, live)).map(({ body, ...t }: any) => t);
}
function taskRows(project?: string, status?: string, live = false) {
  const filter = status
    ? sql`status = ${status}`
    : sql`status <> 'cancelled' and (status <> 'done' or done_at > now() - interval '7 days')`;
  // goal_rank / goal_id (#663): the active goal that lifts a card; the order is cb.task_claim's (web/src/lib/rank.ts byQueue)
  return sql`select *, cb._waits_on(id) as waits_on, cb._goal_rank(id) as goal_rank,
      exists (select 1 from cb.task_pings p where p.task_id = t.id) as ping,
      -- #6848: a parent's subtasks, counted as epics count steps (finished = done + cancelled)
      (select count(*)::int from cb.tasks k where k.parent_id = t.id) as kids_total,
      (select count(*)::int from cb.tasks k where k.parent_id = t.id and k.status in ('done', 'cancelled')) as kids_finished,
      (select gt.goal_id from cb.goal_tasks gt join cb.goals g on g.id = gt.goal_id
        where gt.task_id = t.id and gt.state = 'in' and g.status = 'active' order by g.rank, g.id limit 1) as goal_id
    from cb.tasks t where ${filter} ${live ? projLive(project) : proj(project)}
    order by status, priority <> 'P0', case when priority <> 'P0' then cb._goal_rank(id) end nulls last, priority, rank, id`;
}

export async function task(id: number) {
  const [t] = await sql`select *, cb._waits_on(id) as waits_on from cb.tasks where id = ${id}`;
  if (!t) return null;
  const [events, questions, blockers, blocks, [epic], [{ ping }], [parent], children] = await Promise.all([
    sql`select * from cb.events where task_id = ${id} order by at desc, id desc`,
    sql`select * from cb.questions where task_id = ${id} order by id desc`,
    sql`select t.id, t.title, t.status, t.assignee from cb.task_blockers b join cb.tasks t on t.id = b.blocker where b.task = ${id} order by t.id`,
    sql`select t.id, t.title, t.status, t.assignee from cb.task_blockers b join cb.tasks t on t.id = b.task where b.blocker = ${id} order by t.id`,
    sql`select id, title from cb.epics where id = ${t.epic_id ?? 0}`,
    sql`select exists (select 1 from cb.task_pings where task_id = ${id}) as ping`,
    sql`select id, title, status, assignee from cb.tasks where id = ${t.parent_id ?? 0}`,
    sql`select id, title, status, assignee from cb.task_children(${id})`,
  ]);
  return { task: t, events, questions, blockers, blocks, epic: epic ?? null, ping, parent: parent ?? null, children };
}

export async function epics(project?: string) {
  const [{ l }] = await sql`select cb.epics_list(${project ?? null}) as l`;
  return l;
}

/** One epic with its progress, and its steps in Ahmed's order. */
export async function epic(id: number) {
  const [{ l }] = await sql`select cb.epics_list(null) as l`;
  const e = l.find((x: any) => x.id === id);
  if (!e) return null;
  const steps = await sql`select *, cb._waits_on(id) as waits_on from cb.tasks where epic_id = ${id} order by epic_rank, id`;
  return { epic: e, steps };
}

/** Goals (#663), every status: active in Ahmed's order, then paused, then done. */
export async function goals(project?: string) {
  const [{ l }] = await sql`select cb.goals_list(${project ?? null}, true) as l`;
  return l;
}

/** One goal and its cards: in before out, open before closed, then work order. */
export async function goal(id: number) {
  const [{ l }] = await sql`select cb.goals_list(null, true) as l`;
  const g = l.find((x: any) => x.id === id);
  if (!g) return null;
  const cards = await sql`select t.*, gt.state, gt.via, gt.new, gt.added_at from cb.goal_tasks gt join cb.tasks t on t.id = gt.task_id
    where gt.goal_id = ${id} order by gt.state = 'out', t.status in ('done', 'cancelled'), t.priority, t.rank, t.id`;
  return { goal: g, cards };
}

/** Follow-ups (#472): what the parent was answered, and the dormant branches still to come. A guest sees only their
 *  own branches, and the parent's answer only when the parent was theirs too (Ahmed's answer and note are his). */
const followups = (user?: string) => sql`
  (select p.answer from cb.questions p where p.id = q.parent_id ${user ? sql`and p.assigned_to = ${user}` : sql``}) as parent_answer,
  (select jsonb_agg(jsonb_build_object('id', c.id, 'if_answer', c.if_answer, 'body', c.body) order by c.id) from cb.questions c
    where c.parent_id = q.id and c.status = 'dormant' ${user ? sql`and c.assigned_to = ${user}` : sql``}) as branches,
  ${images()}`;
/** The question's pictures, in order: ids and captions only; the bytes come from /api/questions/:id/images/:image. */
const images = () => sql`(select jsonb_agg(jsonb_build_object('id', i.id, 'caption', i.caption) order by i.ord)
    from cb.question_images i where i.question_id = q.id) as images`;

/** status 'answered_today' (#1346): every answer not yet delivered, and the ones delivered in the last 24 h. */
export function questions(project?: string, status?: string) {
  const which = status === 'answered_today'
    ? sql`and (status = 'answered' or (status = 'delivered' and answered_at > now() - interval '24 hours'))`
    : status ? sql`and status = ${status}` : sql``;
  // #4559 (Q3019): with no project chosen (Today, the lamp count), a disabled or archived project's open questions wait
  // out of sight; on that project's own page they stay answerable
  const live = !project && status === 'open' ? sql`and cb._live(q.project)` : sql``;
  return sql`select q.*, ${followups()} from cb.questions q where true ${proj(project)} ${which} ${live}
    order by (status = 'open') desc, blocking desc, created_at`;
}

export function events(f: { project?: string; actor?: string; kind?: string; notKind?: string; since?: string; before?: string; q?: string; limit?: number; live?: boolean }) {
  const kinds = f.kind ? f.kind.split(',') : null;
  return sql`select * from cb.events where true ${f.live ? projLive(f.project) : proj(f.project)}
    ${f.actor ? sql`and actor = ${f.actor}` : sql``}
    ${kinds ? sql`and kind in ${sql(kinds)}` : sql``}
    ${f.notKind ? sql`and kind <> ${f.notKind}` : sql``}
    ${f.since ? sql`and at > ${f.since}` : sql``}
    ${f.before ? sql`and at < ${f.before}` : sql``}
    ${f.q ? sql`and summary ilike ${'%' + f.q + '%'}` : sql``}
    order by at desc, id desc limit ${Math.min(f.limit ?? 100, 500)}`;
}

/** board: the commit this board serves as its release (server/release.ts); null serves none, so no seat line (#4352). */
export async function today(project: string | undefined, since: string, board: string | null = null) {
  const [[counts], evs, code] = await Promise.all([
    sql`select
        (select count(*)::int from cb.tasks where status = 'done' and done_at > ${since} ${projLive(project)}) as done,
        (select count(*)::int from cb.tasks where status = 'in_progress' ${projLive(project)}) as active,
        (select count(*)::int from cb.tasks where status = 'blocked' ${projLive(project)}) as blocked`,
    events({ project, since, limit: 500, notKind: 'huddle', live: true }), // huddle chatter lives on its task and the Huddles page
    board ? sql`select cb.seats_code(${board}, ${project ?? null}) as c`.then(([r]: any) => r.c) : null,
  ]);
  return { since, counts, events: evs, code };
}

export async function lastSeen() {
  const [r] = await sql`select cb.last_seen() as at`;
  return { at: r.at };
}

export async function sessions(project?: string) {
  // every seat, whatever its project's state: the ask box and the lead names read this list too, and Ahmed's asks still
  // reach a disabled project's seats (#4559). The Sessions page's All projects list leaves them out itself.
  const [{ o }] = await sql`select cb.sessions_overview(${project ?? null}) as o`;
  return o;
}

/** #6867: each machine's latest health reading (cb hosts), for the Sessions page. */
export async function hosts() {
  return sql`select * from cb.hosts_list()`;
}

/** The Runners page (#4527): runners, the queue in claim order with why each job waits, running and recent jobs. */
export async function runners(project?: string) {
  const [{ q }] = await sql`select cb.runner_queue(${project ?? null}) as q`;
  return q;
}

export async function huddles(project?: string) {
  const [{ l }] = await sql`select cb.huddles_list(${project ?? null}) as l`;
  return l;
}

/** A huddle and one page of its lines (#6851): the newest `limit` below line `before` (or the newest at all), oldest to
 *  newest; `more` says whether older lines remain. */
export async function huddle(id: number, before: number | null = null, limit = 20) {
  const [h] = await sql`select h.*, (select coalesce(json_agg(m.actor order by m.added_at), '[]') from cb.huddle_members m where m.huddle_id = h.id) as members
                         from cb.huddles h where h.id = ${id}`;
  if (!h) return null;
  const rows = await sql`select id, at, actor, summary, data ->> 'action' as action, coalesce(data -> 'mentions', '[]') as mentions from cb.events
                          where kind = 'huddle' and (data ->> 'huddle')::bigint = ${id} and (${before}::bigint is null or id < ${before})
                          order by id desc limit ${limit + 1}`;
  const more = rows.length > limit;
  return { ...h, lines: rows.slice(0, limit).reverse(), more };
}

const waiting = (q: any) => q.status === 'open' || q.status === 'sent_back';
/** An answered question on the guest page is a one-line row (question, answer, Change): what answering needed (options,
 *  context, versions, follow-ups, pictures) stays off it. A guest answers hundreds a week, re-sent on every change. */
const answeredRow = ({ options, context, versions, branches, parent_answer, images, ...q }: any) => q;

/** A guest's own page: questions handed to them (open, and answered this week) and their open tasks, on their projects. */
export async function me(user: string, scope: ReturnType<typeof sql>) {
  const [rows, tasks] = await Promise.all([
    sql`select q.*, ${followups(user)} from cb.questions q where assigned_to = ${user} and ${scope}
          and (status in ('open', 'sent_back') or answered_at > now() - interval '7 days') order by status = 'open' desc, id desc`,
    // only the guest's own notes come back: session notes on the same task can hold anything
    sql`select t.*, coalesce((select jsonb_agg(jsonb_build_object('summary', e.summary, 'at', e.at) order by e.at)
          from cb.events e where e.task_id = t.id and e.kind = 'note' and e.actor = ${user}), '[]') as my_notes
        from cb.tasks t where t.assignee = ${user} and ${scope} and t.status not in ('done', 'cancelled') order by t.priority, t.rank, t.id`,
  ]);
  // earlier answers and who they were delivered to are the board's (#1346), not the guest's
  const questions = rows.map(({ answer_history, delivered_to, ...q }: any) => waiting(q) ? q : answeredRow(q));
  return { questions, tasks };
}

/** One of a guest's questions whole (options, context, pictures), for Change on a slim answered row; null if not theirs. */
export async function meQuestion(user: string, scope: ReturnType<typeof sql>, id: number) {
  const [row] = await sql`select q.*, ${followups(user)} from cb.questions q where q.id = ${id} and assigned_to = ${user} and ${scope}`;
  if (!row) return null;
  const { answer_history, delivered_to, ...q } = row; // the board's (#1346), as on /api/me
  return q;
}

/** The Users page (admins and this PC only). What waits on each person, and when they last answered or wrote. Whether a
 *  member has a link, never the link: only its hash is kept (#4868). */
export const people = () => sql`
  select u.name, u.display, u.role, exists (select 1 from cb.sign_ins s where s.user_name = u.name and s.kind = 'link') as has_link,
    u.created_at, u.password is not null as has_password,
    array(select up.project from cb.user_projects up where up.user_name = u.name order by up.project) as projects,
    coalesce((select jsonb_agg(jsonb_build_object('id', q.id, 'project', q.project, 'body', q.body, 'blocking', q.blocking, 'created_at', q.created_at)
               order by q.blocking desc, q.created_at)
       from cb.questions q where q.assigned_to = u.name and q.status = 'open'), '[]') as questions,
    coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'project', t.project, 'title', t.title, 'status', t.status, 'priority', t.priority)
               order by t.priority, t.rank, t.id)
       from cb.tasks t where t.assignee = u.name and t.status not in ('done', 'cancelled')), '[]') as tasks,
    (select max(e.at) from cb.events e where e.actor = u.name) as last_active
  from cb.users u order by u.created_at, u.name`;
