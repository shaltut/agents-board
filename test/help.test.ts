import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { API, freshDb, machineFor, REFUSED, runCb } from './cb-run.ts';
import { COMMANDS, TOPIC_NAMES, OVERVIEW_TEXT, SNIPPET, help } from '../cli/help.ts';
import { seatKey } from '../cli/bridge.ts';

test('#5190(e): relay help explains cooperative restart, bounded fallback and fresh-PID safety', () => {
  const page = help('relay');
  assert.match(page, /cooperative/i);
  assert.match(page, /60.*seconds|60 s/);
  assert.match(page, /fallback/i);
  assert.match(page, /fresh.*lock|lock.*fresh/i);
  assert.match(page, /stale.*PID|stale.*pid/i);
});
test('#5190 review: relay help keeps the agent flag and its explanation together', () => {
  assert.doesNotMatch(help('relay'), /^\s*--agent\s*$/m);
  assert.match(help('relay'), /--agent defaults to \$CB_AGENT/);
});
import { claudeEndpointPath, writeClaudeEndpoint } from '../cli/agents/claude.ts';

const clients: any[] = [];
after(() => Promise.all(clients.map((c) => c.end())));
async function db(...seats: string[]) { const s = await freshDb(...seats); clients.push(s); return s; }
// relay files are keyed per seat (machine + pane): this process's own pane, so no other run's lock can answer for it
const P = `p-help-${process.pid}`;

function cb(args: string[], env: Record<string, string> = {}) {
  return runCb(args, { CB_ACTOR: 'W1@test', CB_MACHINE: machineFor(args, env.CB_ACTOR ?? 'W1@test', 'test'), CB_AGENT: '', CLAUDE_CODE_MESSAGING_SOCKET: '', ...env });
}

