# Agents Board: what it is and how it fits together

The knowledge base for whoever runs the board: Ahmed, and the Claude agent that maintains it on the VPS.

| Read | For |
|---|---|
| this page | what the board is, its parts, who can do what, what must never happen |
| [deploy.md](deploy.md) | putting it on a VPS, and moving the live board there from Ahmed's PC |
| [maintain.md](maintain.md) | the day to day: status, logs, upgrades, backups and restores, users, secrets, troubleshooting |
| [../users.md](../users.md) | users and sign-in, as Ahmed uses them |
| [../../CLAUDE.md](../../CLAUDE.md) | changing the code |

## What it is

A kanban board, a question queue and a message bus for about 20 Claude Code sessions that work for Ahmed (Director of
Engineering) across his projects. The sessions take tasks, ask Ahmed questions instead of stopping, tell
each other things, and record what they did. Ahmed answers on the web board, or on Telegram; a few teammates (Cai,
Ana) sign in to answer the questions he hands them. A watcher turns activity on the Iris GitHub repos into cards.

It began on Ahmed's Windows PC. Now it runs on a VPS, always on, reachable from anywhere over HTTPS, so the sessions on
his PC and MacBook and the people he shares it with all use one board.

## The parts

```
  Ahmed, Cai, Ana (browsers, Telegram)              Claude sessions on the PC and the MacBook
          │ HTTPS                                             │ cb CLI + relay, Postgres protocol over Tailscale
          ▼                                                   ▼
  ┌── VPS (vps2) ──────────────────────────────────────────────────────────────────┐
  │  Nginx Proxy Manager :443 ──► board :4747 ────────► Postgres 16 :5434           │
  │                                          (container)        (container, volume) │
  │                                          Telegram bot ─► api.telegram.org       │
  │                                          GitHub watch ─► api.github.com (gh)    │
  └────────────────────────────────────────────────────────────────────────────────┘
```

- **Postgres** (`claude_board`, schema `cb`): the whole board. Every rule is a SQL function (`cb.task_add`,
  `cb.ask`, `cb.answer`, ...) in `db/schema.sql`, so the web, the CLI, Telegram and psql all go through the same code.
  Writes record who did them (the *actor*) and land in `cb.events` (History). Changes NOTIFY channel `cb`.
