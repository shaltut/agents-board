# Running the board on the VPS

Everything here runs in `/opt/claude-board/deploy` on the VPS (vps2) unless it says otherwise. `dc` below is
`docker compose`. The https side is Nginx Proxy Manager's proxy host `board.example.com` ([deploy.md](deploy.md#5-https-in-front)).

## Is it up?

```bash
dc ps                                   # db and board: running (healthy)
curl -s localhost:4747/healthz          # {"ok":true}; 503 = the board can't reach Postgres
dc logs --tail 50 board                 # errors, "github: ..." poll failures, Telegram
dc exec board cb github                 # watched repos: last poll should be minutes ago
dc exec board cb sessions               # which sessions are alive
```

For alerts, point an uptime monitor (Cloudflare health checks, UptimeRobot) at `https://<public url>/healthz`.

## Restart

```bash
dc restart board          # the server; sessions and browsers reconnect by themselves
dc restart db             # Postgres; the board and every relay reconnect (give it a minute)
```

Never `dc down -v`: `-v` deletes the database volume (and gh's login).

## Upgrade

The agent-neutral core (#4002: the per-seat relay, Stage A+B, and the unified command guard, Stage C) ships as ONE
release. Order: vps2 (the board and its schema) first, then the PC, then the Mac, then restart `cb supervise start`.

A release is: the change merged to `main` (reviewed, the suite green on the PC or Mac), then:

```bash
cd /opt/claude-board && git fetch && git merge --ff-only origin/main
git log --oneline -1                    # must show the sha you pushed
git archive --format=tar.gz -o release.tgz HEAD -- bin cli db prompts server hooks kit   # the release workers check (#4352)
cd deploy && dc up -d --build board     # builds, applies the schema, swaps the container (seconds of downtime)
dc logs --tail 20 board                 # "claude_board ready", then the listen line
dc ps                                   # board shows a fresh "Up <seconds>"
```

vps2's checkout is on the `vps` branch, which tracks `origin/vps`, not `main`. A plain `git pull --ff-only` says
"Already up to date", and `dc up -d --build board` then rebuilds the OLD code from cached layers. Merge `origin/main`
as above, and check `git log --oneline -1` before the build.

If vps2's public ssh port times out, use the Tailscale route:
`ssh -o HostName=<tailscale ip> -o HostKeyAlias=<public ip> vps2`.

Then the workers, right away, because their `cb` must match the schema:

- **PC:** `git -C C:\work\claude-board pull --ff-only`
- **MacBook:** `~/Work/claude-board` is a copy, not a clone. From the PC (Git Bash, in the updated checkout):

  ```bash
  tar czf /tmp/cb.tgz bin cli db prompts server hooks kit && sum=$(md5sum /tmp/cb.tgz | cut -d' ' -f1)
  ssh macbook '[ ! -L Work/claude-board ]' && scp /tmp/cb.tgz macbook:Work/claude-board/cb.tgz
  ssh macbook "[ -L ~/Work/claude-board ] && { echo \"this copy is updated with cb update\"; exit 1; }; cd ~/Work/claude-board && [ \"\$(md5 -q cb.tgz)\" = $sum ] && tar xzf cb.tgz && rm cb.tgz && zsh -lc 'node cli/cb.ts sessions' | head -3"
  ```

  Extract only when the checksums match: a Tailscale hiccup once delivered half an archive, and a partial extract
  broke every `cb` on the Mac for 15 minutes.
- **Check each worker** after its update (#4352): build the manifest in the updated checkout on the PC
  (`node cli/release.ts --out /tmp/release.json`; it refuses a tree with uncommitted release files), copy it next to
  the archive, and run `cb doctor --manifest <file>` on the worker (on the PC's own checkout plain `cb doctor` compares
  with git: every release file committed and none untracked). It names every missing or changed file, checks the
  installed guard and its hook (as `node kit/guard/install.mjs --check`), writes nothing, never connects to the database,
  and exits 0 only when everything matches. On a worker with `CB_BOARD_URL` it also asks the board's API who the machine
  key is: run it after installing a key, because a hook with a missing or refused key ends without saying why.
  Or, once the board serves the release (the `git archive` line above; its log says `release: serving <sha>`):
  `cb update --check --from <board https address>` (or PUBLIC_URL in the worker's .env). It fetches
  `/release/current.json` and `/release/<sha>.tgz` (no sign-in: the public repo's tracked files only; the board refuses
  an archive holding an env file or node_modules), verifies the archive, and compares the worker's files the same way.
  It writes nothing. Without `release.tgz` the image still builds; `/release/current.json` then answers 404 with why.
  The Today page says it too: each relay notes the commit its code is (`cb.sessions.code_sha`), and Today shows one
  line, `N seats run other code than the board (<sha>): <machine> <count>, ...`, while any live seat differs (a relay
  too old to say counts), and nothing when all match.
- **Install the release on a copy** (#4352): `cb update --from <board https address>` on the worker (the Mac),
  instead of the tar lines above. A git checkout (the PC) is refused: it updates with `git pull --ff-only`.
  Once a copy has had one `cb update`, never use the tar lines on it again: they would extract into the version in
  use (through the link) instead of a new one. This change touches `cli/relay.ts`, so the Mac gate below applies.
  - Schema first: before writing anything, `cb update` asks the board's database whether it has the schema the release
    needs (the sha256 of the release's `db/schema.sql`; `db/setup.ts` notes each schema it applies in
    `cb.schema_applied()`, and `cb.schema_covers` answers). A board whose schema is older, or one from before this check,
    is refused with what to deploy first: deploy the board (above), then `cb update` again.
  - First run: the copy moves to `<copy>.home` and `<copy>` becomes a link to it (a symlink; a junction on Windows),
    the same code. Each release goes in `<copy>.home/versions/<sha>`: written from the verified archive, `bin/cb` made
    executable (git stores it 644), checked file by file against the manifest, then `cb help` and `cb sessions` run
    from it. Only then `<copy>` is pointed at it (macOS: a new link renamed over the old one, atomic). A probe that
    fails leaves `<copy>` on the old code and nothing staged.
  - Packages: `node_modules`, `package.json`, `pnpm-lock.yaml` and `.env` stay in `<copy>.home` and are never touched;
    a version finds them by Node's upward lookup (and `.env` through server/db.ts). The board's `current.json` names
    the release's lockfile hash; a different one is refused: update the packages in `<copy>.home` by hand
    (`pnpm install --frozen-lockfile`), then `cb update` again. Absolute links into the copy (pnpm on Windows) are
    refused before anything moves (`--config.node-linker=hoisted` avoids them).
  - The safe point: a running process keeps the modules it loaded, and no version is ever deleted, so nothing breaks
    mid-flip. Relays notice their code path now points at new files and restart into it: each flip, update or
    rollback, restarts every relay running from the copy within ~3 s (no message is lost; at worst one duplicate push). A runner or supervisor running from the copy makes `cb update` refuse: stop it by its
    pid (never by name), update, start it again; `--force` goes ahead and leaves it on the old code until restarted.
    One started by a relative path (`node cli/runner.ts`) counts only when its working folder is the copy (read from
    `/proc` or `lsof`); another checkout's does not. When the folder cannot be read (always on Windows), `cb update`
    refuses and says so: `--force` when it is not this copy's.
    Nothing is stopped by `cb update`.
  - `cb update --rollback` points `<copy>` back at the version before (the original copy after the first update);
    run it again to go forward. Back on the original copy, relays run its older relay.ts, which does not follow a flip:
    after the next `cb update`, run `cb relay --restart` in each pane (rollback prints this). `<copy>.home/versions/state.json` holds `{current, previous}`. One update at a time
    per copy (`<copy>.update.lock`, taken over when its pid is gone). Old versions stay until removed by hand.
  - The probes are `cb help`, `cb sessions` and `node cli/relay.ts` (no pane: it loads every relay module, then exits
    before connecting). A run cut off midway is finished by the next one: a missing copy path is linked again, a
    `state.json` behind the link is settled, and a dead run's staging folder or spare link is removed.
    With the copy's path gone, `cb` cannot start from it: run `node <copy>.home/cli/cb.ts update --root <copy>`
    (on the Mac: `node ~/Work/claude-board.home/cli/cb.ts update --root ~/Work/claude-board`). Without `--root` it
    refuses, since `<copy>.home` is never a copy.
- **Mac gate (HARD), before the first real squad restarts on the Mac:** start one throwaway Claude on haiku in its
  own herdr tab, in a scratch folder (no client data), and leave it with a relay on the new code for 5+ minutes.
  Confirm its screen is unchanged, its cost reads 0.0000 and no turn started. If any of those fails, stop the Mac
  rollout and roll the Mac back. Pair it with the first live `herdr --env` start.
- Relays restart themselves when their code changes. Their connections are named `cb-relay/<version>` (a hash of
  the relay's code), so one query shows which sessions run what:
  `dc exec db psql -U cb -d claude_board -c "select application_name, count(*) from pg_stat_activity group by 1"`.
  Each session holds two (its LISTEN and its queries); `cb` calls ride on them (cli/bridge.ts), each a board function's name and its arguments, never SQL.
- **The guard**, when the release changed `kit/guard/` (this one does): each machine runs its own installed copy in
  `~/.claude-board/guard`, not the checkout's. With Ahmed's yes, on the PC and then on the Mac (from
  `~/Work/claude-board`, after the tar step), run `node kit/guard/install.mjs` and then
  `node kit/guard/install.mjs --check`, and point the hook at it:
  [Installing the guard](#installing-the-guard-on-a-machine).
  **Never copy `kit/hooks/block-dangerous.mjs` into `~/.claude/hooks/`.** It is now a thin wrapper that imports
  `../guard/core.mjs`; copied alone it cannot find it, and it blocks EVERY shell command on that machine.
- **Restart the supervisor** (`cb supervise start`, see [Supervisor](#supervisor)) after the PC has the new code.
  After any change to `cli/recipes.ts` or `runner.json`, restart BOTH `cb runner` (drain it first: `cb runner --drain`, wait for its
  exit; rule 3 under [PC job runner](#pc-job-runner)) and `cb supervise start`.
  Relays restart themselves once when their code changes.
- **Claude seats need no `~/.claude` change for the relay.** The live SessionStart hook already runs
  `node <checkout>/cli/relay.ts` (the launcher). It now hands Claude's messaging socket and token to the seat relay
  through the endpoint file `cb-seat-<seatKey>.claude.json` in the OS temp folder. That file holds the messaging
  token: never print or copy it. `hooks/claude-endpoint.mjs` is an alternative hook entry, not required.

If the schema change drops or renames a function the old CLI calls, a worker's `cb` fails until it is updated: that
is the window to keep short.

**Rolling back** code: `git checkout <previous sha> && dc up -d --build board`. The schema is applied forward only:
new columns stay (older code ignores them), and functions revert, because `db/setup.ts` re-applies `db/schema.sql`
(line 25) and the old file redefines them. If an upgrade damaged data, restore the last backup (below).
On vps2 the checkout is now detached from `vps`: the next release must first run `git checkout vps`, before its merge.

For the agent-neutral release the order runs the other way: the PC and the Mac FIRST (check out the previous sha, tar
step on the Mac, restart `cb supervise start`), vps2 LAST. A new `cb` against old functions fails; an old `cb` against the
new columns works. The guard's own way back is one line, see below.

## Installing the guard on a machine

Run only with Ahmed's yes: it changes `~/.claude`, which every Claude session on the machine reads.

The guard is `kit/guard/` (`core.mjs`, `shim-claude.mjs`, `install.mjs`). The old single-file
`kit/hooks/block-dangerous.mjs` is retired as an install: it is a thin wrapper that imports `../guard/core.mjs`, so
**never copy it into `~/.claude/hooks/`**. Alone it blocks EVERY shell command on that machine.

1. From the checkout, install: `node kit/guard/install.mjs`. It defaults to `~/.claude-board/guard` (`--target <dir>`
   changes that). Then verify (after step 2): `node kit/guard/install.mjs --check` exits 0 when the installed files
   match the checkout AND `~/.claude/settings.json` has a PreToolUse hook that runs the installed shim with an absolute
   node that exists and a matcher covering Bash (and PowerShell on Windows), and the 6 probes pass through that exact
   hook command (#4348). Each problem prints one `hook:` line saying what to change. A herdr seat whose wiring is off
   hears one `Guard:` line at session start. Also checked: `disableAllHooks` is not set in that file, the hook is a
   `command` hook, and any `timeout` is 35 s or more (a hook that times out counts as allow; the shim may take up to 30 s
   to start its judge on a loaded machine, #6412). Git Bash forms
   (`/c/...`, `$HOME/...`, `~/...`) count as the same paths. On Windows the probes run through Git Bash, as Claude
   Code runs hooks (`CLAUDE_CODE_GIT_BASH_PATH`, else `%ProgramFiles%\Git\bin\bash.exe`; cmd.exe only with neither).
   Only this one settings file is read: `settings.local.json`, project settings and managed policy are not.
   `--check --no-wiring` checks the files only (CI, a machine with no `~/.claude`), where plain `--check` exits 1.
2. In `~/.claude/settings.json`, point the PreToolUse hook command at
   `node <abs-home>/.claude-board/guard/shim-claude.mjs` (the absolute home path, not `~`: the full home path, e.g. `C:/Users/<you>` on Windows, `/Users/<you>` on the Mac). On Windows, set that
   entry's matcher to `Bash|PowerShell`: Claude Code's PowerShell tool runs commands a `Bash`-only hook never sees.
   On the Mac the matcher is `Bash`.
3. Leave the pre-release `~/.claude/hooks/block-dangerous.mjs` (the standalone copy) in place, untouched. The way
   back is one line: set the hook command back to `node ~/.claude/hooks/block-dangerous.mjs`.
4. Check it, with the shim: `echo '{"tool_input":{"command":"ls"}}' | node ~/.claude-board/guard/shim-claude.mjs`
   prints `{}`, and
   `echo '{"tool_input":{"command":"git reset --hard"}}' | node ~/.claude-board/guard/shim-claude.mjs` prints the block JSON
   (`{"decision":"block","reason":"Blocked dangerous command: git reset --hard"}`), and, the protected-branch fence,
   `echo '{"tool_input":{"command":"git push origin development"}}' | CB_PROTECTED_BRANCHES=development node ~/.claude-board/guard/shim-claude.mjs`
   prints the block JSON
   (`{"decision":"block","reason":"Blocked dangerous command: git push to protected branch development: push your own branch and open a PR; the lead merges it"}`).
   And, the kill-by-name rule (#3809),
   `echo '{"tool_input":{"command":"taskkill /F /IM node.exe"}}' | node ~/.claude-board/guard/shim-claude.mjs` prints
   the block JSON with a reason starting `Blocked dangerous command: kill by process name`. And, malformed stdin
   (`echo 'not json' | node ~/.claude-board/guard/shim-claude.mjs`) must block, not allow: the reason starts
   `Blocked: guard could not read hook input (invalid JSON`. And, a builder's push to main:
   `echo '{"tool_input":{"command":"git push origin main"}}' | CB_ROLE=builder node ~/.claude-board/guard/shim-claude.mjs`
   must block, with a reason starting `Blocked by role (builder): git push to protected branch main`. The installed hook blocks these command lines when a Claude session runs them, so a session runs the
   checks from a small script that builds the command strings.
5. If `node` is not on the PATH of the shell that runs hooks (possible on the Mac), the hook exits 127, and Claude Code
   treats that as **allow**: the fence silently disappears. So the hook command uses an absolute node path
   (`command -v node` prints it; `--check` refuses a bare `node`), and from a fresh session confirm that a blocked
   command is refused.

On the Mac, the same, from `~/Work/claude-board` after the tar step above.

### Codex, agy and OpenCode seats (#4609)

Also only with Ahmed's yes, on each machine that runs those seats. A seat whose guard is not wired is refused by
the seat prestart, so until this runs those seats do not start.

```
node kit/guard/install.mjs --agents codex,opencode                         # per machine
node kit/guard/install.mjs --agents agy --seat <seat folder> [--seat ...]   # per agy seat folder
node kit/guard/install.mjs --check --agents codex,agy,opencode --seat <seat folder>
sudo "$(command -v node)" kit/guard/install.mjs --agents cursor && node kit/guard/install.mjs --check --agents cursor   # Grok seats, root-owned
```

Each agent's shim is copied into the installed guard folder beside `core.mjs` and probed there (ls passes;
`git reset --hard`, a tool the shim does not know, and malformed input block) before anything is swapped in. The hooks
run that installed copy, never the checkout, so a `git pull` does not change a live guard unprobed.

- **Codex**: one `PreToolUse` entry in `$CODEX_HOME/hooks.json` (else `~/.codex/hooks.json`), matcher `.*`, command
  `<absolute node> <guard>/shim-codex.mjs`. Every other entry stays as it was, herdr's `SessionStart` included; an older
  guard entry (one pointing at a checkout) is replaced. `config.toml` gets `hooks = true` under `[features]`. A
  `hooks = false` there, or an inline `features = { ... }`, is refused: change it by hand, as is a file this installer
  cannot read the same way Codex does (a `[features]` header it could not place the key under). The matcher is a
  catch-all, so a tool Codex adds later still reaches the shim. Codex 0.160's one shell tool, `exec_command`, arrives as
  `Bash`; there is no `unified_exec`; `write_stdin` fires no hook at all (#4618), so a seat may not open an interactive
  session for it to type into (#4626).
- **agy**: group `cb-guard` in `<seat>/.agents/hooks.json`, matcher `.*`, command `node <guard>/shim-agy.mjs`
  (forward slashes, no quotes: agy runs hooks through `cmd /c` on Windows, so a guard path with a space is refused;
  install it elsewhere with `--target`). Other groups stay. `/.agents/` goes into that repo's `info/exclude` (a worktree's
  shared one). agy loads a folder's hooks only once agy trusts the folder: trust each seat folder in agy.
- **OpenCode**: `kit/guard/opencode-plugin.js` written to `$XDG_CONFIG_HOME/opencode/plugins/cb-guard.js` (else
  `~/.config/...`), with the absolute node and the installed shim filled in. Its `tool.execute.before` sends every tool
  call to the shim and stops the call on a block, a non-zero exit, a timeout or any other output.
  **OpenCode 2.x (`opencode2`) never runs that file**, so the same step also writes `opencode-plugin-v2.js` beside it as
  `cb-guard-v2.js` (#4817), which does the same through 2.x's `execute.before`; 1.x loads it too and gets no hook from
  it. `--check` wants both. A shell call's `workdir` is judged as a `cd` to it before the command. A 2.x seat starts
  through `cli/agents/opencode2-launch.ts` (reached via the `kit/seat/opencode2-bin/` PATH shim under `herdr --kind
  opencode`) with a private `opencode2 serve --stdio` server carrying the pane's `CB_ROLE` and `CB_AGENT`, never 2.x's
  shared background service. Both server and TUI run on a board-made per-seat `XDG_CONFIG_HOME` outside any repo
  (`~/.claude-board/opencode2-seats/<seatKey>`, cleaned up on exit) holding only a minimal `opencode.json` (with
  `instructions` forwarding vetted copies of the repo's `AGENTS.md`/`CLAUDE.md`, realpath-contained inside the repo
  root and capped at 256 KB, copied into the per-seat `rules/` folder), a copy of `cb-guard-v2.js`, and (if present)
  the owner's `AGENTS.md`, with `OPENCODE_DISABLE_PROJECT_CONFIG=1` and `OPENCODE_CONFIG_PROJECT_DISABLE=1` (#4971) so
  neither the owner's global config/plugins nor plugins added after start in the seat, parent, or home folders ever
  load in a seat. Before starting the server it
  refuses nested launches (`CB_OPENCODE2_ACTIVE`), checks that the
  `opencode2` version is in `OPENCODE2_ACCEPTED` (`2.2.0`), allow-lists `OPENCODE_*` env (`OPENCODE2_ENV_ALLOW`,
  dropping `OPENCODE_CLI_CONFIG_CONTENT`, `OPENCODE_CONFIG*` and passwords), and refuses any seat, parent, home,
  per-seat or machine config (`opencode.json[c]`, `cli.json[c]`, `tui.json[c]`) or plugin folder that names a plugin
  besides built-ins and `cb-guard-v2.js`; after starting the server it waits for the guard's in-server proof marker and
  re-checks the server's loaded plugin and config lists (`info.plugins` and legacy `info.plugin`) before creating a
  session or starting the TUI. Only the server and TUI
  receive the server password (live testing on 2.2.0 Windows confirmed tool shells receive neither password variable).
  The plugin takes the two proof variables out of the server's env as it loads, so tool shells are not given them either
  (#5004).
  Known limits:
  - **Same-user `/proc` visibility (accepted limit):** on Linux, another process running as the same OS user could read
    the server or TUI environment through `/proc/<pid>/environ` (same trust class as the `0600` endpoint file and
    Claude's token file; tool shells themselves do not inherit the password).
  - **Hot-loaded plugins in the machine folder (#4971, #5058):** `OPENCODE_DISABLE_PROJECT_CONFIG=1` stops post-boot
    plugin hot-loading in the seat, parent, and home folders, and the per-seat `XDG_CONFIG_HOME` isolates the owner's
    global folder, but OpenCode 2.x still watches the machine-wide folder (`%ProgramData%\opencode` on Windows,
    `/Library/Application Support/opencode` on macOS, `/etc/opencode` on Linux); fencing that folder is tracked in
    #5058 (keep this #4971 limit until #5058 lands).
  - **Unlisted 2.x tools:** `shim-opencode.mjs` refuses tools it does not judge (`subagent`, `execute`, `webfetch`,
    `websearch`, `skill`) in a seat, so 2.x seats cannot use them.
  No seat writes from a shell, or through these shims' edit tools, what gives the 2.x TUI its code (#5004): `tui.json[c]`
  anywhere, `cli.json[c]` or `config.json[c]` in an `opencode` or `.opencode` folder, or anything in
  `~/.config/opencode`, a config folder named through `XDG_CONFIG_HOME`, `%APPDATA%\opencode` or the machine's own
  OpenCode folders. Held the same way (#5108): `AGENTS.md` and `AGENTS.override.md` in a `.codex` folder
  (`~/.codex`'s are instructions every Codex seat on the machine loads; a folder named through `CODEX_HOME` is not
  covered), and a repo's `.opencode` tool, agent, command and mode folders, singular or plural.
  A Claude seat's own Edit and Write tools do not pass through the guard, so `kit/permissions/<role>.json` denies them
  the other agents' config files too (#5034, #5108): any `.pi` folder, `.codex/hooks.json`, `.codex/*.toml` and Codex's
  two instruction files there, `.agents/hooks.json`, `opencode.json[c]`, OpenCode's plugin, tool, agent, command and
  mode folders and TUI config, `~/.gemini`, `~/.config/opencode` and the roaming and machine-wide OpenCode folders. A
  seat started before the deploy keeps its old rules.
- **Pi** (`--agents pi`, #4964): `kit/guard/pi-extension.js` written to `<guard>/pi-extension.js` with the absolute node
  and the installed shim filled in. Nothing in `~/.pi` changes, so a person's own Pi is untouched: only a Pi started
  with `-e <that file>` loads it. It sends every tool call to `shim-pi.mjs`, which blocks any tool but `bash`, `read`,
  `edit`, `write`, `grep`, `find` and `ls`, blocks every call when neither `CB_ROLE` nor `CB_AGENT` is set, and refuses
  `!` lines typed into the pane. No seat may start a `pi` itself, or write into any `.pi` folder (a repo's `.pi/` holds
  project-local extensions). Pi's own folder (`~/.pi/agent`, the folder `PI_CODING_AGENT_DIR` names, and
  `~/.claude-board/pi-agent`) holds keys in files of any name: no seat reads, copies or runs anything on a file in it,
  listing is allowed, and Pi's `grep` is refused on it and on any folder above it, the home folder included. Not
  covered: a shell search or copy of the whole home folder (`grep -r x ~`, `cp -r ~`), a script a seat writes that
  reads the folder or starts `pi`, and a moved folder named by its literal path in a shell command. Refused although
  harmless: a shell search for the words `.pi/agent`, and a recursive shell search of a repo's `.pi/`. Live Pi seats
  have run on Pi `1.7.0` since 30 Nov 2026 (e.g. `claude-board` builders B5, B6 and B8 on `anthropic/claude-sonnet-5-5`);
  see [Pi seats in use](#pi-seats-in-use-4964) for squad config, keys, launch flags, moving a busy seat, and quirks.
- **Cursor, Grok build** (`--agents cursor`, #6639): the Cursor CLI's `grok` 2.0.13 build (the same program is
  installed as `grok`, `agent` and sometimes `cursor-agent`; seats run `grok`, herdr `--kind grok`).
  **A seat's guard is root-owned** (Ahmed, Q4041). Run once per machine, with sudo (the installer never calls sudo; run
  as yourself it prints this exact line and writes nothing): `sudo "<node>" "<checkout>/kit/guard/install.mjs" --agents
  cursor`. It writes:
  - `/etc/grok/cb-guard/`: copies of `core.mjs`, `shim-cursor.mjs` and of the node that ran the installer, probed before
    the swap, root-owned, mode 0644/0755. The hook runs these copies, never the checkout or a node in the user's home,
    so nothing the seat's user can write sits between Grok and the shim.
  - `/etc/grok/managed_config.toml`: `allow_managed_hooks_only = true` at the top (meant to make only this layer's hooks
    run, so a nested Grok, a project or a user hook cannot rewrite a call after the guard judged it. The key is in the
    config reference that ships with Grok (`26-config-reference.md`), not in the public docs.x.ai pages, which put
    `managed_config.toml` at the lowest layer and let `requirements.toml` pin over it: until one Grok start on a
    machine shows the user hooks stop, treat it as not yet proven), then one `[[hooks.PreToolUse]]`
    group, matcher `.*`, `command` the node copy, `args` the shim copy (no shell), `timeout = 30`, `failClosed = true`.
    Grok enforces the hooks of this root-owned file: `/hooks` cannot switch them off, `~/.grok/disabled-hooks` does not
    skip them, and they run before folder trust. The installer owns the whole file and refuses one it did not write.
    Every file and folder of the install must be a plain one: a link is refused by `--check`.
  - `/etc/grok/requirements.toml` (#6899): `allow_managed_hooks_only = true` (also here: Grok's docs name both files for it,
    and it only tightens) and `[features]` `writeback = false`. Grok's `features.writeback` syncs a session's
    history to the vendor, and a seat's session carries board messages; Grok accepts the key only in this file. Same
    rules as `managed_config.toml`: root-owned, written only if absent or written by this installer, byte-checked.
  `node kit/guard/install.mjs --check --agents cursor` (no sudo) checks that every file and every folder above it is
  owned by root and not writable by group or others, that the copies match this checkout byte for byte, that the TOML is
  exactly what this checkout writes, and runs the probes through the hook's own command. **The seat prestart runs the
  same check and refuses to start a Grok seat when it fails**, naming the sudo line; so squad up and the supervisor never
  start one on such a machine. It also refuses an untrusted seat folder (Grok's trust dialog would stop the seat, and the
  repo's `AGENTS.md` is read only once trusted: `cb squad trust`, after creating `~/.grok/trusted_folders.toml` empty if
  Grok never wrote it), a `.grok` folder in the seat's repo (a project hook may rewrite a call after the guard judged it),
  and any `grok` but 2.0.13. Windows has no root-owned Grok layer: no Grok seats there.
  After a guard change, run the sudo line again on each machine (the check fails on drift, so seats stop until then).
  A Homebrew node on macOS links libraries from a folder its user owns: use the official node package for the copy.
  **`--user`** writes the old user-level hook (`$GROK_HOME` or `~/.grok/hooks/cb-guard.json`, same shape, as JSON) for a
  hand-run Grok only; a seat is never started on it, since its user could switch it off.
  A seat starts with `--always-approve --no-subagents --no-plan --no-memory`, `GROK_DISABLE_AUTOUPDATER=1`, and Grok's
  reading of Claude's and Cursor's hook and MCP files off (`GROK_CLAUDE_HOOKS_ENABLED=0` and the three like it). The
  shim takes Grok's input in both spellings (`toolName`/`tool_name`, `toolInput`/`tool_input`), refuses a cut input
  (`toolInputTruncated`), and in a seat refuses any tool it does not judge, MCP tools and subagents included. Captured
  from a real 2.0.13 run: `run_terminal_command {command, description}`, `read_file {target_file}`, `search_replace
  {file_path, old_string, new_string}`. No seat writes into any `.grok` folder, `$GROK_HOME`, `.cursor/hooks.json` or
  `.cursor/mcp.json`, or reads Grok's `auth.json`. MCP: Grok has no per-run off for servers in `~/.grok/config.toml` or a
  plugin, so a seat starts only with `CB_MCP_GATE_OK` naming `cursor`, once `grok mcp list` from the seat folder lists
  none. Not yet seen on a running seat: herdr's status for a Grok pane, delivery into the TUI, and Grok's usage-limit
  wording (no automatic backup switch for it yet). Residual: a user or project hook's `updatedInput` is applied after
  every handler ran, so it could rewrite a call the guard allowed; the fence keeps seats out of every `.grok` folder, and
  `allow_managed_hooks_only = true` closes it fully once one Grok start shows it works (see the caveat above), and the installer sets it in both `managed_config.toml` and
  `requirements.toml` (#6899). The cost is machine-wide: the user and project hooks of every Grok on that machine stop,
  the owner's own included; the installer prints that after every install.
  **A hand-run Grok on a machine with the Claude guard**: Grok also reads `~/.claude/settings.json` hooks, and the
  Claude shim reads Grok's shell tool as unknown; seats turn that off, a person's own Grok can set
  `GROK_CLAUDE_HOOKS_ENABLED=0` too.

**These hooks are machine-wide** (agy's excepted: it is per seat folder), so they also run in the owner's own Codex and
OpenCode. There, with neither `CB_ROLE` nor `CB_AGENT` set, Codex and OpenCode get exactly what Claude gets outside a
seat: the dangerous-command rules only. A tool the shim does not judge (Codex `update_plan`, `spawn_agent`, MCP tools;
OpenCode `webfetch`, `websearch`, `task`, `todowrite`, `skill`, `lsp`) passes, as Claude's tools that never reach the
guard do; no role, fence or secret rule applies; and a question follows `CB_ALLOW_ASK`, as Claude's `AskUserQuestion`
does. In a board seat every tool the shim does not judge is denied, and a seat may not change `CB_ROLE` or `CB_AGENT`
(PR 96 review r2): the seat prestart also refuses to start an agent in a pane where either is missing or names
another agent.

Nor may a seat start a process with a fresh environment, which would run outside the seat with neither variable
(#4669): another user (`sudo`, `su`, `doas`, `runas`), `ssh` or `mosh` to this machine, a scheduler (`at`, `crontab`,
`systemd-run`, `launchctl submit`, `schtasks /create|/run`, `Register-ScheduledTask`), `wsl`, WMI's
`Win32_Process Create`, or a tmux, screen or herdr command that starts a pane or types into one. Their read-only forms
pass (`sudo --version`, `crontab -l`, `tmux ls`, `herdr pane read`, `wsl -l`, `schtasks /query`). Interpreter code
that hands a child an environment of its own (`env: {}`, `env={}` without `process.env` or `os.environ`) counts too.
A shell script the command runs (`bash x.sh`, `./x.sh`, `source x.sh`, `pwsh -File x.ps1`, `cmd /c x.cmd`) is read
from the hook's working folder and judged for both rules; `node x.js` and `python x.py` are not read, since tests start
children with their own env on purpose. A `cd` earlier in the same command is not followed. A lead seat keeps
`herdr agent prompt`, `herdr pane send-keys` and `ssh` to a host named by a plain variable (`deploy/copy-to-vps.sh`'s
`ssh "$VPS"`), since the lead drives other squads' seats and deploys; `$HOSTNAME`, loopback and this machine's name
still block. Every other role is blocked from all three.

`--agents` also installs the whole guard folder: Claude's shim and `core.mjs` there are replaced with this checkout's,
exactly as a plain install does, so every agent on the machine runs the same rules.

A second run changes nothing. A rewritten `config.toml`, `hooks.json` or `info/exclude` keeps its line endings and file
mode. `--check` with `--agents` also checks each wiring and runs the probes through its own command (for OpenCode: the
plugin is exactly what this checkout writes). Seats never write these files: the fence keeps them out, and the installer
itself refuses anything but `--check` when `CB_ROLE` or `CB_AGENT` is set.

## Rules files for the other agents

Claude Code reads `CLAUDE.md`. Codex, agy, OpenCode and Pi read `AGENTS.md` (Pi reads both `AGENTS.md` and `CLAUDE.md`
in the working folder and parents, and `~/.pi/agent/AGENTS.md` at user level). There is one source for each level (#4765).

- **The repo.** `CLAUDE.md` is the file to edit. `node cli/agent-context.ts repo` makes `AGENTS.md` from it;
  commit both. `test/agent-context.test.ts` fails when they differ.
- **The user level, per machine.** From a checkout with `pnpm install` done, in the owner's own terminal:
  `node cli/agent-context.ts user` copies `~/.claude/CLAUDE.md` into `~/.codex/AGENTS.md`,
  `~/.config/opencode/AGENTS.md`, `~/.gemini/AGENTS.md` and `~/.pi/agent/AGENTS.md` (`CODEX_HOME`, `XDG_CONFIG_HOME`
  and `PI_CODING_AGENT_DIR` are followed).
  - **It sends that file to each agent's model provider** from the next session on: read it first.
    `--agents codex,agy` limits which agents get it.
  - The copy sits between two `cb:user-rules` marker lines. What the file already said stays, outside the block: read
    it for lines that now contradict the copy. Taking the copy away again is deleting the block.
  - An agent with no config folder on the machine is skipped. Run it again after editing the source;
    `--check` writes nothing and exits 1 when a copy is out of date. A squad seat may only `--check`.
  - These files are never in git.

## Usage ledger

`hooks/usage-stop.mjs` (#4349) is a Claude Code **Stop** hook. At each Stop it sums the token usage of every assistant
turn in the session's transcript, and in its subagents' transcripts. It then sends the session's running totals to
`cb.usage_report`, which keeps one row per session in `cb.session_usage`. `cb usage [project] [--since 24h]` reads them.

- **What it sends:** only input, output, cache read and cache write tokens, the model id, the session id, the machine
  and the pane. It never sends transcript text or paths. Cost goes with them only when the status line wrote a fresh
  one (today the claude-hud status line, and only with its daily or weekly cost display on). Nothing is priced from a
  table.
- **Cost to a session:** it prints nothing and starts no child process. It always exits 0 and gives up after 1.9 s.
- **How it reads transcripts:** incrementally, keeping an offset per file in `cb-usage/<session>.json` in the OS temp
  folder. Each Stop reads at most 32 MB, so a long transcript catches up over a few Stops. State files untouched for
  7 days are deleted.
- **When the board is down:** a send that did not succeed (refused, or the 1.9 s deadline) is not tried again for
  5 minutes, so the Stops in between stay fast. The totals are cumulative: the next send catches up.
- **Where it runs:** only in herdr panes. `CB_USAGE_OFF=1` switches it off.

Switching it on changes `~/.claude`, which every Claude session on the machine reads: **only with Ahmed's yes**. The
board's schema must already have `cb.session_usage` (the board applies it on start, after a backup).

1. **Pick the node.** On each machine, use the same node path that machine's SessionStart hook entry in
   `~/.claude/settings.json` already uses: it is known to work from the hook shell. It must be an absolute path to the
   node executable itself (a bare `node` missing from the hook shell's PATH just fails, silently), not a
   version-manager shim such as Volta's `C:/Program Files/Volta/node.exe`, which starts another process on every Stop.
   Examples only:
   - **PC:** the installer's `C:/Program Files/nodejs/node.exe`.
   - **Mac:** nvm's `/Users/<you>/.nvm/versions/node/v24.<x>/bin/node`, or Homebrew's `/opt/homebrew/bin/node`.
2. **Add the hook.** In `~/.claude/settings.json`, add a `Stop` entry that runs the checkout's hook, with the node
   from step 1. Write Windows paths with forward slashes. The node paths below are the examples from step 1.
   - **PC** (checkout `C:/work/claude-board`):

     ```json
     "Stop": [{ "hooks": [{ "type": "command", "command": "\"C:/Program Files/nodejs/node.exe\" \"C:/work/claude-board/hooks/usage-stop.mjs\"", "timeout": 5 }] }]
     ```

   - **Mac** (checkout `~/Work/claude-board`, written out in full, since `~` is not expanded inside the quotes):

     ```json
     "Stop": [{ "hooks": [{ "type": "command", "command": "\"/Users/<you>/.nvm/versions/node/v24.<x>/bin/node\" \"/Users/<you>/Work/claude-board/hooks/usage-stop.mjs\"", "timeout": 5 }] }]
     ```

   If `Stop` already has entries, add this one beside them. Existing hooks in `hooks/` are wired the same way: they run
   from the checkout, and only the guard is copied out (`kit/guard/install.mjs`). The tar step above already ships
   `hooks/` to the Mac.
3. **Check it.** Test the exact command first, with a made-up session:
   `echo '{"session_id":"probe","transcript_path":"/nonexistent.jsonl"}' | HERDR_PANE_ID=probe <the command>`
   prints nothing and exits 0. Then, after a live session's next reply, `cb usage --all --since 1h` lists that session,
   and its numbers grow at each Stop.
4. **Switch it off.** Remove that entry, or set `CB_USAGE_OFF=1` in the session's environment.

## Fault log and triage (#4535)

Every `cb` run that fails, needed a connect retry, started this machine's own board, or took over 5 s
(`CB_FAULT_SLOW_MS`) appends one JSON line to `~/.claude-board/faults/<UTC day>.jsonl` on the machine that ran it. A run
that succeeds writes nothing. The line holds the command and flag names, the kind, the exit code, an error code,
timings, the pane and a masked message: only words found in cb's own source survive (`kit/fault-words.json`), every
other word is `‹v›`, every number `N`, every argument value and quoted span `‹v›`. Never a value, a token, a URL, a path
or an environment value.

- **Where and how much.** `CB_FAULTS_HOME=<dir>` moves it, `CB_FAULTS_OFF=1` stops it. 5 MB per day file (then one
  `cap` line and nothing more that day), 14 days kept (`CB_FAULTS_KEEP_DAYS`). Under `node --test` nothing is written
  unless the test sets `CB_FAULTS_HOME`, so the suite's expected errors never reach a real log.
- **The words file.** `kit/fault-words.json` is generated (`node kit/fault-line.mjs --words`). Regenerate it as part of
  each release: `node cli/release.ts` prints a note when it differs from the source; then run the command on a branch
  and merge it before the release. A word missing from it is only masked, never leaked, so a stale file is a note,
  not a failure. `test/fault-log.test.ts` fails only when the file holds a word no longer in the source (a removed name
  must not survive) or a denied name.
  Two branches that add different new words merge without a conflict (`.gitattributes`: `kit/fault-words.json
  merge=union`, git's built-in driver, no setup): both sides' lines are kept, in whatever order. Union can leave a comma
  missing where two branches both add after the last word, or where one removes the last word while the other adds before
  it (then with a doubled word); the file may then be out of order, hold a repeat or be no valid JSON until
  `node kit/fault-line.mjs --words` rewrites it. Run that before the release. A word that left the source still fails the
  test, so after a merge that removed names, regenerate.
  How it is read (`parseWords`): the whole file as one JSON array when it parses. Otherwise each line alone (trimmed, one
  trailing comma removed): a line that is then one JSON string of letters is a word, and any other line (two words on one
  line, a doubled comma) is skipped, which only masks more. A line is never rescanned from its middle, so no tail of a
  damaged entry becomes a word.
  A file that cannot be read or holds no words is said once on stderr (`kit/fault-words.json holds no words`): the fault lines are still written, with every message masked whole, and the command goes on.
- **Read it:** `cb faults [--since 24h] [--json]`. Local files only; works with the board down.
- **Triage it, by hand only** (Q3002: no schedule): `cb triage --dry-run` first, then `cb triage`. cb decides the
  plain groups itself (wrong use by fewer than 3 sessions, the board unreachable), searches claude-board for cards that
  may hold the rest, and makes one `claude -p --model opus` call with Read, Grep and Glob only (no shell, no MCP
  servers, no settings or hooks, an allow-listed environment) in a temporary copy of the tracked code (never the
  checkout's `.env`). It runs with `--permission-mode dontAsk` and `blockReadsOutsideWorkingDirectories`, so it
  reads only that copy; the runner's review job (`cb run review`, #6654) runs the same way. Both need claude 2.1.302
  or newer on that machine (`claude --version`): an older one could start a headless run in auto mode, which reads
  outside the folder unasked. The whole card as filed (the judge's text and cb's facts) passes the redaction check, or the
  group is held. Bugs and misleading messages pass a
  redaction check and are filed as P2 bugs on claude-board ending `fault:ft-…`, or noted on the open card that carries
  that marker, under `pg_advisory_xact_lock` on the template: two machines never file one fault twice. Nothing else is
  ever written (Q3001). Bounds: `--max 4` groups per run (one Opus run with 2 groups measured USD 0.28), `--budget 1.00` USD (`CB_TRIAGE_BUDGET_USD`), a 10-minute
  timeout (`CB_TRIAGE_TIMEOUT_MS`), one filing run per machine per 6 hours (`--force`). `triage.json` in the fault
  folder remembers every verdict, so a group is judged again only when its count triples or a new release shows it.
- **`DELIVERY_UNCONFIRMED` (relay, #5158):** when an agent adapter submits a message and does not see the seat enter
  `working` or `blocked` within its wait window (`stalled` or `timeout`, e.g. Pi's 10 s wait in `cli/agents/pi.ts`),
  `cli/relay.ts` writes one fault line (`src: "relay"`, `kind: "daemon"`, `code: "DELIVERY_UNCONFIRMED"`, with the
  seat's `actor`, `pane`, `machine` and `agent` — never the message text or `herdr` output), does not resend, and
  keeps running. **What the lead does:** read the seat's pane first (`herdr agent read`) before taking any action; the
  submitted text may already be sitting in the input box waiting to submit, so never paste the message again blind.
- **Not covered yet:** the hooks (session-start, usage-stop), other relay errors and the supervisor still log only to
  their own files, and the guard's fail-closed reasons are not recorded (it needs the guard reinstalled, which is
  Ahmed's).

## Backups

`deploy/backup.sh` runs nightly from root's crontab ([deploy.md](deploy.md#6-backups)): a `pg_dump -Fc` in
`/var/backups/claude-board`, 14 days kept. Run it by hand before anything risky:

```bash
sudo /opt/claude-board/deploy/backup.sh       # prints the file
```

Once a month, prove a backup restores, into a scratch database next to the live one:

```bash
f=$(ls -t /var/backups/claude-board/*.dump | head -1)
dc exec -T db createdb -U cb claude_board_restore_check
dc exec -T db pg_restore -U cb -d claude_board_restore_check --no-owner --exit-on-error < "$f"
dc exec -T db psql -U cb -d claude_board_restore_check -c "select count(*) from cb.tasks"
dc exec -T db dropdb -U cb claude_board_restore_check
```

Copy dumps off the VPS only to Ahmed's own machines (the PC or the Mac): they hold client work.

## Restore

The board goes back to the dump; everything after it is lost. Take a fresh backup first if the current state matters.

```bash
sudo /opt/claude-board/deploy/backup.sh                 # what is there now, just in case
dc stop board
dc exec -T db dropdb -U cb claude_board
dc exec -T db createdb -U cb claude_board
dc exec -T db pg_restore -U cb -d claude_board --no-owner --exit-on-error < /var/backups/claude-board/<file>.dump
dc up -d board                                          # re-applies the schema, starts polling
```

Then tell the sessions: `dc exec board cb broadcast "The board was restored to <time>: re-register anything you did since." --all`

## Users

Day to day, on the board: Users (key 7). Add a member, copy their link (shown once) or set a password, put them on
projects, make an admin, remove someone. Everyone changes their own password at the top of the page (admins: under
their name).

**Sign-ins are stored as hashes (#4868).** The first setup with that change turns each user's old plain value into a
hashed sign-in and empties `cb.users.token`: existing links and signed-in browsers keep working. Backups taken before
it still hold the old values, which work until replaced (**New link**, or **Sign out everywhere** for an admin). Let
the new container apply this schema (the [upgrade](#upgrade) does): applied ahead of it, the old server cannot sign
anyone in once the column is empty.

**Rolling the board back past that change** leaves the older code without its sign-in column as it expects it: empty
and without its default, or (on a board first set up after the change) not there at all. Everyone is signed out and an
admin cannot sign in. **Copy these statements before you roll back** (the older checkout does not have this page), run
them after the older code is up, then send members new links:

```bash
dc exec -T db psql -U cb -d claude_board -v ON_ERROR_STOP=1 -1 <<'SQL'
alter table cb.users add column if not exists token text;
update cb.users set token = gen_random_uuid()::text where token is null;
alter table cb.users alter column token set default gen_random_uuid()::text, alter column token set not null;
create unique index if not exists users_token_key on cb.users (token);
SQL
```

Deploying the change again turns those values into hashes the same way.

From the VPS shell, when the board itself can't be used (no admin can sign in):

```bash
dc exec board cb users                                                          # who, which role
read -rs PW && printf %s "$PW" | dc exec -T -e PGAPPNAME=cb-web board cb user password ahmed; unset PW   # reset a password
dc exec -e PGAPPNAME=cb-web board cb user role cai admin                       # or member
```

**Setting someone's password signs out every browser signed in as them**, here or from the shell, so a reset takes an
account back from whoever else knew the old one. A member's link keeps working. Then read the board's history for what
was done under that name.

A locked name (5 wrong passwords from one address) unlocks by itself after 2 minutes; `dc restart board` clears every
lock at once. Removing someone, or a new link for a member, is on the Users page only.

## Worker keys (#3222)

What a machine signs in to the worker API with ([README.md](README.md#who-can-do-what)); the job runner can use its
([below](#the-job-runner-on-the-worker-api-3222)), and so can the seat relays
([below](#the-seat-relay-on-the-worker-api-3222)).
Making and revoking a key is Ahmed's, from the VPS shell. `<machine>` is the name the board knows the machine by (its
`CB_MACHINE`, else its hostname), in lower case.

```bash
dc exec -e PGAPPNAME=cb-web db psql -U cb -d claude_board -qAt -c "select cb.key_issue('<machine>', 'machine')"
dc exec -e PGAPPNAME=cb-web db psql -U cb -d claude_board -qAt -c "select cb.key_issue('<machine>', 'runner', '<runner name>')"
dc exec db psql -U cb -d claude_board -c "select jsonb_pretty(cb.keys_list())"   # no secrets: ids, machines, last use
dc exec -e PGAPPNAME=cb-web db psql -U cb -d claude_board -c "select cb.key_revoke('<id>')"
```

`key_issue` prints the key **once** and the board cannot show it again. Send it straight into where the worker keeps it:
never into a card, a message, a file in the repo or a chat. To replace a key, issue the new one, install it, then revoke
the old one (two may be live). A revoked key is refused from its next request, and its open event streams end within
25 s. Lost or leaked: revoke it. What a key did: `select * from cb.events where client = '<id>' order by id`, and
`dc logs board | grep 'worker api: key <id>'`. `CB_API_RATE` in `.env` changes the limit of 3600 requests a minute per
key.

From a machine with the database, `cb keys` prints the same list, one line a key. No worker key may list keys.

### The key file on a worker

A worker's key to the board's API is one file per kind, `~/.claude-board/keys/<kind>.key` (`CB_KEY_DIR` moves the
folder). `cb key install <kind>` writes it from stdin, and `cb key check` asks the board who it is.

The file holds the key and the origin (scheme, host, port) of the board it was installed for, taken from
`CB_BOARD_URL` (environment or `.env`) at install time; without an address nothing is stored. The key is sent to that
origin only. With the address pointed anywhere else, each call fails before it connects and names the key's board. A
board that moves needs a new key, installed with the new address. A file with no origin is not sent: install the key
again. To install before `.env` is switched, give the address to that one command:
`CB_BOARD_URL=https://<board> cb key install <kind>`, with the key on stdin.

On Linux and macOS the file is readable by its user only. On Windows that file mode does nothing: the file takes its
folder's permissions. Under your own profile that is you, the administrators and the system; a `CB_KEY_DIR` outside
the profile may let other accounts on the machine read it, so leave the folder where it is.

## GitHub watch: Ahmed's own login (#3221)

The lead's relay holds routine notices up to 10 minutes (and a session's own lines 120 s: `cb help relay`); a PR,
comment, review or commit by Ahmed on a watched repo goes through at once (with the rest of that poll's message). The watch knows which login is his only from the `github-owner` setting (a JSON string). None is
set by default, and then nothing is marked urgent. It is never taken from gh's own login: the agents post under it.
Ahmed sets it once (not a secret, but keep it out of cards, pages and this repo):

```bash
dc exec db psql -U cb -d claude_board -c "insert into cb.settings (key, value) values ('github-owner', to_jsonb('<your GitHub login>'::text)) on conflict (key) do update set value = excluded.value"
dc exec db psql -U cb -d claude_board -c "delete from cb.settings where key = 'github-owner'"   # back to none
```

The next poll (within 3 minutes) uses it; case does not matter. Failed CI runs are never marked, whoever pushed.

## The GitHub watcher seat (#6871)

**Do not start a watcher seat before #7450 is installed: the guard still lets a role with no capabilities comment and review on GitHub. Delete this line then, and the same line in the text.**

A watch can name one session, its watcher, that gets the per-poll summary in place of the lead and links PRs that name no card
(design page #6855, section 3.4). The watcher is a role of the library with no capabilities: it reads and reports, and with no
`move` or `ask` it moves no card and its `cb ask` is one message to its project's lead. The board ships no such row (the library
is data, not a fixed set), and `prompts/library/watcher.md` is a text to paste, never one of the seeds: `prompts/roles/` is the only
folder the board reads (`cb.role_text_import`, `/api/role-text-seeds`, the audit).

Set it up once, as Ahmed:

1. Roles page, **Add a role**: name `watcher`, no capability ticked ("none: reads and reports"), scope `project`, a seat letter (say `W`), a default model (`sonnet` is enough for triage). Save.
2. Roles page, **Role texts every project shares**: open `watcher`, paste the whole of `prompts/library/watcher.md`, save.
3. Project settings, **Squad**: add one `watcher` seat on a machine, and start the squad. The seat's name is its letter, a number and the machine (`cb sessions` lists it).
4. Project settings, **GitHub**, on the watch: pick that session as **Watcher** (or `cb github add <owner/repo> --watcher <session>`). The watch's projects are the ones its `cb github link` may point a PR at.

What the guard holds for a role with no capabilities: no edit tool, no commit, push or merge, no `gh api` write method. A `gh pr comment` or `gh pr review` is not stopped by a missing capability (reviewers write them), so "no GitHub writes" is in the role text only; a guard rule for it is a separate card.

Check: `cb github` names the watcher of each watch; a PR that names no card gets `cb github link <owner/repo> <pr> <card>` from that seat only.

## Secrets

All in `deploy/.env` (mode 600). After changing one: `dc up -d` (recreates what changed).

- **Database password:** `dc exec db psql -U cb -d claude_board -c "alter user cb password '<new>'"`, then
  `CB_PG_PASSWORD` in `.env`, `dc up -d`, then every worker's URL (the PC's `.env`, the Mac's `~/.zshrc`) and their
  relays. Do it if a worker machine is lost or the password leaks.
- **Telegram bot token:** revoke in @BotFather, new token in `.env`, `dc up -d board`.
- **GitHub:** gh's own login inside the board container (`dc exec board gh auth status`), stored by gh in the
  `ghconfig` volume as a plain file (no keyring in a container): anyone with root on vps2 can read it, and it has
  the signed-in account's scopes. Rotate: `dc exec board gh auth logout`, then the login in
  [deploy.md](deploy.md#8-the-move-ahmeds-live-board-from-the-pc-to-the-vps) step 7. Narrower option: a fine-grained,
  read-only `GH_TOKEN` in `.env` (it overrides the login). `dc logs board | grep github` shows HTTP 401 when the
  login stopped working.
- **Nginx Proxy Manager:** its admin account and Let's Encrypt certificates are NPM's (it renews them itself).

## Cut-over: workers off the database (#3222 S7)

After this, no worker machine holds the database address or password: `cb`, the relays, the hooks, the runner and the
supervisor reach the board through its API with a per-machine key. **Every step is the owner's.** Design: page 3222.

**Before the day**

- The release with all of #3222 is deployed, the usual [upgrade](#upgrade) way, with two orders that matter:
  - **Let the new board container apply the schema.** Do not apply it ahead: the sign-in change (#4868, see
    [Users](#users)) empties the column the old server signs people in by.
  - **Stop the old `cb supervise` before you start the new one** (#4895). The old one holds a database lock the new one
    does not look at, so both would run ([Supervisor](#supervisor)).
- **Check which client address the public proxy hands the board.** *Fixed on the live proxy on 2026-11-28, with the
  second way below, and proven: a made-up `X-Real-IP` was logged as the caller's real address, and Cloudflare refused
  a request that set `CF-Connecting-IP` itself. Run the check again at cut-over: a rebuilt proxy host loses the line.*
  The limits on failed sign-ins, the password login
  and the workers' keys alike, count per address: the last `X-Forwarded-For` entry the proxy adds. Nginx Proxy Manager's
  stock `nginx.conf` takes the client address from `X-Real-IP` when a request comes from a range it trusts, Cloudflare's
  among them. Cloudflare does not set that header, so one a client sends could arrive as its address, a new one on every
  try, and no limit would hold. Look, then try it through the public name with an address from a range kept for
  documentation (on the proxy's host; `<proxy>` is its container):

  ```bash
  docker exec <proxy> nginx -T 2>/dev/null | grep -n "real_ip\|include .*ip_ranges"
  curl -s -H "X-Real-IP: 192.0.2.123" https://<public url>/healthz
  docker exec <proxy> sh -c 'grep -h "192.0.2.123" /data/logs/*access.log | tail -3'
  ```

  A log line naming `192.0.2.123` as the client means the proxy believed it. No line is a pass only if the log does show
  your `/healthz` request, under another address. If it believed it, fix it before the cut-over, either way:
  - Let only Cloudflare's ranges reach the proxy's ports 80 and 443, **then** set `CB_BEHIND_CLOUDFLARE=1` in
    `deploy/.env` and `dc up -d board`: the board then reads `cf-connecting-ip`, which Cloudflare writes itself. Set the
    rule at the cloud provider's firewall (a `ufw` rule does not cover a port Docker publishes). It holds for every
    site on that proxy, so each must come through Cloudflare. A tunnel in place of the open ports does the same.
  - Or, for the board's host only, have Nginx Proxy Manager read the header Cloudflare writes itself: in the proxy
    host's **Advanced** box, `real_ip_header CF-Connecting-IP;`. Cloudflare overwrites whatever a client sends there,
    and nginx believes it only from the ranges it trusts. Leave `CB_BEHIND_CLOUDFLARE=0`, then run the check again, with
    `-H "CF-Connecting-IP: 192.0.2.123"` too: the log must show your own address both times (a request Cloudflare
    refuses outright is a pass as well: it never reached the proxy). The limits then count per visitor. What is left:
    the stock list also trusts CloudFront's ranges, so someone who sends crafted requests through CloudFront straight
    to the server could still make addresses up. The first fix closes that.

  Never set `1` while anything but Cloudflare can reach those ports.
- Every machine has its keys and is switched to the API, **one machine at a time, the Mac first** (its keys and
  switch, then the PC's), each **in this order**. The Mac then passes its gate below before the PC starts:
  1. Install the keys, for each kind the machine runs (`machine`, `runner`, `supervisor`), **the machine key first**.
     A key is stored for one board (#4929), so give its address to that one command, with the key on stdin:
     `CB_BOARD_URL=https://<board> cb key install <kind>` (in PowerShell, set `$env:CB_BOARD_URL` first and remove it
     after). **A key installed before that change names no board and is not sent: install it again.** A board that
     moves needs new keys.
  2. Only then set `CB_BOARD_URL`, the board's https address, to stay, and restart its relays, runner and supervisor.
     In a checkout's `.env` it moves **every** `cb` on that checkout to the API, and each kind then needs its own key: a
     board address with no key is an error, never a quiet way back to the database.
  3. `cb key check <kind>` for each. **A pass shows that the key works, not that the machine has left the database:**
     `CB_DATABASE_URL` in the environment (a shell profile, an already running pane) still wins over `CB_BOARD_URL`.
     Step 1 below is the proof.
  4. Check the name each seat's pane is bound as (`cb sessions`): it must be `<name>@<machine>`, the machine written
     **exactly as the machine key has it, case included** (`cb key check machine` prints it). Over the API the key takes
     nothing written for any other name: once an answer, an ask or a card offer waits for such a pane, nothing more is
     pushed to it, and its relay's log says `nothing pushed: this pane is bound as ...`. Bind it again with `cb iam ... --takeover` (its relay keeps the old name in use), with the same project and role flags, then see that it still shows the work it held
     (`cb mine`). Check the names once more after step 2. More on the relay:
     [The seat relay on the worker API](#the-seat-relay-on-the-worker-api-3222).
- **The Mac gate (HARD), on the worker API, before any real squad restarts on the Mac** and before the PC is switched.
  It could not be run earlier: it needs the Mac's key and the API live. With the Mac switched (the steps above), start
  one throwaway Claude on haiku in its own herdr tab, in a scratch folder (no client data), and leave it with a relay
  on the new code for 5 minutes or more. First see that the relay's log start line ends `on the worker API`: a relay
  still on the database proves nothing here. Then confirm that its screen is unchanged, its cost reads 0.0000 and no
  turn started. **If any of these fails, stop and roll the Mac back** to the database (see "Rolling back" below), and
  do not switch the PC.
- **The worker API under one machine key** (all the seats of a machine share it, and so its limits). The load test
  (card #4931) has reported: with the relay reading at most about once a second under a steady stream of changes
  (#4935), eight relays with a steady change every 300 ms peaked at **657 calls a minute with no rate-limit refusal**,
  so the limits stayed at 1200 a minute and 8 at once (raised to 3600 a minute by #6669, below). That was on one machine's loopback with a nearly empty test
  database, so real reads will take longer. Reads grow with seats, up to about 60 a minute each: at 3600 a minute, about 60
  busy seats could use the whole limit on reads alone, about 40 once their commands are counted too (computed, not measured). **Run its long scenarios once on the release before the
  cut-over** (`cb run test --sha <release sha> --files test/load-key.test.ts`, and read the `LOAD` lines: the run
  fails only if a line never arrives), and watch the board's log for 429s afterwards.

  The runner's own steps, the name its key must carry among them:
  [The job runner on the worker API](#the-job-runner-on-the-worker-api-3222).

  **Whoever holds a runner key is that runner:** it can take that runner's jobs and report any result, a false pass
  included. A job runs as the runner's own user, so the code it tests could read the key file. If a runner's machine or
  a job's code is in doubt, revoke the key and run what it reported since again.
- A fresh backup: `sudo /opt/claude-board/deploy/backup.sh`. Keep that file: it is the board as it was. It holds client
  work, and until step 6 the sign-in values in older backups still matter.
- Know that this cannot be undone from step 4 on, and that history from before the cut-over cannot be proven genuine.

**1. Every worker is on the API.** With each machine's sessions running, this shows who is still on the database. Only
the board's own connections may be left: `cb-web`, `cb-api/seat`, `cb-runner/api`, `cb-supervisor/api` and the server's
own.

```bash
dc exec -T db psql -U cb -d claude_board -c "select application_name, client_addr, count(*) from pg_stat_activity where datname = 'claude_board' group by 1, 2 order by 1"
```

A name like `cb/<version>`, `cb-relay/<version>`, `cb-runner/<version>` or `cb-supervisor/<version>` from another
address is a worker still connected: find it before you go on.

**2. Take the database address off every worker.** The PC's `.env` `DATABASE_URL`, the Mac's `CB_DATABASE_URL` (its
shell profile), and any other copy. Move the Telegram bot token off the PC. Delete the PC's old local cluster, the
`.pgdata` folder **of the main checkout only**, and only after you have looked at what it is: a worktree's own `.pgdata`
is its test cluster. Restart relays, the runner and the supervisor, then `cb key check` and step 1 again, and check
each seat's pane name against its machine key once more ("Before the day"): re-bind any that differs.

**3. Close the database's port.** The cut-over commit removes the two `ports:` lines under `db:` in
`deploy/compose.yml`; then `dc up -d db`. `docker port $(dc ps -q db)` must print nothing. Backups and `dc exec db psql`
do not use the port.

**4. New database password.** Type it at the prompt, so it lands in no shell history:

```bash
dc exec db psql -U cb -d claude_board -c '\password cb'
```

Put the same value in `CB_PG_PASSWORD` in `deploy/.env`, then `dc up -d`. `curl -s localhost:4747/healthz` is ok again.
Use letters and digits only: the value goes into a database address.

**5. Audit the database (ruling D4).** The password was a superuser's, and workers held it. `db/audit.ts` reads only. It
compares every database with a clean cluster of the same image and release, lists what no board needs (extra roles,
event triggers, other extensions, settings that run commands, `ALTER SYSTEM`, access without a password, functions that
name `COPY ... PROGRAM`), and tells the board's own rows as counts and ids. It prints names of database objects, counts
and ids, no values, so you may put the output on a card; read names in it as untrusted text.

```bash
cd /opt/claude-board/deploy
REFPW=$(openssl rand -hex 24)                      # for the throwaway reference only
REF="postgres://cb:$REFPW@cb-audit-ref:5432/claude_board"
docker run -d --name cb-audit-ref --network claude-board_default -e POSTGRES_USER=cb -e POSTGRES_PASSWORD="$REFPW" \
  -e POSTGRES_DB=claude_board "$(docker inspect --format '{{.Image}}' $(dc ps -q db))"
until docker exec cb-audit-ref pg_isready -U cb -d claude_board; do sleep 2; done
dc exec -T -e CB_DATABASE_URL="$REF" board node db/setup.ts      # the release's schema on the clean cluster
dc exec -T -e CB_AUDIT_REFERENCE_URL="$REF" board node db/audit.ts | tee ~/cutover-audit.txt
docker rm -f -v cb-audit-ref; unset REFPW REF
```

It ends `0 things to look at.` (exit 0) or lists lines starting `LOOK:` (exit 1); exit 2 means it did not finish, which
is not a pass. A board upgraded many times can show leftovers of older releases, such as an extra column or index:
explain each from the history (`git log -S '<name>' -- db/schema.sql`). Read the other lines too: send each message
typed into seats as your own words, each rule or ruling under your authority, each squad's protected branches and each
differing role text past your own memory of it.

SQL cannot show a command that already ran through `COPY ... PROGRAM`, or files changed beside the catalogs, so look at
the database container as well:

```bash
docker diff "$(dc ps -q db)"     # files changed outside the data volume: expect only /run, /var/run/postgresql, /tmp
docker top "$(dc ps -q db)"      # processes: only postgres
```

**Anything you cannot explain: restore into a clean database.** Not a normal [restore](#restore): that brings back every
function and trigger in the dump. Carry the **rows only** into a new cluster that this release has set up
(`pg_dump --data-only --schema=cb`, loaded with `session_replication_role = replica`), then review the rows that grant
power (users, sign-ins, squads, role texts, settings, memory) before the board starts on it. **This path has not been
rehearsed:** do it on a scratch cluster first, with someone watching the live one stays untouched.

**6. End every sign-in and expire every password (rulings D5 and Q3244).** Workers could read the database: sign-in
values were plain text in it before #4868 (backups from then still hold them), and password hashes were readable too.
Check first that **every admin has a password** (the audit says when one has none; set it as in [Users](#users)): an
admin signs in by password only, so without one nobody gets back in. One command ends every signed-in browser and every
member's link, clears any plain value left and marks every password expired. It refuses while an admin has no password,
and answers how many browsers, links and passwords it ended. The restart closes the pages still open:

```bash
dc exec -T db psql -U cb -d claude_board -c "select cb._cutover_end_sign_ins()"
dc restart board
```

**Sign in and set your new password straight away, and have each admin do the same.** An expired password opens
nothing but the change to a new one, which must differ and ends every other sign-in of that name. Until the change,
whoever knows the old password can be the one to make it. So if an admin's old password no longer works and they did
not change it, treat the account as taken: reset it from the shell ([Users](#users)) and read the board's history for
what was done under that name. Setting a password from the shell, or for someone on the Users page, also ends the
expiry: make it one never used before.

Then for each member: Users, **New link**, and send it (it is shown once). One who had a password is asked for the old
one and a new one; if they have forgotten it, set one for them on the Users page. **A restore of a backup from before
this step brings the old sign-ins and passwords back:** run both commands again after any such restore. Otherwise run
it once. **A second run ends every sign-in made since the first, and expires every password set since:** those people
must choose another one. It counts only the passwords it newly expires.

**7. New keys and a new bot token.** Revoke every worker key and issue new ones (`cb key install <kind>` on each
machine, then `cb key check`), and rotate the Telegram bot token ([Secrets](#secrets)).

**Rolling back.** Steps 2 and 3 can be undone with the new password. To send a machine, or its runner, back to the
database before step 3: remove `CB_BOARD_URL`, or start it with `CB_DATABASE_URL` set. **Removing only a key does
not:** with a board address and no key it refuses to start. Steps 4 to 7 are not meant to be undone. **Rolling the
code back after step 6 opens the expired passwords again:** an older server does not look at the expiry, so the old
passwords, and any browser signed in with one since, get the whole of their account. If you must, first set a new
password for everyone whose password is still expired (that also signs their browsers out; the first query names them):

```bash
dc exec -T db psql -U cb -d claude_board -c "select name from cb.users where password_expired order by name"
```

## Disk and housekeeping

```bash
docker system df                 # images, volumes
docker image prune -f            # old board images after upgrades
dc exec db psql -U cb -d claude_board -c "select pg_size_pretty(pg_database_size('claude_board'))"
```

The board is small (tens of MB). Postgres vacuums itself. A Postgres major version upgrade (16 to 17) is a dump,
a new volume and a restore, never just a new image tag.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Every POST says "cross-site request refused" | the proxy rewrites `Host`, or the board is served on a port other than 443 (NPM drops the port from `Host`) | serve on 443; pass the public Host through |
| The public URL says 502 Bad Gateway | the board is down, or not on NPM's network | `dc ps`; `docker network inspect nginx-proxy-manager_default` lists `claude-board-board-1`; `dc up -d board` |
| Pages load but nothing updates live | a proxy buffering the event stream | the board sends `X-Accel-Buffering: no`; another proxy: turn its buffering off for `/api/stream` |
| Signed in, but sent back to the login page | the cookie isn't kept: https page with a non-Secure cookie blocked, or a proxy dropping `Set-Cookie` | check `X-Forwarded-Proto: https` reaches the board |
| "That name and password don't match" for the right password | 5 failures from that address in 2 minutes, or no password set | wait 2 minutes or `dc restart board`; set a password from the shell |
| `healthz` 503, board logs `ECONNREFUSED db` | Postgres is down or still starting | `dc ps`, `dc logs db` |
| db won't start: "cannot assign requested address" | Tailscale wasn't up when Docker started, so `CB_PG_BIND` doesn't exist yet | `sudo systemctl enable tailscaled`; `dc up -d db` |
| A worker's `cb` says "board unreachable at 100.x.y.z" | the VPS, Tailscale or Postgres is down, or the URL/password is wrong | `tailscale ping vps2`; `dc ps`; check the worker's URL |
| The worker API answers 401 "unknown or revoked worker key" | a mistyped or revoked key | `cb.keys_list()` (Worker keys): issue a new one |
| The worker API answers 429 "too many requests with this key" or "in flight" or "open streams" | one key made over 3600 requests in a minute, or holds too much at once ([README.md](README.md#security-in-one-place)) | the log names the key id; find what loops, or raise `CB_API_RATE` |
| The worker API answers 429 "too many failed sign-ins from this address" | something there keeps sending a revoked or mistyped key, so a newly installed one is not looked up | stop it (the log's 401 lines name the key id); it clears within a minute |
| The worker API answers 413 to `cb ask` with pictures | over 16 MB for the request | fewer or smaller pictures |
| `cb runner` exits: "this machine's runner key is ... and this runner is ..." | the installed key was issued for another runner name or kind | issue one for this runner's name and install it ([the runner on the worker API](#the-job-runner-on-the-worker-api-3222)) |
| The runner's pane says "the board's notice stream has not opened"; jobs start up to 30 s late | the proxy fails or buffers `/w/v1/events` while calls work | let it pass that path unbuffered ([deploy.md](deploy.md)); no restart |
| A relay's log says "the board's notice stream has not opened"; messages arrive up to 30 s late | the same | the same |
| A relay's log says "nothing pushed: this pane is bound as ..." | on the worker API, a name that is not `<name>@<this machine>` | bind the pane again: `cb iam <name>@<machine> --takeover` |
| A relay's log says "not started: CB_BOARD_URL is set but this machine has no machine key" | a board address, no key | install the machine key ([the relay on the worker API](#the-seat-relay-on-the-worker-api-3222)), then `cb relay --restart` or start the session again |
| The runner's pane repeats "the board refused the notice stream" or "claim failed: the board refused this machine's key" | its key was revoked or mistyped | install a live one; no restart |
| A worker's `cb` errors "function cb.x(...) does not exist" | the worker's code is older or newer than the VPS's schema | update the worker's checkout (Upgrade) |
| No Telegram pushes | no token, or another server polls with it (409 in the logs) | `TELEGRAM_BOT_TOKEN` in `.env`; stop the other server |
| Log: "another board server polls Telegram and GitHub" | a second server (the PC's?) holds the poller lock | stop it; this one takes over within a minute |
| GitHub watch silent | gh signed out, or its token expired or was revoked | `dc exec board gh auth status`; `dc exec board cb github` shows the last error; log in again |
| The board or db restarted on its own at night | Watchtower, if the opt-out label was lost | `docker inspect -f '{{.Config.Labels}}' claude-board-board-1` shows `watchtower.enable:false` |
| Every `gh pr view` (and other pull-request calls) in a seat prints an 8-line `hint: ... gh event listen ...` | gh itself (seen from 2.106): it prints the hint on stderr when it sees an AI agent in the environment (`CLAUDECODE`, `AI_AGENT`, `CODEX_CI`, `OPENCODE`, `GEMINI_CLI`). No gh config key or `GH_*` variable turns it off | scripts that match gh's text read stdout only; to silence it on a machine, use [the gh wrapper](#gh-agent-hint-wrapper-6653) |

### gh agent-hint wrapper (#6653)

A machine-wide switch, applied on one worker so far. Changing a machine's gh is the owner's or a lead's call. Put a wrapper ahead of the real gh in `PATH` that runs it with the agent variables unset. Every agent and non-interactive shell gets it, and the guard still reads the command as `gh`:

```sh
mkdir -p ~/.local/lib/gh-real && mv ~/.local/bin/gh ~/.local/lib/gh-real/gh
cat > ~/.local/bin/gh <<'EOF'
#!/bin/sh
# #6653: gh 2.106+ prints an agent hint on stderr when it sees these; the board's seats do not need it
unset CLAUDECODE AI_AGENT CODEX_CI OPENCODE GEMINI_CLI
exec "$HOME/.local/lib/gh-real/gh" "$@"
EOF
chmod +x ~/.local/bin/gh
```

- **Check:** `gh --version` shows the real version. A pull-request call made with `CLAUDECODE=1` set prints no hint.
- **Undo:** `mv ~/.local/lib/gh-real/gh ~/.local/bin/gh`.
- **Upgrades:** a gh upgrade that installs into `~/.local/bin` overwrites the wrapper, so apply it again. If gh lives elsewhere (`/usr/bin/gh`), put the wrapper in a folder that comes before it in `PATH` and point `exec` at the real path.

## PC job runner

While the runner is live, squad seats run their heavy checks (type checks, test suites, builds, DB tests) on the PC:
they queue them with `cb run` and get the result as a message. One runner serves all projects. Live: not paused or
draining, and a beat in the last 90 s (`cb jobs` says it on its first line). The board queues nothing when no live
runner offers the recipe, or for a session whose role the project's squad does not list (the lead and an architect of the project always count, #6674; Ahmed's
"Run again" needs no seat): that session runs the check itself, in its own worktree (own `CB_TEST_DB`,
`--test-concurrency=1`).

The board never queues the same check twice (#6802): `cb.job_add` returns the job already waiting or running with the same
project, repo, recipe, sha, parameters and train (any requester), or one that passed at that sha in the last 3 hours,
and adds the caller to its `followers` (told its end). A pin (`--runner`) asks for that machine, with its own
`runner.json` and OS: a pinned caller is served only by a job waiting with the same pin, or running on or passed by
that runner; an unpinned caller takes any. A `--pr` or `--train` job is reused only while it waits, and a plain PR
caller never follows a `--fresh` one; failed and cancelled jobs never are; `--fresh` always queues a new run. A job
that ends between the read and the follower write (`job_finish` takes no queue lock) is never followed: a pass still
serves, else a new job is queued.

A waiting job's pin is cleared or changed in place with `cb job move <id> --unpin` or `--runner <machine>` (#6712;
`cb.job_pin`): the job keeps its place. The requester, the project's lead or an architect, or Ahmed; the new pin passes
the rule the queue applies (a live runner that offers the recipe with these parameters), and unpinning needs a live
runner that takes the job. A running or ended job is refused, and so is a job another seat follows (#6802: it asked
for that runner too); the follow and the change take the same queue lock.

Set up, once, on the PC:

1. Copy `docs/ops/runner.example.json` to `~/.claude-board/runner.json` (or point `CB_RUNNER_CONFIG` at it). Set
   `log.host` to the PC's Tailscale address and `log.port` to a free port (the example's are placeholders), list the
   Tailscale addresses that may read logs in `log.peers`: the PC's own address (`cb job log` on the PC connects to it) and the MacBook's, and each project's `git` URL, `base` folder
   and recipes. Logs live in `~/.claude-board/runner/logs` (override with `CB_RUNNER_HOME`), kept 7 days.
2. Start `cb runner` in a herdr pane on the PC and leave it. It connects to the board, publishes its recipes
   (`cb jobs` shows them) and serves job logs. `itest` and `kbtest` need Docker running.
   - Docker down (#6745): before a claim that may take a DB job, the runner asks the engine (`docker version`; the answer is kept 10 s,
     so a busy queue costs no probe per claim). While Docker does not answer it claims only non-DB jobs, says
     `DB lanes paused: Docker is not running` once in its pane, marks the runner on the board (`cb.runner_docker`, shown
     on the Runners page and as the reason a waiting DB job waits), and asks Docker again after 5, 10, 20 and 40 s, then
     every 60 s; a timer wakes a claim then, so queued DB jobs start without waiting for a notice. When Docker answers it
     says `Docker answers again` and clears the mark. A DB job that finds Docker down itself (the check before its
     recipe, or a failed step after which `docker info` fails) is handed back to the queue (`cb.job_requeue`, the same
     cap of 3 as a taken lane port) and closes the gate at once. One the board does not take back ends
     `error: Docker is not running on the runner machine. Start Docker there, then run the job again`. A restart clears
     the mark (`runner_hello`) and asks Docker before its first DB claim.
   - Ahmed's slot and lane numbers on the board's Runners page (#4527) win over these two when set: the runner reads
     them at start (a higher number takes the next restart, and a new slot's first job clones fresh; a lower one applies
     at the next claim; slots 1-64, lanes 1-64 and never above the slots). Clearing them there falls back to this file. A setting this file cannot
     take (more lanes than its `laneEnv` allows) keeps the file's counts; the runner's pane logs why and the page shows
     that it was refused. A board older than the runner has no setting: the runner runs this file's counts.
   - `slots` (1-10) is how many jobs run at once; `dbLanes` (1-64, default 1, at most `slots`) is how many of them may
     be DB jobs. Each DB job holds a lane, and `{lane}` in its recipe's env values becomes that lane's number, so every
     lane gets its own test stack: `"TEST_STACK_PROJECT": "cb-runner-it-{lane}"`. Write a port as `{lane+N}`, N plus
     the lane (#6424): `"TEST_STACK_PG_PORT": "{lane+25440}"` gives lanes 1-16 the ports 25441-25456. A port glued as
     `"2544{lane}"` works for lanes 1-9 only (lane 10 makes it 254410), and the runner refuses it past 9 lanes. The
     runner checks every lane at start: each port 1-65535, no two lanes or two values on one port, and on Windows none
     in 15435-16453 (the test clusters of other worktrees, `db/pg.ts`). A setting from the board that fails this keeps
     runner.json's counts. On Windows it also reads the excluded port ranges (`netsh int ipv4 show excludedportrange
     protocol=tcp`) once at start and gives no job to a lane with a port in one, saying so in its pane. Keep lane ports
     off the old single-stack ports (55432, 56379, 59000) and any stack you start by hand.
   - `minFreeMb` (#6673; whole MB, 0-1048576) is the free memory a DB job's stack needs to start. Below it the runner
     claims no DB job (plain jobs go on), so another runner takes them; `cb jobs` names it on the runner line ("no DB
     job starts there: 9.6 GB of memory free, it keeps 16 GB free") and the Runners page on its waiting DB jobs. Absent:
     16384 (16 GB), or a quarter of the machine's memory when that is less; 0 turns the check off; a runner with no DB
     recipe never checks. While the check is on, a claim round takes one DB job at most, and memory is read again in each
     DB job's stack turn, as jobs claimed together all saw the same number: under the minimum there, the job goes back to
     the queue for another runner (its lane is not set aside). Such a hand-back is not one of the job's 3 hand-backs, so
     low memory never ends a job as an error. Once DB jobs are held, they start again only 1 GB over the minimum, so memory
     sitting at it does not start and hand back a job every round. A DB job that has waited 30 minutes while its runner
     held DB jobs that long, with no other live runner for it, tells its requester once. Free memory is the OS's own measure:
     MemAvailable on Linux, the total less Activity Monitor's used memory on macOS (`vm_stat`), the available physical
     memory on Windows. Containers' memory is already counted there (on Windows and macOS, Docker Desktop's VM holds it),
     but a Docker Desktop VM's own memory limit is a separate ceiling the runner does not read. Add the key only once the
     runner and the supervisor run code that knows it: older code refuses an unknown key in runner.json.
   - Keep lane ports below 32768 (#4417). Docker Desktop binds a published port inside its Linux VM, where 32768-60999
     is the range the kernel hands to outgoing connections, so a fixed port in it is sometimes held by a connection at
     the moment a lane's `up` binds it: `failed to bind host port 0.0.0.0:<port>/tcp: address already in use`, and the
     job fails in seconds. A Windows port reservation (`netsh ... add excludedportrange`) reaches that VM only when
     Docker Desktop starts (it copies them to the VM's reserved ports then), so one added later protects nothing there
     until Docker Desktop restarts. Check the VM's view with
     `docker run --rm --network host redis:7 cat /proc/sys/net/ipv4/ip_local_port_range /proc/sys/net/ipv4/ip_local_reserved_ports`.
   - With `dbLanes` above 1, `laneEnv` names those env values. Every DB recipe must set each of them with `{lane}`.
     Recipes may write them differently (#6883: a long-lived template-database lane beside the per-job compose lanes),
     but every value must be its own: a stack name or host port may come from one lane number only (two recipes writing
     the same value for the same lane is fine: one job holds a lane), and a host port is never two values' or two
     lanes'. A template lane keeps its ports while another recipe's job runs in the same lane number, so write
     different ports for it. A lane whose port any DB recipe cannot bind (a Windows excluded port range) is set aside
     for all of them. The runner refuses to start otherwise, naming both values.
   - A DB recipe's first step brings its test stack up (#4710). The runner starts its stacks 30 s apart (the board's
     `cb.runners.stack_gap_set`, 0-300 s, read at the runner's start; no page control yet), because Postgres containers
     that initialise together miss compose's health deadline (27 Nov: 9 lanes claimed at once after a restart all died
     `container ... is unhealthy`). The wait comes before the job's timeout starts. When that first step still fails on
     `container <name> is unhealthy`, the runner runs the recipe's `finally` steps (the stack's `down`), waits its turn
     and runs the step once more; the job's summary then starts with "The test stack was slow to start and was retried
     once." Any other failure is never run again.
   - Switching on lanes: stop the runner, remove the stack left from before (`docker compose -p cb-runner-it down -v`),
     then start it. A stopped runner's `finally` steps do not run, so that stack stays up until removed.
   - A `guards` recipe can also run the repo's script tests on every job with the pre-push hook's own command
     (`pnpm exec lefthook run pre-push --commands <command> --no-tty`): the commit's own `lefthook.yml` decides which
     files run, so no file list is copied into runner.json.
   - Placeholders in `steps`, `finally` and `cwd` are written `{name}` (declared in `params`; at most one per step
     argument). Write `{{` and `}}` for literal braces (inline JS, JSON: `fs.rmSync('dist', {{force:true}})`), so
     misspelled parameter names are still refused at start (#3773).
   - A DB recipe whose tests start Postgres on the PC (this repo's own `test` recipe) gets a cluster per slot: every job
     has `CB_RUNNER_JOB=1`, so `db/pg.ts` treats the slot like a worktree (own port, `.pgdata` in the slot), and a
     `finally` step `node db/setup.ts --test --stop` stops it. A cluster left running anyway (a runner crash, a commit
     older than #4756) is stopped before the slot's next `git clean`, which cannot delete its open log; only a postmaster
     whose command line names that slot's `.pgdata` is stopped.
   - A test job that ran nothing ends failed (#6697), with exit 0 or the tool's own code (vitest without
     `passWithNoTests` exits 1 when it finds no file): every test skipped (a DB test that skips without
     `DATABASE_URL`), no test file found (vitest's `passWithNoTests`, jest's `--passWithNoTests`), or no test at all.
     The summary starts `nothing ran: all <n> skipped (...)`, `nothing ran: no test file was found (...)` or
     `nothing ran: no test ran.`, then the counts. The runner reads counts from node:test, vitest and jest output; a
     recipe whose output holds no counts (lint, build) is not judged. A recipe that may rightly skip everything (a smoke
     that skips off its platform) sets `"passIfNothingRan": true`.
     Counts add up across every block in the output (each vitest or jest run, each node:test block; #6730), so a run where one
     package passed and another skipped everything is not "nothing ran". The Runners page labels a failed job's diagnostic
     when the runner records its origin. Older summaries and a command's own text stay labeled as job output.
   - Skipped cases among ones that ran (#6588): a recipe's `"skips"` says what they do. `"pass"` (the default) passes as
     before; `"warn"` passes with the summary starting `PASSED WITH <n> SKIPPED.`; `"fail"` ends the job failed with exit 0,
     `<n> cases skipped: run them under a recipe that provides what they need (a database: itest).` A test recipe with no
     database, over files whose DB cases skip without one, should say `"fail"` or `"warn"`.
   - A DB job waits its turn (the stack gap) before its first step, so this runner's test stacks do not start together.
     A DB recipe whose first step only reuses its lane's running stack (and, say, clones a template database) may name a
     check, `"stackRunning": ["node", "scripts/lane-up.mjs", "--check"]`, run with the job's environment (the lane's
     `laneEnv` values filled in): when it exits 0 the job skips the gap and says so in its log; otherwise, or with no
     check, it waits as before (#6913). The log ends its steps with `runner: step times: 1 (node) 4.2 s, 2 (pnpm) 51.0 s`.
3. After any change to `cli/recipes.ts` or `runner.json`, restart BOTH `cb runner` and `cb supervise start`: the supervisor
   validates runner.json with the code it loaded at start.
   Restart the runner by draining it, not by stopping it: `cb runner --drain` (the lead or the owner; it refuses any other seat, and says
   `no runner runs here` when nothing answers on the log port) stops it taking jobs, lets the running ones finish and report, then it exits;
   start it again with `cb runner`. Ctrl+C in its pane drains the same way (a second one stops the running jobs now). A plain kill, or
   the second Ctrl+C, ends the running jobs `error: runner restarted`: the requester is told, queued jobs go on.
4. runner.json must follow a project merge (`cb.project_alias`): rename that project's key to the target and restart
   `cb runner` straight after. The merge moves the jobs and the published recipes on the board, but until then the
   runner has no config for the new name (a claimed job ends `error: bad job row`), and a restart under the old name
   publishes the old name again (the moved jobs stay queued).
5. runner.json takes a project's shape from its squad file: a squad with a `repos` key (even one repo) needs that
   project's runner.json entry under `repos` with the same names. A one-entry `repos` squad's home is not `main`, so
   its sessions start with `--repo <name>` and `cb run` defaults to that name; a flat entry offers only `main` and
   every `cb run` is refused.
6. Switching a project from flat to `repos`:
   - runner.json and the squad file switch together; until both list the same repos, `cb run` is refused.
   - Slot clones are named `<project>-<slot>` for `main` and `<project>-<repo>-<slot>` for any other repo (`iris-1`
     becomes `iris-<repo>-1`). The old `<project>-<slot>` folders under `base` and their files in
     `~/.claude-board/runner/state` are orphaned: delete them by hand. The first job in each slot clones and installs again.
     The clone comes from the runner's cache of that project and repo (`state/<project>.cache` or `<project>-<repo>.cache`, a bare
     clone made once from origin while other new slots wait, #6186), not from origin: a runner that starts many fresh slots
     makes one network clone. Delete a cache to have it made again; a moved origin in runner.json does that by itself.
     The cache clone has its own limit of 60 minutes (`CACHE_CLONE_MS`). A clone that runs past it is stopped and removed, and
     every slot waiting on it ends `error: could not fetch from origin` (the job log says `the cache clone was stopped at its
     limit of 60 min`). A failed cache clone is not tried again for 3 minutes (the window is measured on a monotonic clock): jobs
     that start in it end the same way at once, with `the cache clone failed <n> s ago (stopped at its limit of 60 min)`, instead
     of each starting a clone of its own. A clone git finishes just as the limit fires is discarded too, and so is held against
     the next 3 minutes: safe, and rare. A repo that cannot be cloned in an hour needs a faster route to origin, not a longer limit.
   - Jobs still queued as `main` at the switch are never claimed by the new runner: cancel them (`cb job cancel <id>`)
     and queue them again.

### The job runner on the worker API (#3222)

The runner picks its way to the board at each start (`cli/transport.ts`): `CB_DATABASE_URL` in its environment, the
database; else `CB_BOARD_URL` (environment or `.env`), the worker API with this machine's runner key; else `.env`'s
`DATABASE_URL`. On the API it opens no database connection, follows the `cb_jobs` stream instead of `LISTEN`, and its
start line ends `on the worker API`. A job's environment gets neither address nor key. (A job runs as the runner's own
user, so it could read the key file, as it can read `.env`.)

1. Issue its key ([Worker keys](#worker-keys-3222)): kind `runner`, with the name `runner.json` gives the runner
   (`name`, else the machine's). A key for any other name stops the runner at its start, and the message says so.
2. On the runner's machine, pipe it into `cb key install runner` with `CB_BOARD_URL` set, in `.env` or for that one
   command (the key is stored for that board); `cb key check runner`, with the same address, names the runner.
3. Set `CB_BOARD_URL` and restart `cb runner`. **In `.env` it moves every `cb` on that checkout**, not only the runner,
   and each kind then needs its own key: install the machine key first. A variable set only in one pane is lost when the
   supervisor restarts the runner in a new tab.

To go back, remove `CB_BOARD_URL`, or start the runner with `CB_DATABASE_URL` set. Removing only the key does not: a
runner with a board address and no key refuses to start. To replace a key, install the new one, then revoke the old: no
restart (the file is read for every request; a refused stream is tried again every 30 s).

What each result means:

| Result | Meaning | Do |
|---|---|---|
| `error: push it first` | the commit is not on origin | push the branch, queue again |
| `error: not on a branch of origin` | the commit is only on a tag, a PR ref or nowhere | push it on a branch |
| `error: timed out after <N> min` | the recipe's timeout hit; the process tree was killed | read `cb job log <id>`; raise `timeout` only if the work is real |
| `error: Docker is not running` | a DB recipe, no Docker on the PC | start Docker Desktop, queue again |
| `error: runner restarted` | the runner stopped mid-job | queue again |
| `error: could not start <cmd>` | the program is missing or is a `.cmd` file | fix `runner.json` or the PC's PATH |
| `error: bad parameter <name>: <value> does not match <pattern>` (or `is not a plain path ...`) | the runner's own check refused a value, and says what it expects. `cb run` / job_add say the same at submit time (`takes these parameters (<name>: <value> does not match <pattern>)`) now that runners publish their patterns | fix the value to fit the pattern; if it looks right, the recipe's pattern is too tight |
| `error: not in the repo at <sha>: <paths>` | a path parameter (`files`, or one with `"paths": true`) is no file or folder tracked at that commit, read from the recipe's folder or from a package folder under it (one with a tracked `package.json`, where `pnpm --filter … exec` runs the tool), never as the tail of a deeper path (#4338) | fix the name; a path from the repo root that starts with the recipe's folder is taken too. It proves the names are real. A `node --test` recipe is fully covered when its names are paths from its folder: one whose folder holds packages could pass a package-relative name that `node --test` then drops, so give it its own `cwd`. vitest filters by substring, so it may run more. `"paths": false` on a parameter turns the check off |
| `error: could not fetch from origin` | no network, or no access to the repo; or the cache clone ran past its 60-minute limit (the job log then says `the cache clone was stopped at its limit of 60 min`) | check git credentials on the PC; for the limit see the cache note under the repos list above |
| `error: bad job row` | the job row is malformed | `cb job show <id>`; report it |
| `error: runner fault: see cb job log <id>` | the runner itself failed | read the log, then the runner's pane |
| `nothing ran: <why>. <summary>` | the command exited 0 but every test skipped, no test file was found, or no test ran | the file list or app is wrong, or the tests need a database or a setting the recipe does not give (use the project's DB recipe) |
| `step <n> of <m> (<program>) exited <code>, but no test failed. Its last lines: ...` | the step's test counts show no failure, yet it exited non-zero (a crash after the run, a hook runner's own failure); the lines are that step's last output (stdout and stderr share the log) | read them, then `cb job log <id>`; queue again if it looks like a flake |
| `summary withheld: see cb job log <id>` | the output looked sensitive, so none of it went to the board | read the log from the PC or the MacBook |

### The seat relay on the worker API (#3222)

Each relay picks its way to the board as the runner does (`CB_DATABASE_URL` in its environment, else `CB_BOARD_URL`,
else `.env`'s `DATABASE_URL`), with the **machine** key. A relay inherits the environment of the session that started
it, so a session with `CB_DATABASE_URL` set keeps its relay on the database. On the API it opens no database
connection and its log's start line ends `on the worker API`.

1. Check the names the machine's panes are bound as (`cb sessions`): each must be `<name>@<machine>`, the machine
   written exactly as the key has it (lower case). Over the API the key takes nothing written for another name. Such a
   pane still gets messages and card events, but once an answer, an ask or a card offer waits for it, nothing more is
   pushed, and its relay's log says `nothing pushed: this pane is bound as ...`: bind it again with `cb iam <name>@<machine> --takeover`.
2. Issue the machine's key (kind `machine`) and pipe it into `cb key install machine` with `CB_BOARD_URL` set for that
   one command (the key is stored for that board); `cb key check machine`, with the same address, names it.
3. Only then set `CB_BOARD_URL` for good (in `.env`, or in what starts the sessions).

A running relay looks every 2 s and restarts itself when the choice changes to another one that works: `.env` gains or
loses `CB_BOARD_URL`, or the key file appears for an address already set. A choice that does not work (an address with
no key, the key file removed) leaves a running relay as it is, after a code update too (its log says
`not restarting:`, and it runs the old code until the choice works). A relay that **starts** with such a choice (a new
session, `cb relay --restart`) exits and its log says `not started:`: that seat then gets nothing pushed, so install
the key before the address. A replaced key needs no restart.

**One key per machine, shared by all its seats.** The limits are per key ([README.md](README.md#security-in-one-place)):
3600 requests a minute and 8 calls at once. Every relay reads its inbox after each board change, so a machine with many
seats can reach both. #6669: about 40 seats on dev-vps filled the old 1200 a minute (their commands alone made 180-290 calls
a minute, and each relay reads up to about 60 times a minute under steady change), so the default is 3600, which fits about
40 busy seats. A 429 says when to come back (Retry-After): a relay waits that plus a random spread of up to half of it
again and 1 s, so a machine's relays refused together do not return together, and its log says `board busy (429 ...)`,
not `check failed`. A refused read is tried again within 10 s, then read again when the 429 said (else within 30 s), so a
refused read makes messages late. It sends a refused delivery mark again for up to 75 s, past the per-minute window; a mark
still refused then has the same lines pushed again. What the load test measured, and what it did not, is in the
[cut-over](#cut-over-workers-off-the-database-3222-s7), "Before the day". If the board's log shows many 429s for a
machine key, raise `CB_API_RATE` (it moves the per-minute limit only).

## Supervisor

`cb supervise` keeps each supervised project's squad sessions in line with its queues, and restarts the PC runner
when it stops. Card #3601; design: `docs/superpowers/specs/2026-11-23-supervisor-design.md`.

It reaches the board as every worker does: with `CB_BOARD_URL` set, through the worker API with this machine's
**supervisor key** (`cb key install supervisor`, then `cb key check supervisor`; see
[the cut-over](#cut-over-workers-off-the-database-3222-s7) for the command). With that address and no supervisor key, or
another kind of key in its place, it says so and exits. The board serves a supervisor key from the release that carries
this paragraph (#4958): **upgrade the board before you start the supervisor on a key.**

Start it by hand on the PC, in a herdr tab named `supervisor`, and leave it: `cb supervise start`. After any change to
`cli/recipes.ts` or `runner.json`, restart BOTH `cb runner` (`cb runner --drain` first, so no job is cut) and `cb supervise start` (it validates runner.json with the code
it loaded at start). Only one runs at a time,
on any machine: it holds the supervisor lease on the board (`cb.leases`, #3222 S5), taken for 180 s and renewed every
30 s. A second says `another supervisor is running`, who holds the lease and for how long, and exits. Stopping it
(Ctrl-C, closing its pane) gives the lease back (it runs out at once); one killed outright leaves it to run out, at most 180 s. The board
saying the lease is another's ends the process. A board that does not answer does not: it keeps trying, and after
150 s without a renewal the running tick stops. The renewal runs on its own thread, so a long seat start does not
stop it. A supervisor that is hung (no tick and no `herdr` call for about 25 minutes) is not renewed: its lease runs
out, at most 180 s later, and another can start. Once the lease is another's, or has not been renewed for 150 s, it
makes no further `herdr` call, also in the middle of a seat start (a call already running is not cut off); a
half-started seat's pane can be left open. **At the upgrade that brings the lease, stop the old supervisor before
you start the new one:** an older one holds a database lock the new one does not look at, so both would run.
Check the plan first with `cb supervise --dry-run` (prints `would start ...`, `would close ...`, acts on nothing, takes
no lease); `cb supervise --once` acts once and exits. Its log is `~/.claude-board/supervisor/<date>.log` (override the folder with
`CB_SUPERVISOR_HOME`), one file a day, kept 7 days. Every start, close, restore and runner start is also a board event by actor
`supervisor` (session names, roles and counts only).

Nothing starts it again after its machine restarts. While none runs and an enabled project has a squad, the board says so where leads
read (#6704, `cb.supervisor_down`): the first line of `cb sessions`, and of `cb pending` for a lead or the owner,
reads `⚠ supervisor not running since HH:MMZ (how long; last run: <holder>)` (or that it never ran on this board),
and the digest whose window the outage began in says it once, at the top (after any P0 line), as urgent (a relay never holds it). The board says nothing in the first 90 seconds after it starts (a supervisor renews its lease then), or in the first 10 minutes when no supervisor has ever run on it (a fresh deploy). The time is when its lease
ran out or was given back: a stop now keeps the lease row, run out, under a token nobody holds.

A project is supervised when its squad file says `"supervise": true` (`cb squad set`), with or without a pipeline.
**One supervisor serves every project**, so starting it acts on all of them: it prints `acts on: a, b (winding down)`
at its first tick and whenever that list changes, and each project's settings page shows the same list. Waiting work is
counted by stage, so a project **with no pipeline** gets no seat started for its cards, and an idle seat the squad file
names stays open (nothing would start it again); restores, closing idle seats the squad no longer names, restarts on a
new setting and wind-down work the same. The squad `count` per role is the most the supervisor keeps up. Every 60 s it:

- restores a squad session that is down but holds open cards, under the same name with `cb resume` (at most once
  per 30 minutes per name; a restore that failed to start is tried again after 10 minutes; down again within 30
  minutes of a restore that started: a `down_again` event, and no automatic restore until the name binds again:
  restore it by hand; with no pipeline there is no digest, so the supervisor messages the live lead once);
- starts sessions for waiting cards, like `cb squad up` (names, models, permission files), at most 3 a tick, 8 on
  the Mac in all; a name that failed to start waits 10 minutes;
- closes a squad session idle 20 minutes that holds nothing (no card, question, job or open dashboard ask), that herdr
  shows ready for input (`idle`, or `done` for a pane nobody looked at), when its role has no waiting work (pipeline only): it marks
  it closing, finds its pane, checks again (board and herdr), sends `/exit`, then closes the pane (not gone in 60 s: the pane stays and the mark lapses in 5 minutes);
- treats a seat an earlier saved version of the squad file generated but this one does not (the role moved machine,
  its count went down, the role or repo left; read from the last 20 `squad updated` events) as leaving (#3770): it
  counts toward no role's slots and cancels no waiting work, so the new seats start; once idle as above it is closed
  even while its role has waiting work, at most 2 a tick. A hand-started name no saved version generated (`foo@m`, an
  extra `<project>-B5@m` past any count) is never leaving. Busy (holding a card, question, job or ask, or mid-turn), down
  holding cards, or on a machine that is not one of the squad's, it is kept and said in its log once per reason
  (`--dry-run`: `would keep ... open`): a person hands its work over or closes it. A squad file with no seats besides
  the lead closes none of them (likely a bad save): every leaving seat is only listed. Only the closing mark of a close
  under way keeps new work off a leaving seat; until then a live one can still take a card from `cb next`;
- restarts a squad seat running another agent, model or effort than the squad file now names for it (#4332, Q2970: the
  agent and `cb iam --model` it bound with against its seat's, as the digest's wrong-model line reads them; the effort
  is the `cb iam --effort` of its first prompt, `default` for none, #4766. The effort is not read from the running
  agent, so one changed inside a session is not seen; a seat that said none is not judged, so a seat started before
  this keeps running. Every machine's board checkout must know `--effort` before a squad starts seats there: an older
  `cb` refuses the flag and the seat does not bind) once it is
  idle as above and quiet 5 minutes: it closes it as above, then starts it under the same name on the new setting, at
  most 2 a tick, each taking one of the 3 starts (waiting work starts first). Busy, it waits until idle. Never the lead,
  a hand-started name or a leaving seat; one idle 20 minutes with no waiting work is simply closed. Each restart is a
  `restart` board event (`restart <seat> (opus to sonnet)`). A setting its machine cannot start (an agent not installed,
  a model its adapter refuses) is refused once per setting per supervisor run, logged, and the seat keeps running; a
  seat restarted once for a setting is not restarted again for it until it has been seen running it (no loop when a
  model name never reads as matching);
- winds down a supervised squad whose project is disabled or archived (#4559, Q3018): it starts, restores and restarts
  nothing there. Each seat of the squad (an earlier version's too) is closed once herdr shows it ready and it has been
  quiet 10 minutes, counted from the disable at the earliest, with the cards it holds, which stay its own (Q3017); at
  most 2 a tick, logged `close <seat> (project disabled)`. A running job of its own is waited for; a queued one waits
  for Enable. Never the lead or a hand-started session, and a seat holding a card of an enabled project is kept. After
  Enable, the seats that hold cards are restored as above, whatever was restored before the disable. A squad without
  `"supervise": true` gets only the disable message;
- looks for a seat stopped by its model's quota (#4787). This one runs for **every enabled project with a squad**,
  with or without a pipeline or `"supervise": true`, since it only reads screens and tells (it still needs `cb
  supervise` running): for each seat of the squad, the lead, and any live seat bound to the project (#6689: also one a
  lead started by hand), that herdr shows
  not working (`idle`, `done`, `blocked`), it reads the last lines of its screen (`herdr pane read`) and asks the
  agent's adapter. A seat on a machine the squad file does not name is read on the herdr machine of the same name
  (`B1@devbox` on herdr `devbox`; this machine's own seats on the local herdr); a seat whose herdr agent has
  another name than the generated one (`b1`, not `b1-devbox`) is found by the board's pane for it, when herdr shows an
  agent of the seat's kind there and no other seat of the project names that pane. Such a herdr that does not answer is
  said once in the log. A quota stop is a `quota` board event (`quota <seat> (herdr pane <id>)`, also a digest line),
  with the reset the CLI printed kept as a time (`cb sessions`: `⚠ stuck (quota until ~16:20Z)`, or `quota stop`), and
  the lead is told once: again only after the seat has done something on the board, or bound anew, and stopped again.
  A stopped lead is not told: the stop is a board event, and a digest line where the project has a digest. A rate
  limit the CLI retries is ignored, and no pane text goes to the board. Unless automatic backup is on (next point),
  nothing is closed or switched. The words can also be ordinary output at the bottom of an idle screen, so look at the
  pane before acting. `--dry-run` reads the screens too and prints `would say ...`; a screen it cannot read is said
  once in its log, as one line per machine and outage (`<machine>: <seats> not checked for a quota stop (<reason>); trying again
  next tick`), and one line when a check there works again (`<machine>: seats checked for a quota stop again`). That line is only
  for a machine where no seat could be read. When another seat on the machine reads, a seat that fails keeps its own line, once
  while it lasts, with its reason (`cannot check <seat> for a quota stop: <reason>`), as does a failure after a good read;
- switches a stopped seat to its squad's backup, only where the owner turned **Automatic backup** on for the project
  (settings page, off by default: a switch can send the project's code to the backup's provider) and the squad is
  supervised, with its pipeline on or off. The words must also stand where the CLI prints its own limit message (at the start of a line, the input
  area right below, nothing the agent printed after it); elsewhere the lead is only told. A seat, never the lead, seen
  stopped like that at two checks in a row, in the same pane, with nothing done on the board in between is
  closed with its cards, which stay its own, and started under its name on the first later entry of its `fallback`
  list that this machine can start; at most 2 a tick, each taking one of the 3 starts. The lead is told at the first
  sighting what will happen, and after the switch. Each is a `switch` board event (`switch <seat> (sonnet to haiku)`).
  Only the check just before counts: a check that finds the seat working, cannot read its screen or sees anything
  else starts over, and so does a restarted supervisor, so single runs (`--once`) never switch. The `quota` note on the
  board is not one of the two. A squad saved while a switch is under way stops it: nothing is recorded or started on
  the old choice, and a seat already closed is restored on the next check.
  A stop on the backup goes to the next entry; with none left the seat stays (`no_backup`, said once). A seat herdr
  shows `blocked` that its agent adapter will not close is not switched: its log says `skip closing` each tick. If the
  start on the backup fails, the seat is restored on that backup. When the primary reported a future quota reset,
  the supervisor waits for a confirmed idle, empty backup prompt during the 24 hours after that reset. It records
  the pane before closing it so another tick can resume the same return. A supervisor pause defers the return.
  Disabling supervision or the project, changing the squad, turning off automatic backup, or clearing the backup
  with `cb squad primary <project> <seat>` stops the pending return. `cb squad up` does not apply backups;
- restarts the PC runner (herdr tab `runner`, `cb runner`) when `runner.json` exists and the runner has not beaten
  for 3 minutes, at most once per 10 minutes (first closing the runner tab it opened before, that pane only). A start that does not beat, or a log port still held by an old
  runner, is told to each supervised project's lead once an hour.
- skips a project whose squad puts its own machine (`"herdr": null`) on another machine than this one, saying so
  in its log once an hour.

It never:

- starts, closes or restores the lead (`orch@*`) or a name no version of the squad file generated (a hand-started
  session); it starts and restores only names the squad file generates now, and closes a leaving one only as above;
- answers a startup dialog (folder trust, the bypass warning): it logs `blocked` and tells the lead (the project's
  live session in the lead role; none live: the digest's blocked line) once per block, with the pane and the command to send
  the first prompt afterwards (the same when a session started but its first prompt was not sent, or may not have landed, which the lead checks in the pane before sending: #4687);
  `cb squad trust <project>`, run once by the owner on each machine (#4575), marks the squad's seat folders trusted for
  Claude, Codex and agy so that dialog never shows; `cb squad up` stops an untrusted seat before its pane (`cb help squad`);
- frees a card held by a down session, or runs anything heavy itself.

## Starting a seat (#4860)

**Seats start only through `cb squad up`** (the supervisor starts them the same way). It sets what a pane typed by hand
lacks: the seat's environment, the agent's launch arguments and, for Codex, OpenCode, agy and Pi, the prestart that starts
the relay. A Codex, OpenCode, agy or Pi session started by hand gets no relay: no message or answer reaches it, and its name
stays bound to the pane that had it before, so the board still shows the old session. The one start by hand is a lead
that `cb squad up` tells you to restart itself: use the line it prints.

`cb tick` lists such seats under **SEATS WITH NO RELAY**, and `cb sessions` puts "messages to it wait" under them: no
relay on the seat's latest binding, and either it wrote to the board in the last 30 minutes past that binding's last
relay check-in, or messages of the last 24 h wait for it. A name never bound shows while it writes and holds work. To
replace a hand-started seat, close the pane its agent runs in now (`herdr agent list` shows it; it is not the old pane
the line names), then run `cb squad up <project>` (it skips a name herdr already runs). A
seat whose relay died while it still works is named the same way: `cb relay` in its pane starts one again.

A relay that crashes says so (#4942): its log gets the error's name, code and stack frames (not its message), the board
gets the name and code (`cb.relay_exit`), and the tick lists the seat at once with **its relay left**, until a relay
checks in or 24 h pass. A lost connection that nothing awaited is logged and survived. Against a board it cannot read,
the relay tries again after 2, 4, 8 and 16 s, then at its 30 s poll, and logs **reading the board again** once it works:
a log that ends in `check failed` with no such line after it is a relay that never read the board again. A relay killed
from outside (Windows `process.kill`, a closed process tree) can say nothing: only the rule above lists its seat.

A relay that is refused at start (an unknown or unready agent kind, such as a seat name in `CB_AGENT`) or that leaves
(its agent gone, a signal) marks its seat at once (#6798): `cb.relay_exit` sets the seat's check-in back to the edge of
the 90 s window, so every live check reads it as down, and `cb iam` keeps it at that edge (still the name's newest row); only a relay checking in
(`cb.inbox`) makes it live again. `cb sessions` and the Sessions page then say **relay refused: <why>** or
**relay down: <why>** instead of relay live. A refused start while a relay already serves the pane marks nothing.
`cb iam` with a `CB_AGENT` that names no agent kind binds without it and prints a warning with the fix.
Crash cleanup fences new reads, pushes and marks. An inbox call, push or mark already in flight keeps the seat lock
fresh until it settles; only then is the seat freed and the exit reported, so a replacement cannot overlap that work.
An inbox call counts as a write: a late session id could otherwise reset the replacement's binding.

## Lead failover

The supervisor never restarts a lead, so when a Claude lead stops on quota, switch the lead to Codex by hand (Q3270 B,
#4961). On the lead's machine, Codex must already have its guard installed (`node kit/guard/install.mjs --check --agents
codex`), `CB_MCP_GATE_OK` naming `codex` (including in the shell running `cb squad up`; a terminal opened before a
Windows user variable changed does not), and the repo trusted (`cb squad trust <project>`).

1. Take the current squad file with its `"version"`: `cb squad show <project> --json > squad.json`.
2. In `squad.json`, set `roles.lead` to `"agent": "codex"` and its Codex `"model"` (keep `"version"`), then save:
   `cb squad set <project> -f squad.json` (or make the same change on the project settings page).
3. Close the stopped Claude lead's pane (`herdr agent list`, then `herdr pane close <pane>`).
4. Check with `cb squad up <project> --dry-run`, then start the Codex lead with `cb squad up <project>`. It opens the
   pane with `CB_ROLE=lead`, `CB_AGENT=codex`, `CB_MCP_GATE_OK`, `CB_PROTECTED_BRANCHES`, and the relay. (If the old
   lead used a custom name instead of `orch@<machine>` or `<project>-orch@<machine>`, `cb squad up` prints a `skip lead:`
   line with the `herdr tab create` command to use instead.)

What the Codex lead needs on start:

- **Handoff first (M178):** a switched lead starts a new conversation; before acting on anything, read the last lead's
  handoff note on the board and open questions to Ahmed (`cb asks`).
- **Context and role:** run `cb resume` and `cb role lead`, then `cb tick`, `cb sessions`, `cb brief`, `cb digest`.
- **Merge rule:** only the lead merges, never on its own work, and never by pushing to `main` or a protected branch by
  hand. Right before each merge, verify all four: the reviewer's board GO (`cb show <id>`) and PR comment name the same
  full head SHA (`gh pr view <pr> --json headRefOid`); the reviewer is not the builder; no later finding or hold sits in
  PR comments or card notes; and the changed files' checks are green.
- **Review routing (M177):** route Claude builders' PRs to a Codex reviewer by default; route security-heavy PRs (auth,
  passwords, guard) to a Claude reviewer, and have the verdict say so. During a Claude quota stop no Claude reviewer is
  available, so security-heavy PRs wait until one is back: never send them to a Codex reviewer or merge them on a Codex
  review.
- **Job runner (M170):** use `cb run` only from a squad pipeline seat while the runner is live (`cb jobs`, seen within
  ~90 s); otherwise run checks locally (own `CB_TEST_DB`, `--test-concurrency=1`).

To switch back once Claude quota returns, edit `roles.lead` back to `"agent": "claude"` and its model with `cb squad
show --json` + `cb squad set`, close the Codex lead's pane, and run `cb squad up <project>`.

## Squad file: herdr workspace

`cb squad up` and the supervisor open one tab per seat in `<prefix>-<agent>-<role>-<effort>` on every machine.
The prefix defaults to the project name. Set the optional top-level field `"workspace_prefix": "board"` to use
labels such as `board-codex-builder-med` while keeping the seat's full board identity.
For example, the builder seats in `demo-codex-builder-med` have tabs such as `b1` and `b2`.
Medium effort is written `med`. An unspecified effort is `default`. The first seat creates the workspace if needed.
This placement also applies to older squad files with a machine-level `workspace` label.
Sessions already running stay where they are: move them with `herdr pane move <pane> --new-tab --workspace <id>`.
Card #7018.

## Model lists (`cb models report`)

Run `cb models report` on each machine of a squad: the settings page offers what that machine last sent. **On a Mac, run
it in a herdr pane or a terminal there, not as a plain ssh command** (a deploy step included): over ssh `agy models`
answered "sign in" while the same command in a terminal there listed its models (seen 28 Nov 2026, #4856). The report
then says `agy is not signed in in this session`, and the board keeps the last list.

## Squad file: Codex, OpenCode and agy seats (#4585)

A role or a seat in any project may give `"agent": "codex"` (or `opencode`, `opencode2`, `agy`) with that agent's model (Q3024, #4817).
The save gate's list is `cb._agents_main()` in `db/schema.sql`, the launch gate's `INSTALLED` in `cli/agents/index.ts`
(`test/settings.test.ts` compares them). Each needs, on every machine that runs its seats and where
`cb squad up`, the supervisor and the seat's relay run:

- its MCP check done by Ahmed (no MCP server in that CLI's own config), then `CB_MCP_GATE_OK=codex,opencode,opencode2,agy`
  (the ones checked) in that environment; without it the launch fails before any pane (`cb squad up --dry-run` prints a
  `would fail` line under the seat);
- the guard installed for that CLI (`kit/guard/install.mjs`), which the seat prestart checks before the agent starts.

An OpenCode (`opencode` or `opencode2`) seat's server port comes from its name (41000-48999, `CB_OPENCODE_PORT`).

**No interactive sessions in a Codex seat (#4626).** Codex's `exec_command` can leave a process running, and
`write_stdin` then types into it without any hook, so the guard never sees what a shell, REPL, database client, editor,
pager or remote login opened that way runs next. In a Codex seat the guard therefore refuses a command that opens one
(`bash`, `bash -s`, `sudo -s`, `python`, `node -i`, `psql`, `sqlite3 app.db`, `ssh host`, `ssh host bash`, `vim`,
`less`, `tmux`, `docker exec -it c sh`, `kubectl exec -i pod -- sh`, `xargs`, `read`, `cat | sh`, `Read-Host`, ...),
inside `bash -c "..."`, `$(...)` and the like too, whether or not Codex asked for a TTY. The one-shot forms stay
allowed: `bash -c "..."`, `python x.py`, `python -c`, `psql -c`, `ssh -n host cmd`, `docker exec c ls`, or input from
`< file`, a heredoc or a pipe. Codex sends no TTY or stdin field, so the rule reads the command text alone (PR 104
review), and fails closed where it cannot read it:

- A variable, `eval` or a substitution as the command word counts unless a literal assignment earlier in the same
  command says what it runs (`X=python3; $X x.py` passes; `$SHELL`, `$(echo bash)` and `eval $cmd` do not).
- A simple PowerShell filter typed directly is read as a value (`| Where-Object { $_.role -eq 'x' }`,
  `ForEach-Object { $PSItem.Name }`, also after `?` and `%`, with `-FilterScript` or `-Process`). The whole block, on one
  line, is the item with at least one property, comparisons (`-eq -ne -like -notlike -match -notmatch -gt -lt -ge -le
  -contains -in`) with a literal or another item, and `-and`, `-or`, `-not`. The rest of the command must be plain: no
  variable (the `$env:` lines below too), bracket, comment, redirect, backtick or curly quote, no two quotes side by side
  and no string glued to other text. Nothing inside `pwsh -c`, `cmd /c`, `ssh`, `eval` or `$( )` is spared. Every other
  block is refused as before; `Where-Object Name -eq x` needs no block (#4865).
- On Windows the line is PowerShell, so the statements a local test run needs pass (#4944):
  `$env:CB_TEST_DB = 'name'`, `$env:PGPORT = 15435` and `$env:NODE_OPTIONS = '--max-old-space-size=4096'`. Each stands on
  its own up to a `;` or the end of its line, with a quoted string that has nothing to fill in, or a number; `NODE_OPTIONS`
  takes the heap size alone. No `(`, `{` or `[` may stand anywhere before it on the whole command (inside a bracket the
  value is handed on, and `& ( ... )` runs it), so set them first. Every other name is refused. There `. $x` is refused
  as `& $x` is.
- `<&0`, `<&3` (any descriptor copy, since `exec 3<&0` makes one of the input) and `< /dev/stdin` read the seat's own
  input, so they are no feed.
- Editors, pagers and other full-screen programs count even when piped into (`ls | vim -`, `git log | less`, `fzf`), as
  do git's interactive modes (`add -p`, `add -i`, `checkout -p`, `rebase -i`, `clean -i`, `commit --interactive`) and
  `crontab -e`.
- grep, sed, head, tail and cut given a file read that file, not the input (`grep foo file | awk` passes).
- A package runner or `find -exec` is judged by the command it starts (`npx node`, `pnpm exec bash`, `npm exec -- python`,
  `uv run python`, `find . -exec bash \;` are sessions; `npx tsc` and `find . -exec bash {} \;` pass) (#4658).
- A one-shot whose code opens a session counts: `python -m code` or `-m pdb`, `pty.spawn`, `code.interact`,
  `breakpoint()`, Node's `require('repl')`, `binding.irb`, and a call that starts a bare shell (`exec "/bin/sh"`,
  `os.system('cmd')`, `spawnSync('bash', {stdio: 'inherit'})`; `os.system('sh build.sh')` passes). This reads only the
  literal spellings. Code that builds the names gets past it; `--disable unified_exec_tty` is what stops a seat typing
  into a process.

Programs that open an editor or a pager themselves (`git commit` with no `-m`, `git log`, `gh pr create`, `man`) are
handled at launch instead. A Codex seat starts with `--disable unified_exec_tty`, so its commands get no terminal. Every
Codex, agy and OpenCode seat's pane also gets `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `EDITOR` and `VISUAL` set to
`true`, `PAGER`, `GIT_PAGER`, `GH_PAGER` and `MANPAGER` set to `cat`, `GH_PROMPT_DISABLED=1` and
`GIT_TERMINAL_PROMPT=0` (`NO_PROMPT_ENV` in `cli/agents/env.ts`). An editor returns at once with the text git prepared
(a conflicted `git rebase --continue` finishes; `git commit` or `git tag -a` with no `-m` fails on the empty message),
and a pager only prints.
Claude's Bash has no stdin, so it does not get this rule. Codex's `update_plan` is
allowed and `view_image` is a read with the secret-file rule; the sub-agent tools (`collaborationspawn_agent` and its eight
siblings, #5143) stay blocked in a seat, by name, with a line that names the card, until a live check shows a sub-agent's own tools
reach the hook with the seat's role (there is no switch).

## Pi seats in use (#4964)

Pi seats (`@earendil-works/pi-coding-agent`, pinned to `1.7.0`, `PI_VERSION` in `cli/agents/pi.ts`) run live as squad
worker seats since 30 Nov 2026 (e.g. `claude-board` builders B5, B6 and B8 on `anthropic/claude-sonnet-5-5`).

On Windows, `TerminateProcess` (including a forced kill by PID) bypasses the relay's signal handlers. A kill between
terminal submission and the post-paste receipt can therefore leave an unmarked line that a replacement pastes again.
Use the cooperative `cb relay --restart` path; its 60-second fallback remains available for a hung relay. After any
forced termination, inspect the pane before resending: terminal input and a local receipt cannot commit atomically.
SIGTERM/SIGINT drain for at most 20 seconds, or 60 seconds when a push has already started, then release the seat and
exit. If any pasted lines still lack complete marks at that deadline, one `SIGNAL_DELIVERY_UNCONFIRMED` fault reports
the count and IDs (no bodies), even before a receipt exists; a replacement may repeat those lines. This bounded exit
takes priority over preventing repeats when the marks cannot settle.

- **Squad file and model rule:** set `"agent": "pi"` on a role or a seat entry (both `cb._agents_main()` in
  `db/schema.sql` and `INSTALLED` in `cli/agents/index.ts` include `pi`). The model must be in `provider/model` form
  (`PI_MODEL` in `cli/agents/pi.ts` and `cb._check_model` in `db/schema.sql`); bare Claude aliases (`opus`, `sonnet`,
  `haiku`, `fable`) are refused by `checkPiModel` (`cli/agents/pi.ts`) and `cb._check_model`. Always pin the
  `anthropic/` provider prefix (for example `"anthropic/claude-sonnet-5-5"`) because another provider listed by
  `pi --list-models` can expose the same Claude model names. Optional `"effort"` levels for `pi` (`EFFORTS.pi` in
  `cli/agents/effort.ts` and `cb._efforts()` in `db/schema.sql`) are `off`, `minimal`, `low`, `medium`, `high`,
  `xhigh` and `max` (passed via `--thinking`). Pi needs no `CB_MCP_GATE_OK` entry (`mcpGate: null`, since `--no-mcp`
  disables Pi's built-in MCP extension per run) and no `cb squad trust` step (`trustSpec()` notes `--no-approve` and
  `--session-dir` outside the repo).
- **Keys (shape only):** Pi reads its Anthropic API keys from its own credential and key-pool files inside
  `~/.pi/agent` (or `$PI_CODING_AGENT_DIR` when relocated) — JSON files such as `auth.json` and the owner's key-pool
  file used by their global key-rotation extension — **never** from an environment variable. Pi passes its process
  environment to every shell command a seat runs, and `stripClaudeOnly` (`cli/agents/env.ts`) strips `ANTHROPIC_*` (plus
  `CLAUDE_CODE_*`, `CLAUDECODE` and `GITHUB_PERSONAL_ACCESS_TOKEN`) from non-Claude seats before start. On another
  machine (such as the Mac), the owner copies those files into `~/.pi/agent` directly — never through git or a seat. The
  guard fences `~/.pi/agent`, `$PI_CODING_AGENT_DIR` and `~/.claude-board/pi-agent` from seat reads, copies and `grep`
  ([Installing the guard on a machine](#installing-the-guard-on-a-machine)).
- **Guard install, prestart and launch flags (`cli/agents/pi.ts`, `cli/agents/seat-prestart.ts`):**
  - Install the Pi guard extension once per machine (and after guard changes) in the owner's terminal:
    `node kit/guard/install.mjs --agents pi` (verify with `--check --agents pi`). That writes
    `~/.claude-board/guard/pi-extension.js` wired to the installed `shim-pi.mjs` and absolute `node`.
  - Prestart (`piRefusal` in `cli/agents/seat-prestart.ts`) refuses to start a Pi seat unless:
    - `pi` reports the exact pinned version `1.7.0` (install `@earendil-works/pi-coding-agent@1.7.0` with
      `--ignore-scripts`);
    - `~/.claude-board/guard/pi-extension.js`, `shim-pi.mjs` and `core.mjs` match this checkout's `kit/guard/` bytes;
    - the seat folder holds no project-local Pi files under `.pi/` (or broken `.pi` link), and neither the seat folder
      nor any ancestor holds `.agents/skills` (excluding trusted `~/.agents/skills`);
    - `~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`), when present, is valid JSON with no
      duplicate keys and sets neither `shellCommandPrefix` nor `shellPath` (either would run after the guard judges a
      command).
  - `buildLaunch` in `cli/agents/pi.ts` starts `herdr agent start <name> --kind pi --pane <pane> --` with:
    - `--no-mcp` (disables Pi's built-in MCP extension for this run; `-ne` is intentionally omitted so the owner's
      global extensions in `~/.pi/agent`, such as key rotation, still load)
    - `-e ~/.claude-board/guard/pi-extension.js` (loaded first so a `{ block: true }` from `shim-pi.mjs` short-circuits
      before later extensions)
    - `--no-approve` (ignores project-local `.pi` files)
    - `--no-skills`
    - `--no-prompt-templates`
    - `--tools read,bash,edit,write,grep,find,ls` (`PI_TOOLS`; omits `powershell`)
    - `--session-dir ~/.pi/agent/sessions` (keeps session transcripts outside any repo)
    - `--model <provider/model>` (when configured) and `--thinking <effort>` (when `effort` is configured)
  - The launch environment strips `CLAUDE_ONLY_ENV`, adds `NO_PROMPT_ENV` (`GIT_EDITOR=true`, `PAGER=cat`,
    `GH_PROMPT_DISABLED=1`, `GIT_TERMINAL_PROMPT=0`, etc.), sets `PI_OFFLINE=1` (no startup version or catalog network
    calls), and leaves `PI_CODING_AGENT_DIR` unset so production seats use the owner's `~/.pi/agent`. Delivery and
    liveness go through `herdr` (`herdr agent prompt`, `herdr agent get`), `readStatus` treats `idle`/`done` as safe to
    close, and `close` sends `/quit`. Automatic quota-stop backup switching is not wired for Pi yet (`atQuotaBanner`
    returns `false`, `detectQuotaStop` returns `null`).
- **Message delivery (#5158):** a teammate's non-urgent line (`cb tell`, card notice, bug to triage, Next offer) can
  wait up to the relay's settle window (`SETTLE_WINDOW_MS`, 2 minutes, Q3128; `cli/notice-hold.ts`) before the relay
  pushes it so related lines arrive together (urgent lines — answers, Ahmed's asks, direct questions, huddles, P0,
  cancel/block/reassignment — go immediately with anything held). When the relay pushes to a Pi seat, `deliver` in
  `cli/agents/pi.ts` runs `herdr agent prompt <name> <text> --wait --until working --until blocked --timeout 10000`,
  waiting up to 10 s for the seat to start a turn (or reach `blocked`; a busy seat takes a steer). If `herdr` reports
  `agent_prompt_stalled` or times out (`stalled` or `timeout`), the adapter returns `{ unconfirmed }` rather than
  throwing: `cli/relay.ts` logs one line and writes one `DELIVERY_UNCONFIRMED` fault with the seat (`actor`), `pane`,
  `machine` and `agent` (never the message body), does **not** resend, and keeps running for later lines. Other `herdr`
  failures still throw so the relay retries. See [Fault log and triage](#fault-log-and-triage-4535) for what the lead
  does on `DELIVERY_UNCONFIRMED`.
- **Moving a busy seat onto Pi:** the supervisor (`planTick` in `cli/supervise-plan.ts`) only restarts a squad seat on a
  changed agent, model or effort once it is idle (no held cards, questions, jobs or asks), ready in `herdr`, and quiet
  for 5 minutes (`RESTART_AFTER`, at most 2 per tick); a busy seat stays on its current agent. To move a busy seat onto
  Pi right away:
  1. Update the seat's `"agent": "pi"` and `"model": "anthropic/..."` in the squad file (`cb squad show <project> --json`,
     edit keeping `"version"`, `cb squad set <project> -f <file>`, or on the Project settings page).
  2. Have the busy seat log a handoff note on its held card (`cb log <id> "..."`) and reach a clean stopping point.
  3. Close its current pane (`herdr agent list`, then `herdr pane close <pane>`).
  4. Wait until `cb sessions` no longer shows its relay live (at once when its relay saw the agent go, else up to ~90 s; `cb squad up` skips any seat still live on
     the board or still running in `herdr`).
  5. Verify with `cb squad up <project> --dry-run`, then run `cb squad up <project>` so the seat starts on Pi and
     resumes its held card from the handoff (`cb resume`).
- **Known quirk — heredoc backslash halving:** Pi's shell (`bash`) tool halves backslashes inside a heredoc (`<<'EOF'`),
  which corrupts files containing escape sequences (`\n`, `\\`, regexes, Windows paths). Write or edit such files with
  Pi's `edit` or `write` tool instead of a shell heredoc.

## Squad file: protected branches

A squad may list the branches its sessions must never push to: `"protected": ["development", "staging",
"releases/*", "athena-production"]` (branch names, or globs where `*` is any run of characters, `/` included; at most
30, each 1 to 100 characters of letters, digits and `. _ / * -`, not starting with `-`). Give each branch as git shows
it: `cb squad set` refuses an entry starting with `refs/`, `heads/` or `origin/`, or ending with `/`, since the hook
could never match it. `cb squad up` and the supervisor then create each new session's pane with
`CB_PROTECTED_BRANCHES=<the list, comma-joined>` (herdr `--env`), and the guard blocks a `git push`
whose destination is on it: `git push origin development`, `x:development`, `HEAD:refs/heads/development`,
`x:heads/development`, `+x:development`, `--delete origin development`. Plain `git push` and `git push origin` stay
denied by the role permission files. Card #3746.

- The block says what to do instead: push your own branch and open a PR; the lead merges it.
- While the list is set, a push whose remote or branch the shell fills in (`$B`, `$(git branch --show-current)`,
  backticks) is blocked too, since the hook cannot see the branch: name it literally.
- A command word the shell fills in (`$G`, `"$GIT"`, `%GIT%`, `& $git`) is read as `git` when what follows can push
  (`push`, `send-pack`, `http-push`, `subtree`, an alias set for the call or in git config, a subcommand that is filled
  in too), by this list and by every role's rules against a push (#4815): write `git` by its name. A variable that holds
  another tool with a `push` command (`$DOCKER push <image>`) is refused the same way: write that tool's name.
- In a seat, a command and its first argument both filled in (`$G $SUB`, also `$CC $CFLAGS`) are refused whatever they
  hold: write the command's name (#4815). Text such as `"$id: $(date)"` is refused too. One shape is spared: a redirect
  to a quoted PowerShell file name that escapes a dot (`> "$name`.txt"`, #4836).
- A filled command word followed by a word that is no git command (`$G p origin main`, xargs' `{}`) and then a protected
  branch is refused, like the same line with `git`: an alias set earlier can make that word a push (#4826). A word that
  is a script or a path is not such a word (`"$PYTHON" tool.py origin main` runs).
- While the list is set, a wildcard destination (`refs/heads/*:refs/heads/*`, `develop*`) is blocked too: it can write
  a protected branch. Push one branch by name.
- Sessions already running have no such variable: the fence holds only after each is restarted (closed, then started
  by `cb squad up` or the supervisor).
- A lead started by hand (not by `cb squad up`) never gets the variable that way: squad up skips a lead-role session
  of the project (a live one with no line; one seen in the last day but not live is named in a `skip lead:` line),
  and the supervisor never starts a lead. Close it and restart it by hand in a pane that carries the variable, quoted so no shell expands the `*`
  (zsh refuses an unmatched glob):
  - a new herdr tab: `herdr tab create --cwd <repo> --label <name> --env 'CB_PROTECTED_BRANCHES=development,releases/*'`
    (`herdr --machine <label> tab create ...` on another machine), then start `claude` in that pane;
  - or set it in the shell that starts `claude`: `export CB_PROTECTED_BRANCHES='development,releases/*'` (bash, zsh),
    `$env:CB_PROTECTED_BRANCHES = 'development,releases/*'` (PowerShell).

  Then bind it as before (`cb iam <name> <project> --role lead`). From the session, `echo $CB_PROTECTED_BRANCHES`
  prints the list.
- The fence is the hook installed on each machine: after a release that changed it, copy it there (Upgrade, above).

## Squad file: several repos

One board project can hold several git repos. ZED is four: `api`, `dashboard`, `app`, `bot`. Add a `repos` key to the
squad file (`cb squad set <project> -f <file>`):

```json
"repos": {
  "api":       { "home": true, "paths": { "shaltoot": "C:/work/ZED/api", "macbook": "/Users/me/work/ZED/api" } },
  "dashboard": { "paths": { "shaltoot": "C:/work/ZED/dashboard", "macbook": "/Users/me/work/ZED/dashboard" } }
}
```

- A repo name is a slug: lower-case letters, digits and dashes, starting with a letter, 32 characters at most.
- Exactly one repo is `home`; lead, architect, qa and investigator start there.
- Machines then give only `herdr` and `board`; each repo carries its own `paths`.
- Areas become `{"name": "api", "repo": "api"}`; builder and reviewer counts go per repo (`{"api": 2, "dashboard": 1}`).
- Every repo with builders needs a reviewer count for that repo (`repo X has builders but no reviewers`).
- The Mac cap of 12 counts all sessions on the Mac, across repos and projects, including sessions outside the board.
- An owner starts in its area's repo, so the owner's machine needs a path for that repo. Lead, architect, qa and investigator need a path for the home repo on their machine.
- No `repos` key: one repo named `main`, as before. A `cb run` for a repo the PC runner does not have is refused.

## Squad versions and role texts (#4332)

- Every save that changes a squad raises its version. `cb squad show <p> --json` prints it as `"version"` and `cb squad
  set` sends it back, so a file taken before a newer save (from the project settings page or another set) is refused.
  Take it again with `show --json` and redo the change. Once the squad has a version, a kept squad file with no
  `version` is refused unless you pass `--overwrite`, which replaces the current squad, including changes made on the
  page. A save made between its read and its write is still refused. A script that sets a squad from a stored file needs
  one or the other.
- Role texts live in the database (`cb.role_texts`), and Ahmed edits them on the project settings page. Every edit is
  kept in `cb.role_text_edits`. Setup seeds only a role that has no row from `prompts/roles/*.md`. It never overwrites or
  deletes a row, so a change to those files after a board's first setup reaches the board only when Ahmed presses "Load
  the new texts" on the page (Role text section; it shows when the release's files differ from the stored texts). That
  loads every text in one transaction through `cb.role_text_import`, each change kept in `cb.role_text_edits` (#4525).
- Each project also has its own addition (at most 1000 characters) and who its stuck seats ask first (the lead, Ahmed or
  a named session; the lead until set), in `cb.project_role_settings`, set on the same page. `cb role` and the start hook
  print them after the board-wide text. The start hook's re-injection limits are `CAP` and `RESUME_KEEP` in `hooks/session-start.mjs`;
  `test/role-text-size.test.ts` checks every text, with the longest addition, fits them uncut.

## Local reviewer renders (#4584)

The Codex reviewer already runs without a CLI sandbox; its role guard stays in place. With no live squad pipeline,
M170 requires local checks. For a UI review, build and render the **exact PR head** in a dedicated review worktree:

```powershell
pnpm install --frozen-lockfile
pnpm -C web install --frozen-lockfile
pnpm -s build
pnpm render -- --db claude_board_test_r1_render --fixture board
```

`playwright-core` is pinned in the root dev dependencies. This command never downloads a browser: it uses installed
Microsoft Edge (`msedge`), falling back to Chrome (`chrome`), with the browser sandbox retained. If neither launches,
it asks for an owner install/repair; do not install a global tool, change home config or weaken the guard to proceed.
Missing DB/build/browser is a failed check, not a skipped render. Inspect untrusted hook, script and dependency changes
before executing PR code: these host processes have the user's permissions, not an OS sandbox supplied by the guard.

Pass a unique `--db claude_board_test_<seat>_render`, separate from other checks: the fixture helper truncates that named
test database. It refuses a missing/default/non-test name, uses the Windows worktree's own test cluster (other hosts
need local test Postgres provisioned first), asserts the actual
pool address, seeds synthetic data, and serves the real built Board through the exported app on loopback port 0.
It never calls `start()` or starts production pollers. The live-update stream is a fixed fixture; page data uses the
real local test API/DB. Browser requests to other origins and WebSockets are blocked. No live board URL, real browser
profile, owner credentials or private data is used. Renders never change product source.

The final stdout JSON names `artifacts/render/<run>/receipt.json`. Paths in the receipt are relative to the worktree.
It records the full SHA, whether sources are dirty, fixture, installed browser/version, test DB address, actual theme,
route, errors, geometry findings and three PNGs at 375/768/1440 by 900 CSS pixels. Open the PNGs with `view_image`;
source/geometry checks alone are not a visual review. For a GO require a clean source tree, matching PR head, a fresh
build and a receipt with no page errors. A dirty exploratory render is labelled as such; a checkout changing during a
render fails. Artifacts are ignored and are never uploaded or committed automatically.

To practise spotting a **deliberate fixture defect**, use:

```powershell
pnpm render -- --db claude_board_test_r1_render --fixture overlap
```

Only that case injects a mobile gear collision; it does not describe a product regression. Inspect the 375 px PNG and
report the visible overlap and receipt finding. The default fixture is `board`. Flags take precedence; `CB_TEST_DB`
and `CB_RENDER_FIXTURE` are fallbacks only. `pnpm render -- --help` describes the entry point. Use the flag form in seats,
without environment assignments in front of it, so the guard can read one explicit command.

The real-browser regression check is opt-in too, and **never included in `pnpm test`**:

```powershell
node --test --test-concurrency=1 test/render-board.check.ts
node db/setup.ts --test --stop
```

The opt-in check supplies its own per-process test DB name unless `CB_TEST_DB` already names one, and passes settings
to the renderer as flags. Other project tests still use their documented test-DB environment.

Stop only the test cluster owned by this worktree before removing it. The renderer closes its owned browser/server
and DB connections and removes its temporary browser profile, including failure paths; it retains PNGs/receipt for
review. Ordinary `test/render-browser.test.ts` tests browser selection and startup refusal without launching a browser.
The live acceptance is a real Codex reviewer seat running changed tests, rendering/opening the page and reporting the
known fixture overlap; neither this helper nor green tests give a GO automatically.

## Tests

Never on the VPS. The suite truncates whatever database it is given and expects the PC's layout (127.0.0.1:5434);
run it on the PC or the Mac against their own test databases (`CB_TEST_DB=claude_board_test`). On the PC each worktree
tests on its own cluster and port (#4413); stop it (`node db/setup.ts --test --stop` in the worktree) before removing
the worktree, or its Postgres keeps running and holds the folder (a forced delete under it crashes that cluster). Put
that step in any worktree clean-up a squad or brief runs. A cluster nobody uses is also stopped (#6897): every test
run's setup, at most once in 10 minutes per PC, stops the other worktrees' clusters with no client connected and no test
run for 30 minutes (`CB_TEST_PG_IDLE_MIN` changes the 30); the next run there starts it again. `node db/setup.ts --test
--list` shows every running worktree cluster with its idle time; `--reap [minutes] [--dry]` stops the unused ones now.
The main checkout's 5434 cluster and a runner job's are never touched. Changing the code is
in [CLAUDE.md](../../CLAUDE.md).

### The guard differential (#7270)

Before queueing a guard PR and before every install, run `node scripts/guard-diff.mjs --base <baseline> --head <candidate> --scripts <folder-or-list>` on the real team scripts. It reports verdict changes and CPU regressions for all five roles.

Before every install, also run `node scripts/guard-diff.mjs --base <baseline> --head <candidate> --transcripts 8` on the machine holding the seat transcripts. This compares the last eight hours of Claude Code and Codex shell calls under the builder role. Use `--roles` for other seats. Each distinct command, recorded working directory and agent tool is judged once per role. Claude uses the shell named by the tool. Codex uses the platform shell with open stdin, as its hook does. Hook settings, including capability overrides and protected branches, come from the comparison process. Both guards evaluate the command without running it. Relative file reads use the recorded directory and the files currently on disk. A call whose directory cannot be established is skipped and counted in `missingCwd`, without affecting exit status.

The default report contains counts grouped by refusal category. Slow means the candidate used over five CPU seconds. Exit 1 means new refusals (or new allowances with `--fail-looser`), and exit 3 means missing coverage or errors. Investigate these before installing. Use `--show-commands` only for local inspection of newly refused commands. Its output includes private commands and paths and must stay out of public logs and PRs.

A reviewer may give a GO to a guard change that only refuses more (Q4265) when it newly allows nothing. `scripts/guard-diff.mjs`
is the one harness for that count: it judges a corpus of command strings with two copies of `kit/` (a base, usually
`origin/main`, and a head) and prints how many rows the head newly allows (looser), newly refuses (stricter) and leaves
alone, by role, and the first N looser rows per role. Pure: no database, nothing is run, only `evaluate()` is asked.

```
node scripts/guard-diff.mjs --base origin/main [--head <ref|sha|folder>] [--tests] [--corpus rows.json ...]
                            [--roles builder,reviewer,lead] [--shells bash,none,powershell] [--show 10] [--json] [--fail-looser]
```

- `--base` and `--head` are a git ref or sha (its `kit/` is read with `git show`, nothing is checked out) or a folder that
  holds `kit/guard/core.mjs`; the head is this checkout by default.
- `--tests` (the default with no `--corpus`) takes every string literal of `test/guard*.test.ts` and `test/agents.test.ts`
  as a command: about 15,000 rows. A command a test builds with `+` or `${}` is not one; give those in a corpus file.
- `--corpus` is a JSON array of strings, `{"product": [[...], [...]], "join": ""}` (every combination, one part from each
  list: line starts x wrappers x writers x continuations), or an `.mjs` whose default export is an array or a function that
  returns one. Repeat it to add more. A repeated row is judged once.
- A count is about one base, one head and one corpus: the run prints the commit of the base and of the head (a folder is named as one) and the
  corpus, and a PR body quotes all three with the numbers. Main moves: for a PR, take the base as the PR's merge base
  (`--base $(git merge-base origin/main <head>)`), or judge the merge the runner tests as the head; a later main can show rows the PR never touched.
- Each side runs from its own copy of its `kit/` tree, so two sides that name one folder, or a ref against itself, share no module state.
- `--fail-looser` exits 1 when looser is more than 0 (a recipe can end red on it). A run that judged no row, or in which one side threw on any
  ask, is incomplete: it prints INCOMPLETE and exits 3, with or without the flag, and certifies nothing.
- The cost is per ask (row x role x shell): about 90,000 asks (the default corpus, 3 roles, 2 shells) take about 50 seconds.

Proposal, not installed: a runner recipe `guard-diff` in the repo's runner config (each runner machine's own file, changed with the
owner's yes as for any recipe), so that a reviewer can ask for the count without a worktree:

```json
"guard-diff": {
  "params": { "base": { "pattern": "^[A-Za-z0-9@._/-]{1,100}$", "min": 1, "max": 1 } },
  "steps": [["node", "scripts/guard-diff.mjs", "--base", "{base}", "--fail-looser"]],
  "timeout": 1800
}
```

`cb run guard-diff --pr 733 --base origin/main` would then run the PR head merged on main against that base, with the default corpus.
Any runner can take it (no database).

### The password of the PC's clusters (#4946)

Every cluster `db/pg.ts` makes (the 5434 dev cluster, each worktree's and each runner slot's) takes a sign-in only with
a password, SCRAM on this machine's loopback. Each cluster has its own, made at random and kept in
`<its .pgdata>/cb-password`; the folder is open only to your Windows user, SYSTEM and the administrators, so other
users of the PC can neither read the password nor edit `pg_hba.conf`. `cb`, the server, setup and the tests find it by
themselves; no URL or `.env` holds it. Which folder serves each port is noted in `%LOCALAPPDATA%\agents-board\pg-ports\`
(the folder's path, never the password), so a release or another checkout finds the one on 5434 too.

- **A cluster from before this** (trust: no password) is converted the first time the new code runs setup, the tests or
  starts it **from the checkout that holds it**. It keeps its data and prints one line saying where the password is.
  Another checkout whose setup, server or tests would use it over 5434 changes nothing there and **refuses**, naming the
  port. When the server there says it is the cluster of a worktree of this repository (the main checkout counts), the
  message names that checkout and gives one command: `node <checkout>/db/setup.ts --test` where it has this code (it
  converts, and touches only the test database), else `pg_ctl ... stop` on its folder (its databases stay; update the
  checkout before starting it again). Otherwise it gives no command and repeats no path, because anything on the port can
  say anything: stop that cluster from where it was started (`netstat -ano` shows which process listens). A `cb` that
  connects without starting or setting up anything does not make this check.
- **Only the cluster itself gets its password.** Setup changes a running server only after the server says its data
  folder is that `.pgdata` (after a crash, `postmaster.pid` can name another cluster's process and port). On plain,
  single-host connections to `localhost`, `127/8` or `::1` (with no password in the URL), clients send no password
  itself and no md5 of it, not even the one in `PGPASSWORD`: only SCRAM. Other local or ambiguous targets (host lists,
  pipes, TLS on loopback) are given no password unless it is in the URL. Where a cluster's password would be used, they
  also need the server to prove it holds the same password. So a program that took a cluster's port, crashed or stopped,
  is sent no password. **"is not the cluster in ..."** or **"is not the Postgres this password belongs to"**: if no
  Postgres runs from that folder, delete its `postmaster.pid`, then run `node db/setup.ts --test` in that checkout.
  **"PGPASSWORD is sent only by SCRAM"**: a server you run yourself that asks for md5 or clear text needs its password
  in the database URL, or SCRAM.
- **"the cluster folder ... is not used"**: an owner can always give itself access again, and on the data drives another
  user can make a `.pgdata` before you do. So before making, closing or starting a cluster, its folder, everything in it
  and the folder it is in must belong to you, SYSTEM or the administrators, with no link inside. If you did not make what
  it names, look at it first. A test cluster can then be deleted and made again; a cluster whose data you need must first
  be made yours.
- **Checkouts, branches and releases older than this** cannot sign in to a converted or new cluster: their tests and
  `cb` fail with "no password supplied". Merge `main` into them. Until then, in that shell only, set `PGPASSWORD` from
  the file (their own worktree clusters were made without a password and keep working):
  `export PGPASSWORD="$(cat <checkout with the cluster>/.pgdata/cb-password)"`. After the merge, convert the PC's 5434
  cluster only once every `cb`, relay, server and release that uses it runs the new code: on Windows the new rule
  applies to the next connection, with no restart.
- **psql, pg_dump, a database tool:** give it the same file, never a typed or pasted password. Git Bash, from the
  checkout: `PGPASSWORD="$(cat .pgdata/cb-password)" PGREQUIREAUTH=scram-sha-256 psql -h 127.0.0.1 -p 5434 -U cb -d claude_board`
  (the second setting makes psql refuse to send the password itself to whatever holds the port). Never print the file
  into a terminal an agent reads, a log or the board.
- **"now refuses its own password"** or a `.pgdata` with no `cb-password` that asks for one (a setup cut short while the
  cluster was being made): look at what the folder holds. A test cluster's folder may then be deleted, with the cluster
  stopped; the next run makes a new one.
- **Postgres you run yourself** (macOS, Linux, a Docker container on 5434, the compose deployment, a CI job) is left as
  it is: with trust access nothing changes, and with a password put it in the URL or set `PGPASSWORD`.