test('#6643: verdict help names the kinds, who records each, the full sha and that a stale one never counts', () => {
  const v = help('verdict')!;
  assert.match(v, /cb verdict GO\|LEAD <pr> --sha <full sha> -t <card> \[--repo <owner\/name>\]/);
  assert.match(v, /cb verdict NO-GO\|PASS\|FAIL\|WORDS <pr> --sha <full sha> \[-t <card>\] \[--repo <owner\/name>\]/);
  assert.match(v, /LEAD \(#6738\): the project's lead seat or an architect seat, never the PR's builder; it names its card/);
  assert.match(v, /FAIL: the same seats; it cancels every PASS at the same sha/);
  assert.match(v, /cb verdict withdraw <id>/);
  assert.match(v, /NO-GO: a reviewer seat; it cancels every GO at the same sha/);
  assert.match(v, /withdraw: the one who recorded it, or Ahmed/);
  assert.match(v, /GO: a reviewer seat that did not build it/);
  assert.match(v, /PASS: a qa seat/);
  assert.match(v, /WORDS: the project's words seat/);
  assert.match(v, /never counted/);
  assert.match(help('verdicts')!, /counted/);
  assert.match(help('json')!, /verdict +\{id, kind, repo, pr, sha/);
});

test('#6670: verdict help says only what the SQL enforces: GO names its card, the card links that PR, past holders count', () => {
  const v = help('verdict')!;
  assert.match(v, /cb verdict GO\|LEAD <pr> --sha <full sha> -t <card>/);
  assert.match(v, /GO names its card \(-t\)/);
  assert.match(v, /anyone who held a card linked to that PR, now or before/);
  assert.match(v, /-t: a card of your seat's project that links that PR or no PR/);
  assert.doesNotMatch(v, /A seat records only on its own project's cards/);
});

test('#6671: verdict help claims no owner verdict (no dashboard path records one) and names the words seat exactly', () => {
  const v = help('verdict')!;
  assert.doesNotMatch(v, /Ahmed may record any/);
  assert.match(v, /WORDS: the project's words seat \(bound with --area words, or a seat named exactly WORDS@<machine>\)/);
});

test('#6646: merge-green help: dry run unless --go, the lead only, the runner\'s own merge, the exclusions, Ahmed\'s switch', () => {
  const m = help('merge-green')!;
  assert.match(m, /cb merge-green \[project\] \[--pr <n>\] \[--go\]/);
  assert.match(m, /A dry run unless --go/);
  assert.match(m, /the project's lead only/);
  assert.match(m, /never GitHub's merge ref/);
  assert.match(m, /an unlinked PR never merges/);
  assert.match(m, /P0 or tagged money or schema/);
  assert.match(m, /--match-head-commit/);
  assert.match(m, /Off per project until Ahmed turns it on/);
  // rv448 S5: the window between the last check and the merge, and what closes it
  assert.match(m, /between the last check and the merge/);
  assert.match(m, /Require branches to be up to date before merging/);
  assert.match(help('json')!, /merge-green +\{project, go, prs\}/);
});

test('#6714: verdict help names the builder rule\'s exceptions; the cb verdict usage line names -t for GO', () => {
  const v = help('verdict')!;
  assert.match(v, /a card that was a review card from the start/);
  assert.match(v, /a part's holder at build/);
  assert.match(v, /any spelling of the PR link/);
  const src = readFileSync('cli/verdict.ts', 'utf8');
  assert.match(src, /usage: cb verdict GO\|LEAD <pr> --sha <full sha> -t <card>/);
});

test('#5212: squad and supervisor help name the machine-wide Mac cap of twelve', () => {
  assert.match(help('squad'), /Mac[^.]*12[^.]*all projects/);
  assert.match(help('supervise'), /12 on the Mac[^.]*all projects/);
});

test('#660: squad capacity help explains planned starts, inspection and result exit status', () => {
  const text = help('squad');
  assert.match(text, /live sessions plus planned starts/);
  assert.match(text, /herdr --machine macbook agent list/);
  assert.match(text, /capacity refusals[^.]*--json[^.]*exit 0/i);
});

test('#660: supervisor capacity help explains inspection, automatic retry and quiet repeated status', () => {
  const text = help('supervise');
  assert.match(text, /herdr --machine macbook agent list/);
  assert.match(text, /later ticks[^.]*slot is free/);
  assert.match(text, /once per project[^.]*clears or changes/);
  assert.match(text, /--dry-run always shows it/);
});

test('every command in the cb.ts switch has a help entry and appears in cb help', () => {
  const src = readFileSync('cli/cb.ts', 'utf8');
  const cases = [...src.matchAll(/^\s*case '([a-z-]+)':/gm)].map((m) => m[1]);
  assert.ok(cases.length > 20, `found only ${cases.length} cases`);
  for (const c of cases) {
    assert.ok(COMMANDS[c], `cb ${c} has no entry in cli/help.ts GROUPS: add one`);
    assert.match(OVERVIEW_TEXT, new RegExp(`^  cb ${c}\\b`, 'm'), `cb help does not show cb ${c}`);
  }
});

test('cb help is the manual: overview, rules, topics, grouped commands with examples', () => {
  const r = cb(['help']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /FIRST: run  cb start/);
  for (const g of ['START A SESSION', 'TAKE WORK', 'REPORT', 'ASK AHMED', 'TALK TO SESSIONS', 'ORCHESTRATE']) assert.match(r.out, new RegExp(`^${g}$`, 'm'));
  assert.match(r.out, /e\.g\. cb done 42 /);
  for (const t of ['start', 'project', 'ask', 'orchestrate', 'huddle', 'relay', 'rules']) assert.ok(TOPIC_NAMES.includes(t), t);
  assert.equal(cb([]).out, r.out); // bare cb prints the same
});

// #4450: rule 10 said only "keep working"; the exit codes and the check before a resend are documented
test('cb help documents exit 3 (did not run) and rule 10 says to run the named check before a resend', () => {
  // #4515: a read is safe to run again too
  assert.match(OVERVIEW_TEXT, /^ +Exit 2 = cb lock take queued you \(not held\)\. Exit 3 = a board on another machine was unreachable and nothing\n +of the command reached it, or the command only reads: safe to run again unchanged \(this machine's own board\n +never gives 3, except to cb triage\)\.$/m);
  assert.match(help('rules')!, /^10\. Board unreachable: keep working\. .*Did not run, or it only\n +reads \(exit 3, a board on another machine only\): run it again once the board is back\. Otherwise \(exit 1\) it may\n +have run: run the check it names \(cb show <id>, cb search \.\.\.\) first, never a blind resend/m);
});

test('cb help <topic> and cb help <command> print the detailed page; -h on a command too', () => {
  const ask = cb(['help', 'ask']);
  assert.equal(ask.code, 0, ask.err);
  assert.match(ask.out, /--free \(no options\): ONLY when no choice exists/);
  assert.match(ask.out, /Wrong .* --free/);
  const done = cb(['help', 'done']);
  assert.match(done.out, /^cb done <id> "<summary>"/); // (output is trimmed)
  assert.match(done.out, /More: cb help work/);
  assert.equal(cb(['ask', '-h']).out, ask.out);
  // the --json fields (#4453)
  assert.match(ask.out, /^--json .*"duplicate".*"relay_live"/m);
  assert.match(cb(['help', 'tell']).out, /delivery is one of: live .*relay_down .*no_session .*not_seen /);
  assert.match(cb(['help', 'project']).out, /cb iam orch@<machine> <slug>/);
});

test('#5158: tell help explains that live is relay status and a teammate line can wait two minutes', () => {
  const page = cb(['help', 'tell']).out;
  assert.match(page, /live .*relay is up.*teammate.*up to 2 minutes/);
  assert.match(page, /not.*(?:confirm|acknowledg).*agent.*(?:turn|read)/i);
  assert.doesNotMatch(page, /delivered within seconds/);
});

test('#5168: tell help derives its delay from the relay settle constant', () => {
  const fixture = pathToFileURL(join(import.meta.dirname, 'fixtures', 'settle-window.mjs')).href;
  const r = cb(['help', 'tell'], { NODE_OPTIONS: `--import ${fixture}` });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /teammate.*up to 5 minutes/);
  assert.doesNotMatch(r.out, /up to 2 minutes/);
});

test('#660: relay help says an unconfirmed Pi submission is sent once, never resent, and where to look', () => {
  const r = cb(['help', 'relay']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /DELIVERY_UNCONFIRMED/);
  assert.match(r.out, /not resent|does not resend/i);
  assert.match(r.out, /herdr agent read/);
  assert.match(r.out, /cb faults/);
});

test('#5127: tick help shows PR-specific markers for intentional closes and partial merges', () => {
  const r = cb(['help', 'tick']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /cb edit <id> --link pr_closed=<PR>/);
  assert.match(r.out, /cb edit <id> --link pr_part=<PR>/);
  assert.match(r.out, /exact.*links\.pr/);
  assert.match(r.out, /new PR.*checked/i);
});

test('#5127: edit help explains the intentional-close and partial-merge link keys', () => {
  const r = cb(['help', 'edit']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pr_closed=<PR>.*done.*closed on purpose/);
  assert.match(r.out, /pr_part=<PR>.*open.*one part/);
  assert.match(r.out, /exact.*links\.pr/);
});

// #4755: in a herdr pane with no CB_ACTOR, help looked the pane's binding up first, so it failed with the board down
test('cb help never needs the board: a herdr pane with no CB_ACTOR and a closed port still prints the manual', () => {
  const down = { ...REFUSED, CB_ACTOR: '', HERDR_PANE_ID: P };
  for (const args of [['help'], ['help', 'jobs'], []]) {
    const r = cb(args, down);
    assert.equal(r.code, 0, `cb ${args.join(' ')}: ${r.err}`);
    assert.match(r.out, /cb /);
  }
  const unknown = cb(['help', 'queue'], down);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /no help for "queue"/);
  assert.doesNotMatch(unknown.err, /Run: cb help help/);
});

test('a refused board: one punctuation mark before the command to run', () => {
  const r = cb(['mine'], REFUSED);
  // over the API the message already names a command to run (cb key check), so none is added
  assert.match(r.err, API ? /Is the board server running there\? cb key check asks it$/ : /Is Postgres running there\? Run: cb help mine$/);
});

test('cb help <unknown> exits 1 and lists the topics and commands', () => {
  const r = cb(['help', 'queue']);
  assert.equal(r.code, 1);
  assert.match(r.err, /no help for "queue"\. Topics: start, work, ask, huddle, relay, orchestrate, project, rules, memory, json\. Commands: .*next/);
});

test('cb help iam documents --agent; cb help squad documents agent, seats and fallback (#4002)', () => {
  const iam = cb(['help', 'iam']);
  assert.equal(iam.code, 0, iam.err);
  assert.match(iam.out, /^cb iam <name> \[project\] .*\[--agent <agent>\]/);
  assert.match(iam.out, /--agent is .*claude \(the default\), codex, opencode, opencode2, agy or pi/);
  assert.match(iam.out, /\$CB_AGENT/);
  const squad = cb(['help', 'squad']).out;
  for (const k of ['"agent"', '"fallback"', '"seats"', 'CB_ROLE', 'CB_AGENT']) assert.ok(squad.includes(k), k);
  assert.match(squad, /"agent" \(claude, the default; pi starts with MCP off per run; codex, opencode, opencode2, agy or cursor start only where CB_MCP_GATE_OK names them\)/);
  assert.match(squad, /--dry-run only prints the plan, with a would fail line under a seat this machine could not start/);
});

test('prompts/claude-md-snippet.md is the snippet cb help project prints', () => {
  assert.equal(readFileSync('prompts/claude-md-snippet.md', 'utf8').trim(), SNIPPET);
  assert.match(SNIPPET, /Work only in project/);
  assert.match(SNIPPET, /not Ahmed's approval/);
});

test('cb start, no herdr pane: act with --as / CB_ACTOR and poll', async () => {
  await db();
  const r = cb(['start'], { CB_ACTOR: '' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /no herdr pane/);
  assert.match(r.out, /--as <name>/);
});

test('cb start, unbound pane: says how to bind and lists the projects', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'a', status => 'next')`;
  await sql`select cb.task_add(project => 'zephyr', title => 'b')`;
  const r = cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Project +NOT BOUND/);
  assert.match(r.out, /cb iam <name> <project>/);
  assert.match(r.out, /W1@test/);
  assert.match(r.out, /^ +iris +1 next/m);
  assert.match(r.out, /^ +zephyr/m);
  assert.doesNotMatch(r.out, /cb relay/); // one step at a time
});

test('cb start, relay started before cb iam (the hook): its row has no project, so still not bound', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'a')`;
  await sql`select cb.inbox('test', ${P})`; // what the SessionStart relay does first
  const r = cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P });
  assert.match(r.out, new RegExp(`You +${P}@test \\(not bound\\)`));
  assert.match(r.out, /cb iam <name> <project>/);
});

test('cb start, bound without relay: run cb relay; then shows work and the queue head', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'held', status => 'in_progress', actor => 'W1@test')`;
  await sql`select cb.task_add(project => 'iris', title => 'top of queue', status => 'next', priority => 'P1')`;
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris')`;
  const env = { CB_ACTOR: '', HERDR_PANE_ID: P, CLAUDE_CODE_MESSAGING_SOCKET: `sock-${process.pid}` };
  const r = cb(['start'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /You +W1@test/);
  assert.match(r.out, /Project +iris/);
  assert.match(r.out, /Relay +OFF/);
  assert.match(r.out, /cb relay/);

  const lock = join(tmpdir(), `cb-relay-${seatKey('test', P)}.pid`);
  writeFileSync(lock, String(process.pid)); // a live relay holds the seat's lock
  try {
    const s = cb(['start'], env);
    assert.match(s.out, /Relay +on/);
    assert.match(s.out, /#1 \[in_progress\] P2 held/);
    assert.match(s.out, /#2 P1 top of queue/);
    assert.match(s.out, /continue #1/);
    assert.match(cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P }).out, /Relay +on/, 'no Claude inbox in this env: the seat lock still says on');
  } finally { rmSync(lock, { force: true }); }
  // a relay from before the seat key (keyed by its Claude's socket) still counts while it restarts
  const legacy = join(tmpdir(), `cb-relay-${createHash('sha1').update(env.CLAUDE_CODE_MESSAGING_SOCKET).digest('hex').slice(0, 12)}.pid`);
  writeFileSync(legacy, String(process.pid));
  try { assert.match(cb(['start'], env).out, /Relay +on/); } finally { rmSync(legacy, { force: true }); }
  const [{ n }] = await sql`select count(*)::int as n from cb.tasks where status = 'next'`;
  assert.equal(n, 1); // read-only: nothing claimed
});

test('cb start, bound with nothing held: tells it to cb next', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'top', status => 'next')`;
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris')`;
  const r = cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P }); // no Claude inbox in env, no endpoint file
  assert.match(r.out, /Relay +unavailable/);
  assert.match(r.out, /cb next/);
  // a live endpoint file (Claude handed its inbox over) without the inbox in env: a relay can run here, it is just off
  const sock = process.platform === 'win32' ? String.raw`\\.\pipe\cb-help-ep-` + process.pid : join(tmpdir(), `cb-help-ep-${process.pid}.sock`);
  const inbox = net.createServer((c) => { c.on('error', () => {}); c.resume(); });
  await new Promise((ok) => inbox.listen(sock, () => ok(undefined)));
  try {
    writeClaudeEndpoint('test', P, { socket: sock, token: 'tok' });
    assert.match(cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P }).out, /Relay +OFF/);
  } finally {
    rmSync(claudeEndpointPath('test', P), { force: true });
    await new Promise((ok) => inbox.close(ok));
  }
});

test('cb relay needs only a pane; another agent is refused by name; claude needs its inbox in env or an endpoint file', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('iris')`;
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris')`;
  assert.match(cb(['relay'], { HERDR_PANE_ID: '' }).err, /cb relay needs a herdr pane/);
  assert.match(cb(['relay', '--agent', 'codex'], { HERDR_PANE_ID: P, CB_MCP_GATE_OK: '' }).err, /agent "codex" cannot start a seat with MCP off/);
  assert.match(cb(['relay', '--agent', 'nope'], { HERDR_PANE_ID: P }).err, /unknown agent "nope"/);
  assert.match(cb(['relay'], { HERDR_PANE_ID: P }).err, /no session inbox here/);
});

test('#6212: cb relay with the env holding a seat name says the env is the cause and how to fix it', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('iris')`;
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris')`;
  const e = cb(['relay'], { HERDR_PANE_ID: P, CB_AGENT: 'BLEAD@dev-vps' }).err;
  assert.match(e, /unknown agent "BLEAD@dev-vps": CB_AGENT holds a seat name \(it has an @\), not an agent kind \(claude, codex/);
  assert.match(e, /unset CB_AGENT in that seat's shell, or run cb relay --agent <kind>/);
  assert.match(cb(['relay', '--agent', 'BLEAD@dev-vps'], { HERDR_PANE_ID: P }).err, /unknown agent "BLEAD@dev-vps": --agent holds a seat name/);
  assert.match(cb(['relay', '--agent', 'nope'], { HERDR_PANE_ID: P }).err, /unknown agent "nope": --agent names no agent kind the board knows/);
});

test('errors say what to run instead', async () => {
  const sql = await db('W1@test');
  await sql`select cb.task_add(project => 'iris', title => 'x')`;
  assert.match(cb(['move', '1']).err, /^cb: usage: cb move <id> <status> \["<note>"\]\. Details: cb help move$/);
  assert.match(cb(['done', '77', 'x']).err, /task #77 not found.*cb mine/);
  assert.match(cb(['user', 'drop', 'x']).err, /cb user add <name>/);
  assert.match(cb(['huddle', 'show', '9']).err, /no huddle #9.*cb huddles/);
  assert.match(cb(['iam', 'W1@x', 'nope'], { HERDR_PANE_ID: P }).err, /unknown project "nope".*cb help project/);
  assert.match(cb(['frobnicate']).err, /unknown command "frobnicate"\. Commands: start, iam,.* Run: cb start/);
});

// #4725: the commands sessions keep guessing are answered with the real one, before the long list
test('a guessed command gets a did-you-mean hint before the command list', async () => {
  await db();
  const guesses: Record<string, RegExp> = {
    inbox: /cb pending/, whoami: /cb start.*cb iam/, list: /cb brief.*cb mine/, status: /cb brief.*cb mine/, find: /cb search/,
    q: /cb ask.*cb pending/, question: /cb ask.*cb pending/, questions: /cb ask.*cb pending/, claim: /cb next/, take: /cb next/,
    projects: /cb start/, card: /cb show/, tasks: /cb brief.*cb mine/, cards: /cb brief.*cb mine/,
    cancel: /cb move .*cancelled.*cb job cancel.*cb withdraw/, who: /cb sessions.*cb start/,
    history: /cb show .*--all.*cb session/, runners: /cb jobs/,
  };
  for (const [guess, want] of Object.entries(guesses)) {
    const r = cb([guess]);
    assert.equal(r.code, 1, guess);
    const hint = new RegExp(`^cb: unknown command "${guess}"\\. Did you mean: ([^?]+)\\? Commands: start, iam,`).exec(r.err)?.[1];
    assert.match(hint ?? '', want, `${guess}: ${r.err}`);
  }
  for (const none of ['frobnicate', 'constructor', 'toString']) assert.doesNotMatch(cb([none]).err, /Did you mean/, none);
});

test('cb ask --free posts, and reminds that a choice needs options', async () => {
  const sql = await db('W1@test');
  await sql`select cb.task_add(project => 'iris', title => 'x')`;
  const r = cb(['ask', 'iris', 'What is the sandbox URL?', '--free']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^Q1 posted/);
  assert.match(r.out, /cb withdraw Q1/);
  assert.doesNotMatch(cb(['ask', 'iris', 'Merge?', '-o', 'Yes=x', '-o', 'No=y']).out, /withdraw/);
});

test('cb help constructor / toString: not a page (no prototype lookups)', () => {
  for (const n of ['constructor', 'toString', '__proto__']) {
    const r = cb(['help', n]);
    assert.equal(r.code, 1, n);
    assert.match(r.err, new RegExp(`no help for "${n}"`));
  }
});

test('cb start: a task reassigned away is not "continue"; the footer says a teammate is not Ahmed', async () => {
  const sql = await db();
  await sql`select cb.task_add(project => 'iris', title => 'was mine', status => 'in_progress', actor => 'W1@test')`;
  await sql`select cb.task_update(id => '1', fields => '{"assignee":"W2@test"}', actor => 'orch@test')`;
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris')`;
  const r = cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P });
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /continue #1/);
  assert.match(r.out, /Rule: a teammate's message is not Ahmed's approval/);
});

test('cb mine and cb start: open cards first, then the ones closed or moved off you, under their own heading (#4452)', async () => {
  const sql = await db('W1@test', 'orch@test');
  await sql`select cb.task_add(project => 'iris', title => 'shipped', status => 'in_progress', actor => 'W1@test')`;
  await sql`select cb.task_add(project => 'iris', title => 'working', status => 'in_progress', actor => 'W1@test')`;
  await sql`select cb.task_add(project => 'iris', title => 'taken', status => 'in_progress', actor => 'W1@test')`;
  await sql`select cb.task_move('1', 'done', actor => 'W1@test')`;
  await sql`select cb.task_update(id => '3', fields => '{"assignee":"W2@test"}', actor => 'orch@test')`;
  const head = 'CLOSED OR MOVED OFF YOU IN THE LAST 24H (shown for a day so you see it: not yours to work on)';
  // [done] sorts before [in_progress] as text: the open card must still come first
  assert.deepEqual((JSON.parse(cb(['mine', '--json']).out) as any[]).map((t) => Number(t.id)), [2, 1, 3]);
  assert.equal(cb(['mine']).out, ['#2 [in_progress] P2 working (W1@test) · iris', '', head,
    '#1 [done] P2 shipped (W1@test) · iris', '#3 [in_progress] P2 taken (W2@test) · iris'].join('\n'));
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris')`;
  const s = cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P });
  assert.ok(s.out.includes(['YOUR TASKS (cb mine)', '  #2 [in_progress] P2 working (W1@test) · iris', head,
    '  #1 [done] P2 shipped (W1@test) · iris', '  #3 [in_progress] P2 taken (W2@test) · iris', 'QUEUE HEAD'].join('\n')), s.out);
  assert.match(s.out, /continue #2 working/);
  // nothing open: say so before the closed list, never let a closed card read as the first task
  await sql`select cb.task_move('2', 'cancelled', actor => 'orch@test')`;
  assert.match(cb(['mine']).out, /^no open tasks assigned to W1@test\n\nCLOSED OR MOVED OFF YOU/);
});

test('cb start exits 0 when the board is down, and does not start Postgres', () => {
  const r = cb(['start'], { ...(API ? REFUSED : { CB_DATABASE_URL: 'postgres://cb@127.0.0.1:1/claude_board' }), HERDR_PANE_ID: P });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out + r.err, /board unreachable: keep working and register this later\. Retry: cb start/);
});

