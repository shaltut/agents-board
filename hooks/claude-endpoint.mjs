// Claude Code SessionStart hook: hands this session's inbox to its seat's relay and starts the relay when none runs.
// The inbox ($CLAUDE_CODE_MESSAGING_SOCKET, _TOKEN) goes into the seat's endpoint file (cli/agents/claude.ts), so the
// relay (cli/relay.ts) needs no Claude in its own env, and a new Claude in the same pane is served by the same relay.
// A nested session (a `claude -p` run inside this pane) never takes the seat from a live session on another socket.
// Prints nothing and always exits 0: a hook must never fail its session. The token goes into that file only.
const { CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_MESSAGING_TOKEN: token, HERDR_PANE_ID: envPane } = process.env;
if (socket && token && envPane) {
  try {
    const { spawn, spawnSync } = await import('node:child_process');
    // #6651: the env pane may be another agent's (a shell that inherited its id): the pane this Claude's process runs in, or
    // none when the env pane is plainly another's and this one's is not found (nothing is taken then). The identity is Claude's
    // own (CLAUDE_PID, CLAUDE_CODE_SESSION_ID), never this hook's parent: on Windows that is a shell, not Claude.
    const { launcherPane } = await import('../cli/pane-follow.ts');
    const { claudeAdapter: ca } = await import('../cli/agents/claude.ts');
    const run = (m, args, timeout) => spawnSync('herdr', [...(m ? ['--machine', m] : []), ...args], { encoding: 'utf8', timeout, windowsHide: true });
    const pane = launcherPane({ pane: envPane, kind: 'claude', self: ca.selfInPane(process.env), run });
    if (!pane) process.exit(0);
    const { tmpdir } = await import('node:os');
    const { basename, dirname, join, resolve } = await import('node:path');
    const { machine } = await import('../server/db.ts');
    const { seatKey, seatLockHolder } = await import('../cli/bridge.ts');
    const { claudeAdapter, readClaudeEndpoint, relaunchEnv, writeClaudeEndpoint } = await import('../cli/agents/claude.ts');
    const m = machine();
    const ep = readClaudeEndpoint(m, pane);
    // same socket (a /clear, a resume) or a dead agent: this session takes the seat; an unknown answer counts as alive
    if (!ep || ep.socket === socket || !(await claudeAdapter.isAlive({ machine: m, pane, agent: 'claude' }).catch(() => true)))
      writeClaudeEndpoint(m, pane, { socket, token, pid: process.ppid, sessionId: process.env.CLAUDE_CODE_SESSION_ID }); // #4379
    // a relay holds the seat while its lock is fresh and its pid answers (cli/bridge.ts seatLockHolder)
    if (!seatLockHolder(join(tmpdir(), `cb-relay-${seatKey(m, pane)}.pid`))) {
      // the hook's path as started, not its real one, so a release flip (cb update) restarts the relay into new code
      const here = process.argv[1] && basename(process.argv[1]) === basename(import.meta.filename) ? dirname(resolve(process.argv[1])) : import.meta.dirname;
      // #6979: the relay itself (--child), as the launcher's plain relaunch starts it: the endpoint is handed over above. Through
      // the launcher, --agent made it an explicit cb relay, whose Windows start (cli/detach.ts) compiles PowerShell first.
      spawn(process.execPath, [join(here, '..', 'cli', 'relay.ts'), '--child', '--pane', pane, '--agent', 'claude'],
        { detached: true, stdio: 'ignore', windowsHide: true, env: relaunchEnv(process.env) }).unref();
    }
  } catch {}
}
process.exit(0);