- **The board server** (`server/main.ts`, Hono on Node 24, port 4747): serves the UI (`web/dist`), the HTTP API
  (`/api/*`, `/api/rpc/<function>`), live updates (`/api/stream`, server-sent events fed by LISTEN `cb`) and
  `/healthz`. It also runs two pollers, on whichever server holds the poller lock (one per board):
  - the **Telegram bot** (`server/telegram.ts`): pushes Ahmed's open questions, takes his answers;
  - the **GitHub watch** (`server/github.ts`): every 3 minutes, `gh api` for each repo `cb github` lists; one card per
    PR, one short message per poll to orch. GitHub text is always marked untrusted. A merge closes the cards the PR is the
    work of (its branch or a Fixes line names them, #6644; `cb.github_pr_merged` decides), up to the project's level:
    `off`, `p2` (the default: P0 and P1 cards wait for a dev proof and a `cb done` by hand, unless tagged with one of
    the project's `merge_close_tags`) or `all`. Merges before `merge_close_since` (the deploy, or the switch's last
    off-to-on), or more than 24 hours before the poll, never close anything, so a catch-up after an outage or a stopped
    watch does not replay them. A watched repo feeding the same projects whose open PRs cannot be read holds each card
    with a note naming it, and the slice still commits.
- **The worker API** (`server/worker.ts`, `/w/v1` on the same server, #3222): what workers call instead of Postgres;
  of them, the job runner ([maintain.md](maintain.md#the-job-runner-on-the-worker-api-3222)), the seat relay
  ([maintain.md](maintain.md#the-seat-relay-on-the-worker-api-3222)), `cb` and the hooks can so far. `GET /w/v1/hello`; `POST /w/v1/call/<function>` with `{"args": {...}}`, for the functions
  `server/ops.ts` lists for the key's kind (anything else is 404, code `42883`); `GET /w/v1/events?ch=<channel>`,
  server-sent events (a machine key: `cb`, and `cb_bind` for its own panes, a relay's inbox pings included; a runner
  key: `cb_jobs`) with a ping every
  25 s. A time or bytes in a result, or in a row's own column, arrives as `{"$date": ...}` or `{"$bytes": ...}`.
  A 503 with `"never_ran": true` means the call never ran and is safe to send again; no other failure says so.
- **The `cb` CLI** (`cli/cb.ts`, `cb help`): how sessions use the board, from the worker machines. With
  `CB_BOARD_URL` set (and no `CB_DATABASE_URL` in the environment) it uses the worker API with this machine's key: an
  address with no key is an error where it first asks the board, never the database. There it cannot list keys or
  change users, sign-ins or the GitHub watch: it says a worker key does not open them. Otherwise it talks to Postgres.
- **The relay** (`cli/relay.ts`): one per session, started by the SessionStart hook; LISTENs (on the worker API: follows
  `/w/v1/events`) and pushes answers and messages into that Claude Code session as they happen.
- **Hooks** (`hooks/`): `deny-ask.mjs` turns Claude's AskUserQuestion into `cb ask`; `session-start.mjs` points new
  sessions at `cb start`, and after a compaction or a resume hands a bound pane what `cb resume` and `cb role <role>`
  print (at most 2 s; the hint alone when the board does not answer); `usage-stop.mjs` (off until switched on:
  maintain.md, "Usage ledger") sends each session's token totals to the board. The two that reach the board ride the
  seat's relay when it serves the same board; without it they use the worker API when `CB_BOARD_URL` is set (with this
  machine's key: an address with no key is an error, never the database), else the database. `CB_DATABASE_URL` in the
  environment always means the database (`cli/open-board.ts`).

## Who can do what

**People sign in** (`/login`). Accounts are rows of `cb.users`:

| Role | Gets | Signs in with |
|---|---|---|
| **admin** | the whole board, acting under their own name | password only |
| **member** | only the questions and tasks handed to them, on their projects | password, or a private link |

Ahmed is the owner: the user `ahmed`, always an admin, never removable. What he does on the board is recorded as
`ahmed`, which the sessions read as his decision. Another admin acts as themself (an answer from Cai says "cai (not
Ahmed) answered"). The Users page (key 7) manages accounts. The first admin on a new server is made from the VPS
shell ([deploy.md](deploy.md#4-the-first-admin)).

**Machines on the database are trusted by its password.** A `cb` that uses the database connects to Postgres as `cb`
with the password, over Tailscale. That is full access: whoever has the password can read and change anything, and can act as the
dashboard (`PGAPPNAME=cb-web`). That last name is a guard against sessions acting as Ahmed by mistake, not a
security boundary. So the database password goes only to Ahmed's own machines (the PC, the MacBook, the VPS), and
Postgres listens only on the VPS's Tailscale address.

**Sessions are named, not authenticated.** A session's actor is `W3@macbook`, `orch@shaltoot` and so on. Only a
signed-in admin (or the dashboard on Ahmed's PC, before the move) can act as `ahmed`.

**Worker keys** (the worker API only). A key is `cbk1_<id>_<secret>`, made for one machine and one kind (`machine`,
`runner`, `supervisor`), at most two live per machine and kind. The board stores only the sha256 of the secret
(`cb.worker_keys`). A machine key:

- calls only the listed functions, never the owner's: no answering, no users or sign-ins, no GitHub watch settings, no
  typing into a session, no project states, no keys;
- writes only as `name@<its machine>`, never as `ahmed`, and for its own machine; each of its events carries the key's
  id (`cb.events.client`);
- marks an answer or an ask delivered only to a seat of its own machine (`delivered_to`, required), and an answer only
  when that seat is who it goes to (the SQL checks it for every caller). On `answer_delivered` alone its actor may be
  exactly `relay`, which is how a relay signs those marks;
- **reads the whole board**: a read may name any session or project. `reply_to` (where an answer is delivered) is the
  caller's own text, as it is today.

A runner key calls only the runner's own functions (hello, claim, finish, beat, reconcile, its settings, and which
jobs were cancelled). Each of its writes is held to the key's runner; its two reads answer for any runner name or job id
(slot counts, cancelled ids). **Whoever has it is that runner:** they can publish its recipes, take the jobs queued for
them and report any result, a false pass included, with a summary that reaches the requester marked as job output.
`cb job log` fetches a runner's log address only when it is a Tailscale one.

A supervisor key calls only what `cb supervise` calls: its lease, the board's clock, the squads, sessions and state of
projects, the job list, its log, marking a seat closing, moving a seat to its squad's backup, and messaging a session.
It writes only as `supervisor`; in marking and moving, the name it gives is the seat acted on, on any machine.
**Whoever has it can interrupt any project's squad:** mark seats closing, move one to its backup where the owner turned
that on (the SQL's own checks still apply), hold the lease so no other supervisor starts, write supervisor log events and
message any session as `supervisor`. Seats never need it: issue it only for the machine the supervisor runs on. Any
process of the same user on that machine can read the key file, a seat there included.

## Security, in one place

- Passwords: bcrypt (pgcrypto, cost 10), at least 8 characters. The cookie `cb_user` is HttpOnly, SameSite=Lax, and
  Secure when the proxy says `X-Forwarded-Proto: https`. 5 wrong passwords for one name from one address lock that
  pair for 2 minutes (the address is the last X-Forwarded-For hop, the one the proxy adds; `cf-connecting-ip` only
  with `CB_BEHIND_CLOUDFLARE=1`, since a client reaching nginx directly could send it). A proxy told to take the
  client address from a header the client sends breaks this: [check it](maintain.md#cut-over-workers-off-the-database-3222-s7).
- An expired password (set so at the [cut-over](maintain.md#cut-over-workers-off-the-database-3222-s7)) opens only the
  change to a new one: `cb.sign_in_user` answers nobody for it, so any new path is shut unless it asks otherwise.
- Setting a password ends every browser signed in as that person (`cb.user_password`); whoever changes their own gets a
  new session. A sign-in made with an old password never comes through the change.
- CSRF: a POST whose `Origin` is not the board's own `Host` is refused. The proxy must pass `Host` through unchanged.
- **A board key (a worker key) is never logged, printed, copied or put in an error.** `cb.key_issue` returns it once,
  to the owner. Under `/w` only that key signs a request in: no cookie, link or local trust does, and no CSRF check
  applies, since a browser never sends the key by itself. A call runs for 30 s at most. The board logs one line per
  request: key id, function, status, time, and for a 5xx the error's code; never an argument, a result or an error's
  text. A revoked key is refused from its next request; a stream it already has open ends at its next check, up to
  25 s later.
- **What the worker API lets anyone take** (each refusal is a 429 with `Retry-After`, which `cb` sends again; all of it
  is counted in the server's memory, so a restart forgets it):
  - *A stranger:* 20 failed sign-ins a minute from one address (the one the password lock counts), after which keys not
    seen to work are not even looked up from it. Such keys are looked up four at a time in all, so strangers never hold
    the database pool. A key that has worked since the server started is unaffected. Behind a shared address (a
    Cloudflare edge with `CB_BEHIND_CLOUDFLARE=0`), a flood can keep a worker's first sign-in after a restart waiting.
  - *One key, a leaked one included:* 3600 requests a minute (`CB_API_RATE`), 8 calls in flight, 64 open event streams,
    and 2 bodies over 1 MB at once. All keys together: 64 calls, 512 streams, 4 large bodies.
  - *A request:* 1 MB at most (16 MB for a question with pictures, which is about 11 MB of picture files; over the
    database a question takes 6 of 5 MB), and its body must arrive within 60 s.
- Sign-ins (`cb.sign_ins`) are stored as SHA-256 hashes: each password sign-in gets its own cookie value (90 days),
  and a member's link is shown once, to the admin who makes it. An admin's cookie is never shown anywhere. Reading the
  database or a backup gives nothing that signs in. It does not stop a holder of the database password, who can still
  add a sign-in or set a password, and can read the password hashes.
- The server trusts "plainly local" requests only on Ahmed's PC (HOST on loopback, no proxy headers). In the container
  `HOST=0.0.0.0` and `CB_TRUST_LOCAL=0`, so everyone signs in.
- Secrets live in `deploy/.env` on the VPS (mode 600, git-ignored): the database password, the Telegram bot token, the
  GitHub token. Never in the repo, the image, a log, a card or a message.
- The board holds client work (Iris cards, GitHub comments, questions about clients). Backups stay on the VPS or
  Ahmed's machines. No patient data belongs on the board, and none should be put there.

## Never

- Never truncate, seed or test against the live database. Tests use only `claude_board_test*` databases, and the
  suite runs on the PC or the Mac, never on the VPS (`test/helpers.ts` refuses any other name).
- Never run two board servers that both poll (the poller lock prevents it; don't work around it).
- Never print or paste `deploy/.env`, a token, a password or a member's link.
- Never expose Postgres or port 4747 on a public address.
- Never act as `ahmed` from a script or a session.