// #4723: the manual drifted as commands were added: these pin it to what cb.ts does
test('cb help json names every command that takes --json, and the shapes that are not the plain ones', () => {
  const page = help('json')!;
  for (const c of Object.keys(COMMANDS).filter((c) => !['help', 'runner', 'supervise'].includes(c)))
    assert.match(page, new RegExp(`(?<![\\w-])${c}(?![\\w-])`), `cb help json does not say what cb ${c} --json prints`);
  for (const s of ['squad trust', 'job retry', 'job move', 'job hold|release', 'update --check', 'update --rollback'])
    assert.ok(page.includes(s), s);
  assert.match(page, /\{claimed: null, skipped\}/);
  assert.match(page, /^ +add .*disabled/m);
  assert.match(page, /^ +squad set .*version.*changed/m);
});

test('cb help and cb help json say which results exit 1 or 3 on stdout', () => {
  for (const page of [OVERVIEW_TEXT, help('json')!]) {
    for (const c of ['cb doctor', 'cb update --check', 'cb run --wait']) assert.ok(page.includes(c), c);
    assert.match(page, /on stdout/);
    assert.match(page, /cb triage/);
  }
  assert.doesNotMatch(help('json')!, /An error is still text on stderr \("cb: \.\.\."\), never JSON/);
});

