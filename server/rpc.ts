// POST /api/rpc/<fn> → select cb.<fn>(name => $1, ...). Whitelisted; same SQL the CLI and psql use.
import { sql } from './db.ts';

export const RPC_FUNCTIONS = [
  'task_add', 'task_move', 'task_update', 'task_done', 'log', 'task_claim', 'mine',
  'ask', 'answer', 'send_back', 'reask', 'withdraw', 'answers_pending', 'answer_delivered', 'brief', 'seen', 'iam', 'inbox', 'broadcast', 'task_tag', 'sessions_overview', 'tell', 'type_to', 'task_ping_set', 'task_ping_bulk', 'huddle_open', 'huddle_add', 'huddle_say', 'huddle_close', 'huddles_list', 'user_add', 'user_rotate', 'user_remove', 'user_project_add', 'user_project_remove', 'user_password', 'user_set_role', 'question_assign',
  'tick', 'lock_take', 'lock_release', 'lock_queue',
  'epic_create', 'epic_update', 'epic_close', 'epic_delete', 'epics_list', 'task_block', 'task_unblock',
  'mem_add', 'mem_rule', 'mem_confirm', 'mem_retire', 'mem_supersede', 'mem_find', 'mem_list', 'mem_show', 'mem_pack', 'task_find',
  'goal_create', 'goal_update', 'goal_status', 'goal_tick', 'goal_opened', 'goal_preview', 'goal_propose', 'goals_list',
  'ask_open', 'ask_record', 'ask_say', 'ask_reply', 'ask_close', 'ask_reroute', 'asks_list',
  'page_set', 'page_get', 'page_list', 'page_approve', 'stage_set', 'stage_pass', 'stage_fail', 'digest', 'resume', 'next_step', 'task_queue', 'project_pipeline', 'project_auto_backup', 'role_text', 'squad_set', 'squad_get',
  // the project settings page (#4332); the github_* writes are cb github's too
  'squad_options', 'squad_page', 'role_text_set', 'role_text_page', 'github_watch_add', 'github_watch_remove', 'github_mute', 'github_watches',
  // the Runners page (#4527): Ahmed only from the web (server/main.ts QUEUE_OWNER); the read is GET /api/runners
  'job_cancel', 'job_retry', 'job_move', 'job_hold', 'runner_set', 'runner_limits_set',
  // #6676: a schedule (#6648) removed from the Runners page; the list comes with the queue (cb.runner_queue)
  'schedule_rm',
  // one project's addition and who its seats ask first; loading the release's role texts (#4525)
  'project_role_set', 'project_role_page', 'role_text_import',
  // project states (#4559): the change is Ahmed's (OWNER_ONLY in server/main.ts); the preview is the confirm dialog's read
  'project_state', 'project_state_preview',
  // #6867: the host health thresholds (Ahmed's: OWNER_ONLY in server/main.ts)
  'host_health_set',
  // #6854: the role library: the Roles page reads it and Ahmed edits it (OWNER_ONLY)
  'role_library', 'role_set', 'role_drop', 'role_history',
  // a project's WIP limit (#6650): Ahmed from the web (OWNER_ONLY), the project's lead with cb wip
  'project_wip_set', 'project_finish_notices',
  // closing a card on its own PR's merge (#6644): Ahmed's switch (OWNER_ONLY); the closing itself is the GitHub watch's, never the web's
  'project_close_on_merge',
  // merge on green (#6646): Ahmed's switch (OWNER_ONLY in server/main.ts; the SQL checks it is him)
  'merge_green_set',
  // the supervisor's rules and its live view (#6857): the rule change is Ahmed's (OWNER_ONLY); the two reads are the page's
  'supervisor_rule_set', 'supervisor_rules_of', 'supervisor_view_of',
];
const SETOF = new Set(['task_claim', 'mine', 'answers_pending', 'task_queue']);

export class RpcError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** Arrays and objects go as jsonb (every cb.* array/object param is jsonb); the rest as text Postgres coerces. */
function param(i: number, v: unknown): { expr: string; value: unknown } {
  const n = `$${i}`;
  if (v === null || v === undefined) return { expr: n, value: null };
  if (Buffer.isBuffer(v)) return { expr: n, value: v }; // bytea (the worker API's {"$bytes": ...})
  if (typeof v === 'object') return { expr: `${n}::jsonb`, value: v };
  return { expr: n, value: typeof v === "boolean" ? v : String(v) }; // postgres.js serializes booleans by identity
}

export async function callFn(fn: string, args: Record<string, unknown> = {}, db: any = sql) {
  if (!RPC_FUNCTIONS.includes(fn)) throw new RpcError(404, `unknown function ${fn}; available: ${RPC_FUNCTIONS.join(', ')}`);
  return selectFn(db, fn, args, SETOF.has(fn));
}

/** Runs cb.<fn> with named arguments: its rows when it returns rows, else its one value. The caller has already
 *  checked fn against its own list (RPC_FUNCTIONS here, OPS in cli/board.ts). */
export async function selectFn(db: any, fn: string, args: Record<string, unknown>, rows: boolean): Promise<any> {
  const keys = Object.keys(args);
  for (const k of keys) if (!/^[a-z_]+$/.test(k)) throw new RpcError(400, `bad argument name "${k}"`);
  const ps = keys.map((k, i) => param(i + 1, args[k]));
  const call = keys.map((k, i) => `${k} => ${ps[i].expr}`).join(', ');
  const values = ps.map((p) => p.value) as any[];
  if (rows) return await db.unsafe(`select * from cb.${fn}(${call})`, values);
  const [row] = await db.unsafe(`select cb.${fn}(${call}) as result`, values);
  return row?.result ?? null;
}
