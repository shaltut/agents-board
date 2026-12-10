// The board operations cb, its relay and its hooks name (#3222): each is the cb.* function of the same name, called with
// named arguments through cli/board.ts. Default deny: a name that is not here is not called. This is the workers' list,
// not the web's (server/rpc.ts RPC_FUNCTIONS); the worker API (server/worker.ts) serves from it. setof: the function
// returns rows, not one value. No _name is ever listed. test/ops-list.test.ts keeps it equal to what is called and to
// db/schema.sql.
/** The kinds of worker key (cb.worker_keys). */
export type Kind = 'machine' | 'runner' | 'supervisor';
/** kinds: whose keys may call it over the worker API; none: only a caller with its own database connection.
 *  bytes: pictures travel in it, so its request may be 16 MB, not 1. machineLabel: its machine argument says what a row
 *  is about, not who is calling. ownMachine: a read scoped to the key's own machine (naming another machine is 403).
 *  toOwnSeat: it records a delivery, so its delivered_to must be a seat of the key's own
 *  machine. relayActor: its actor may also be exactly "relay", which is how a relay's own marks are signed. actorTarget:
 *  its actor argument names the session acted on, not who is writing, so the key is not held to it. */
export type Op = { setof?: true; kinds: readonly Kind[]; bytes?: true; machineLabel?: true; ownMachine?: true; toOwnSeat?: true; relayActor?: true; actorTarget?: true };

const seat: readonly Kind[] = ['machine'];
const list = (more: Omit<Op, 'kinds'> & { kinds?: readonly Kind[] }, names: string) =>
  names.trim().split(/\s+/).map((n) => [n, { kinds: seat, ...more }] as const);
const one = {}, rows = { setof: true } as const, never = { kinds: [] };
const runner: { kinds: readonly Kind[] } = { kinds: ['runner'] };
const supervisor: { kinds: readonly Kind[] } = { kinds: ['supervisor'] };

export const OPS: Record<string, Op> = Object.fromEntries([
  ...list(one, `
    ask_record ask_reply asks_list auto_parent brief broadcast digest epics_list fault_file github_link github_watches
    goals_list huddle_add huddle_close huddle_open huddle_say huddles_list iam lock_queue lock_release lock_take log
    machine_models_set merge_check merge_green_candidates merge_green_lock merge_green_note mem_find mem_list mem_pack mem_retire mem_rule mem_show mem_supersede next_empty_words next_step
    page_ask_approval page_get page_set project_state_preview question_assign question_show read_project resolve resume role_text seat_backup_clear
    seat_effort session_project_of sessions_overview pr_builders squad_backup_on squad_get squad_options squad_set stage_fail stage_pass stage_set
    start_words task_add task_block task_done task_find task_finish_line task_move task_notes_total task_project
    task_status task_tag task_unblock task_update tick withdraw
    broadcast_seen iam_check inbox_ping job_add job_cancel job_cancel_many job_get job_hold job_log_url job_move job_pin job_retry jobs_ended
    actor_repo refusal_targets relay_exit relay_fault relay_hold resume_for_pane schema_check seat_code seat_cwd seat_model seat_move stage_words_for usage_report
    usage_summary verdict_add verdict_list verdict_withdraw work_still_open
    wip project_wip_set project_finish_notices host_report role_library supervisor_down
    schedule_add schedule_list schedule_rm
  `),
  // a seat's, which the supervisor calls too
  ...list({ kinds: ['machine', 'supervisor'] }, 'jobs_list tell'),
  ...list({ bytes: true }, 'ask_post reask_post'),
  ...list({ machineLabel: true }, 'mem_add'),
  // the relay's two delivery writes (server/worker.ts bind; the SQL checks who an answer or an ask is for)
  ...list({ toOwnSeat: true, relayActor: true }, 'answer_delivered'),
  ...list({ toOwnSeat: true }, 'ask_delivered'),
  ...list({ ...rows, ownMachine: true }, 'machine_sessions'),
  ...list(rows, `
    answers_pending ask_parent ask_relay bug_filed held_parts_of huddle_lines huddle_member_names huddle_row mine
    my_questions question_state questions_brief released_by session_binding session_events session_questions
    session_tasks start_projects task_claim task_filed task_goals task_notes task_children task_queue task_row task_words
    tell_delivery users_overview hosts_list
  `),
  // users, sign-ins and the GitHub watch are the owner's: never over the worker API
  ...list(never, 'github_mute github_watch_add github_watch_remove keys_list user_add user_password user_set_role'),
  ...list({ ...never, ...rows }, 'user_show'),
  // the runner's own. Each that writes names its runner as `runner`, which the API holds to the key's: one without that
  // argument must not be listed here (test/worker-api.test.ts checks). The two reads give counts and cancelled ids.
  ...list(runner, 'job_claim job_finish job_note job_requeue job_resolved job_set_merge job_supersede runner_beat runner_docker runner_drain runner_hello runner_hello_receipt runner_memory runner_reconcile_held runner_settings'),
  ...list({ ...runner, ...rows }, 'jobs_cancelled'),
  // the supervisor's own (#4958); in two of its writes the actor is the session acted on
  ...list(supervisor, 'board_now lease_release lease_renew lease_take supervise_log supervise_state supervise_view_set'),
  ...list({ ...supervisor, actorTarget: true }, 'seat_switch seat_return supervise_mark'),
  ...list({ ...supervisor, ...rows }, 'sessions_live squad_history supervised_projects'),
]);