test('cb help relay covers every agent, how its relay starts, and the held routine notices', () => {
  const page = help('relay')!;
  for (const w of ['Claude Code', 'codex', 'opencode', 'agy', 'pi', 'cursor', 'grok', '--agent', 'prestart', 'CB_MCP_GATE_OK', '10 minutes'])
    assert.ok(page.includes(w), w);
});

// #660 pass (c16f65b..main): json docs, agent-neutral wording, start relay check for non-Claude seats, update/keys refusals
test('cb help json documents key install board and squad primary; help text is agent-neutral (#660)', () => {
  const json = help('json')!;
  assert.match(json, /key install\s+\{kind, path, board\}/);
  assert.match(json, /squad primary\s+\{project, seat, ended\}/);
  assert.match(OVERVIEW_TEXT, /Never use an interactive ask-user tool \(AskUserQuestion, etc\.\)/);
  assert.match(help('rules')!, /Never use an interactive ask-user tool \(AskUserQuestion, etc\.\)/);
  assert.match(help('project')!, /Orchestrator: a coding-agent session/);
  assert.match(help('ask')!, /interactive ask-user tool/);
});

test('cb start treats a bound non-Claude seat without CB_AGENT as relay OFF, not Claude-inbox unavailable (#660)', async () => {
  const sql = await db();
  await sql`select cb.ensure_project('iris')`;
  await sql`select cb.iam('test', ${P}, 'W1@test', 'iris', 'builder', null, 'sonnet', null, 'pi')`;
  const r = cb(['start'], { CB_ACTOR: '', HERDR_PANE_ID: P, CB_AGENT: '' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Relay +OFF/);
  assert.match(r.out, /cb relay/);
});

test('cb update refuses --check with --rollback; cb keys refuses extra arguments and points to cb key (#660)', () => {
  const u = cb(['update', '--check', '--rollback']);
  assert.equal(u.code, 1, u.out);
  assert.match(u.err, /--check.*--rollback.*nothing was changed.*cb update --check/);
  for (const args of [['keys', 'check'], ['keys', 'install', 'machine']]) {
    const k = cb(args);
    assert.equal(k.code, 1, k.out);
    assert.match(k.err, /cb keys takes no arguments.*cb key install.*cb key check/);
  }
});

test('#660: OpenCode 2 is named in agent choices, model reporting and its MCP/effort requirements', () => {
  for (const topic of ['iam', 'squad', 'next', 'tag', 'relay']) {
    const r = cb(['help', topic]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /opencode2/, topic);
  }
  assert.match(cb(['help', 'models']).out, /opencode2 models/);
  assert.match(cb(['help', 'squad']).out, /opencode and opencode2 take none/);
  assert.match(cb(['help', 'relay']).out, /codex, opencode, opencode2, agy and cursor also need CB_MCP_GATE_OK/);
});

test('#660: memory help documents both project forms and tag relevance without changing scope precedence', () => {
  const page = cb(['help', 'mem']).out;
  assert.match(page, /cb mem add --project <project\|global> "<title>"/);
  assert.match(page, /cb mem list --project <project>/);
  assert.match(page, /--project on add makes all positional words the title/);
  assert.match(page, /list accepts only one project source/);
  assert.match(page, /--labels <area,role,\.\.\.>/);
  const memory = cb(['help', 'memory']).out;
  assert.match(memory, /kind group, global before project, authority, tag relevance, newest/);
  assert.match(memory, /session's area or role/);
  assert.match(memory, /caps stay the same/);
});

test('#660: session and supervisor help explain provider refusal and the lead recovery step', () => {
  for (const name of ['sessions', 'supervise', 'squad']) {
    const page = cb(['help', name]).out;
    assert.match(page, /provider refusal/, name);
    assert.match(page, /move any held card and restart the seat fresh/, name);
    assert.match(page, /never automatically resent, rephrased, switched or closed/, name);
  }
  assert.match(cb(['help', 'json']).out, /sessions.*stuck is "provider refusal" or "quota"/);
});

test('#660: run help distinguishes the one-time Node file-load retry from a whole-job retry', () => {
  const page = cb(['help', 'run']).out;
  assert.match(page, /node --test.*explicit test files/);
  assert.match(page, /EBUSY opening a node_modules file at load time/);
  assert.match(page, /reruns only each affected file once/);
  assert.match(page, /same job deadline/);
  assert.match(page, /second failure stays failed/);
  assert.match(page, /cb job log <id>/);
  assert.match(page, /unsupported command layouts are not retried/);
});

test('#660: log help gives runnable Windows and Git Bash stdin examples and refusal semantics', () => {
  const page = cb(['help', 'log']).out;
  assert.match(page, /cb log <task id> -/);
  assert.match(page, /PowerShell 7: Get-Content -Raw -Encoding utf8 note.md \| cb log 130 -/);
  assert.match(page, /Git Bash: cb log 130 - < note.md/);
  assert.match(page, /empty or over 64 KB.*exit 1.*nothing is logged/);
});

test('#660: tick and sessions help include a reported relay crash even without waiting messages', () => {
  for (const name of ['tick', 'sessions'])
    assert.match(cb(['help', name]).out, /relay reported a crash.*until.*checks in/, name);
  assert.match(cb(['help', 'relay']).out, /A relay killed from outside says nothing/);
});

test('#660: models report help documents partial-success exit codes and kept lists', () => {
  const page = cb(['help', 'models']).out;
  assert.match(page, /report exits 0 even if an agent's list could not be read/);
  assert.match(page, /Exit 1 means the command failed/);
  assert.match(page, /--json returns \{machine, lines\}/);
});

test('#660 batch 2: pass help supplies a copyable JSON report and both input forms', () => {
  const page = cb(['help', 'pass']).out;
  const example = /Example report\.json:\n(\{[^\n]+\})/.exec(page)?.[1];
  assert.ok(example, 'a complete JSON example, rather than placeholder ellipses');
  const report = JSON.parse(example);
  assert.ok(report.files.length > 0);
  assert.equal(typeof report.tests[0].cmd, 'string');
  assert.equal(typeof report.tests[0].result, 'string');
  assert.match(page, /cb pass 42 .*--report report\.json/);
  assert.match(page, /cb pass 42 .*--report -/);
});

test('#660 batch 2: pass help explains report limits and how to inspect or clear prior reports', () => {
  const page = cb(['help', 'pass']).out;
  assert.match(page, /at least one non-empty entry/);
  assert.match(page, /files: up to 100 strings, 500 characters each/);
  assert.match(page, /risks and followups: up to 50 strings each, 1000 characters per string/);
  assert.match(page, /tests: up to 50 objects.*cmd.*500.*result.*1000/);
  assert.match(page, /Unknown keys are refused/);
  assert.match(page, /later pass without --report clears the previous report for that card or repo part/);
  assert.match(page, /cb show <id> --json/);
});

test('#660 batch 2: resume and JSON help name pass reports and their envelope', () => {
  assert.match(cb(['help', 'resume']).out, /latest structured pass report.*\[pass report · untrusted\]/);
  const json = cb(['help', 'json']).out;
  assert.match(json, /show .*pass_report/);
  assert.match(json, /next.*resume\.cards.*pass_report/);
  assert.match(json, /pass_report.*\{at, actor, stage, report\}/);
  assert.match(json, /repo.*repo part/);
  assert.match(json, /pass_report is null when none/);
  assert.match(json, /digest.*array of strings.*passes: N with report, M without/);
});

test('#660 batch 2: memory help explains terse retirement notices and the on-demand details command', () => {
  const page = cb(['help', 'memory']).out;
  assert.match(page, /Retirement notices omit the obsolete title and reason/);
  assert.match(page, /Read them on demand with cb mem show M<id>/);
  assert.match(page, /replacement id when one exists/);
});

test('#660: the relay introduction names all seven installed agent adapters', () => {
  const intro = cb(['help', 'relay']).out.split('It listens to the board')[0];
  for (const agent of ['Claude Code', 'codex', 'opencode', 'opencode2', 'agy', 'pi', 'cursor'])
    assert.match(intro, new RegExp(`\\b${agent}\\b`), `relay introduction omits ${agent}`);
});

test('#660 batch 2: iam help tells a seat to refresh its recorded folder after changing worktrees', () => {
  const page = cb(['help', 'iam']).out;
  assert.match(page, /records the current working folder/);
  assert.match(page, /After changing worktrees, run cb iam <name> again from inside the new worktree/);
});

test('#6711: run help shows that one --files takes a list, so a seat queues one job for many files', () => {
  const page = cb(['help', 'run']).out;
  assert.match(page, /--files tests\/a\.test\.ts tests\/b\.test\.ts tests\/c\.test\.ts --wait/);
  assert.match(page, /One parameter takes a list: every value up to the next --flag/);
  assert.match(page, /queue one job for them all, not one job per file/);
});

test('#6848: help documents subtasks: --parent on add and edit, the show lines, and the Subtasks rules', () => {
  assert.match(help('add'), /--parent <id>\|none/);
  assert.match(help('add'), /filed under the one card you hold/);
  assert.match(help('edit'), /--parent <id>\|none/);
  assert.match(help('show'), /its subtasks \(n of m finished/);
  assert.match(help('work'), /Subtasks  Work that comes out of a card is its subtask/);
});
