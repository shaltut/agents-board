// The Cursor CLI adapter, in its Grok build (`grok` 2.0.13 "[unified]", #6639). Pure: no database. The same binary is
// installed as grok, agent and (on some machines) cursor-agent; grok is the one name that is this build everywhere (a Mac
// may still hold an old 2025 cursor-agent), and herdr 0.9.5 starts it as --kind grok. Delivery and liveness go through
// herdr (`herdr agent prompt` / `herdr agent get`), like Codex, agy and Pi; the relay is started by the pane prestart.
// The guard is the board's root-owned PreToolUse hook in /etc/grok/managed_config.toml (a copy of kit/guard/shim-cursor.mjs in
// /etc/grok/cb-guard) with failClosed: Grok's hooks fail open by default, and the prestart refuses a seat without it. Every flag and variable below
// was read from `grok --help` and Grok's bundled user guide (~/.grok/docs/user-guide) on 5 Dec 2026, not from a running
// seat. Message text is never logged or put in an error.
import { classifyAgentGet, realRun } from '../squad-up.ts';
import type { Runner } from '../squad-up.ts';
import type { AgentAdapter, AgentState, QuotaSignal, TrustPreseed } from './types.ts';
import { stripClaudeOnly, withNoPrompt } from './env.ts';
import { checkedEffort } from './effort.ts';
import { herdrKind } from './herdr-kind.ts';
import { partResume, refuseTooBig, sendInParts } from './herdr-prompt.ts';

/** The program a seat runs, and the version the prestart accepts: the hook contract (failClosed, the input's spellings)
 *  was read for this one; another is refused until it is checked again. */
export const CURSOR_BIN = 'grok';
export const CURSOR_VERSION = '2.0.13';

const CLAUDE_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The model problem, or null. Grok offers its own and other vendors' ids (grok models): grok-4.7, claude-opus-5-5,
 *  gpt-6.2-sol. An empty model: Grok's own default. */
export function cursorModelProblem(model: string): string | null {
  if (model === '') return null;
  if (CLAUDE_ALIASES.includes(model.toLowerCase())) return `"${model}" is a Claude Code alias, not a model id Grok takes (grok models lists them, like claude-opus-5-5)`;
  return MODEL.test(model) ? null : `"${model}" is not a Grok model id (letters, digits, dot, dash, underscore; at most 64)`;
}

const STATES = new Set<string>(['idle', 'working', 'blocked', 'done']);

/** The launch env beyond the pane's: no update check at start (the prestart pins the version), and Grok's scan of
 *  Claude's and Cursor's hook files off. Grok reads ~/.claude/settings.json hooks too, and the Claude guard there reads
 *  Grok's shell tool (run_terminal_command) as an unknown tool and blocks every command; the seat's own guard is the
 *  Grok hook. A project's .claude or .cursor hook could also rewrite a call after the guard judged it (updatedInput). */
const LAUNCH_ENV = { GROK_DISABLE_AUTOUPDATER: '1', GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CURSOR_HOOKS_ENABLED: '0' };

// [folders."<path>"] alone on a line (the key as Grok writes it: a basic string); the next [ starts another table
const FOLDER_HEADER = /^[ \t]*\[[ \t]*folders[ \t]*\.[ \t]*(?:"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)')[ \t]*\][ \t]*(?:#.*)?\r?$/;
const TRUSTED = /^[ \t]*trusted[ \t]*=[ \t]*(true|false)[ \t]*(?:#.*)?\r?$/;
/** ~/.grok/trusted_folders.toml, as Grok 2.0.13 writes it: [folders."<path>"] trusted = true, decided_at = <seconds>.
 *  An exact folder only (whether a parent's entry covers it is Grok's rule, and assuming it would fail open). Lines are
 *  added, never rewritten. `now` is for tests. */
export function grokPreseed(platform: NodeJS.Platform, now: () => number = Date.now): TrustPreseed {
  const win = platform === 'win32';
  const key = (p: string) => {
    const s = win ? p.replace(/\//g, '\\') : p;
    return s.length > 1 && !/^[a-z]:[\\/]?$/i.test(s) ? s.replace(/[\\/]+$/, '') : s;
  };
  const same = (a: string, b: string) => (win ? key(a).toLowerCase() === key(b).toLowerCase() : key(a) === key(b));
  const find = (lines: string[], path: string) => {
    for (let i = 0; i < lines.length; i++) {
      const m = FOLDER_HEADER.exec(lines[i]!);
      if (!m) continue;
      let name: string;
      try { name = m[2] ?? JSON.parse(`"${m[1]}"`); } catch { continue; }
      if (!same(name, path)) continue;
      for (let k = i + 1; k < lines.length && !/^[ \t]*\[/.test(lines[k]!); k++) {
        const t = TRUSTED.exec(lines[k]!);
        if (t) return { at: i, trusted: t[1] === 'true' };
      }
      return { at: i, trusted: undefined };
    }
    return null;
  };
  return {
    file: '.grok/trusted_folders.toml',
    state(text, path) {
      const f = find(text.split('\n'), path);
      return !f ? 'absent' : f.trusted === undefined ? 'other' : f.trusted ? 'trusted' : 'untrusted';
    },
    add(text, path) {
      const k = key(path);
      if (/["\r\n]/.test(k)) throw new Error(`${path} holds a quote or line break, which cb squad trust does not write into trusted_folders.toml: trust it in Grok by hand`);
      const lines = text.split('\n'), f = find(lines, path), eol = text.includes('\r\n') ? '\r\n' : '\n';
      if (f?.trusted === true) return text;
      if (f?.trusted === false) throw new Error(`${path} is marked not trusted in trusted_folders.toml: change it by hand`);
      if (f) throw new Error(`${path} has an entry in trusted_folders.toml with no trusted line: fix it by hand`);
      const head = text === '' ? '' : text.endsWith('\n') ? text + eol : text + eol + eol;
      return `${head}[folders.${JSON.stringify(k)}]${eol}trusted = true${eol}decided_at = ${Math.floor(now() / 1000)}${eol}`;
    },
  };
}

// realRun is read when a call is made, never at import: squad-up.ts imports the registry that imports this file.
export function createCursorAdapter(run: Runner = (m, a, t) => realRun(m, a, t)): AgentAdapter {
  const resume = partResume(); // #6702: a retry after a failed part goes on from that part
  const adapter: AgentAdapter = {
    kind: 'cursor',
    relayStart: 'pane-prestart',

    // `herdr agent start <name> --kind grok --pane <pane> -- <args>`.
    buildLaunch(l) {
      const bad = cursorModelProblem(l.model);
      if (bad) throw new Error(`cursor seat ${l.name}: ${bad}`);
      const effort = checkedEffort('cursor', l.name, l.effort);
      return {
        kind: herdrKind(adapter.kind),
        args: [
          // never ask a person: hooks and deny rules still apply in this mode (permissions guide), and the guard is the fence
          '--always-approve',
          // a child agent's own tool calls are not shown to reach the guard with the seat's role; the shim refuses them too
          '--no-subagents',
          // plan mode waits for a person to approve the plan
          '--no-plan',
          // cross-session memory would carry one seat's notes into the next
          '--no-memory',
          ...(l.model ? ['-m', l.model] : []),
          ...(effort ? ['--reasoning-effort', effort] : []),
        ],
        env: { ...withNoPrompt(stripClaudeOnly(l.env)), ...LAUNCH_ENV, ...adapter.mcpOff(l.board).env },
        prestart: { args: [] },
      };
    },

    // herdr types the text and submits it; it refuses with agent_blocked while a dialog is open. Any failure throws, so the
    // relay does not advance and the message retries. #6667: a long text goes in parts (one herdr argument has a size limit),
    // each submitted on its own; one the system cannot start herdr with is undeliverable, never retried.
    async deliver(seat, text, opts) {
      if (!seat.herdrName) throw new Error('no herdr name for this cursor seat');
      const name = seat.herdrName;
      return sendInParts(text, opts?.raw, (part) => {
        const r = run(seat.herdr ?? null, ['agent', 'prompt', name, part], 15_000);
        refuseTooBig(r);
        if (r.error || r.status !== 0) throw new Error(`herdr agent prompt failed (exit ${r.status}): ${String(r.error?.message ?? r.stderr ?? '').replace(/\s+/g, ' ').slice(0, 120)}`);
      }, { state: resume, seat: seat.machine + '/' + name });
    },

    // Unknown outcomes count as alive, so a slow herdr never kills a healthy relay; only agent_not_found is dead.
    async isAlive(seat) {
      if (!seat.herdrName) return false;
      return classifyAgentGet(run(seat.herdr ?? null, ['agent', 'get', seat.herdrName], 10_000)) !== 'absent';
    },

    // herdr's state for its grok kind (a dialog reads as blocked). Not yet watched on a running seat.
    async readStatus(_seat, herdrAgent) {
      const s = herdrAgent?.agent_status ?? '';
      const state: AgentState = STATES.has(s) ? (s as AgentState) : 'unknown';
      return { state, safeToClose: state === 'idle' || state === 'done' };
    },

    // /quit (alias /exit) quits the TUI. The supervisor confirms closure through isAlive.
    async close(seat, runner) {
      if (!seat.herdrName) return 'failed';
      const r = runner(seat.herdr ?? null, ['agent', 'prompt', seat.herdrName, '/quit'], 30_000);
      return r.status === 0 && !r.error ? 'sent' : 'failed';
    },

    // Grok's limit wording has not been captured from its screen: no automatic backup switch yet (#4787).
    atQuotaBanner: () => false,
    detectQuotaStop: (): QuotaSignal | null => null,

    // sudo node kit/guard/install.mjs --agents cursor writes this file (AGENT_MATCHERS there): a catch-all matcher, so a tool
    // Grok adds later still reaches the shim, which denies a tool it does not know in a seat.
    guardInstallSpec(boardDir) {
      return {
        targetPath: '/etc/grok/managed_config.toml',
        shimFile: `${boardDir.replace(/[\/\\]+$/, '')}/kit/guard/shim-cursor.mjs`,
        matchers: { win32: '.*', darwin: '.*', linux: '.*' },
        notes: 'Root-owned (Ahmed\'s Q4041): sudo node kit/guard/install.mjs --agents cursor writes /etc/grok/managed_config.toml, a hook Grok enforces (no /hooks toggle or disabled-hooks entry skips it), running root-owned copies of node and the shim in /etc/grok/cb-guard: PreToolUse, matcher .*, no shell, timeout 30, failClosed true. The seat prestart refuses a seat unless install.mjs --check --agents cursor passes; a user hook (--user) is for a hand-run Grok only.',
      };
    },

    // Grok reads Claude Code's user rules (~/.claude/CLAUDE.md) itself: nothing to copy
    userRulesFile() { return null; },

    instructionMapping() {
      return {
        nativeFiles: ['AGENTS.md', 'CLAUDE.md', '~/.claude/CLAUDE.md'],
        extraArgs: [],
        env: {},
        note: 'Grok reads AGENTS.md and, with its Claude compatibility on (the default), CLAUDE.md and ~/.claude/CLAUDE.md',
      };
    },

    // An interactive Grok asks folder trust in an untrusted folder and reads the repo's AGENTS.md only once trusted (the
    // root-owned guard runs either way). cb squad trust writes the entry; the prestart refuses an untrusted folder.
    trustSpec(_paths, platform) {
      return {
        dialogHint: 'the folder trust dialog for a folder with no trusted = true entry in ~/.grok/trusted_folders.toml',
        preseedPath: '~/.grok/trusted_folders.toml',
        preseed: grokPreseed(platform),
        extraArgs: [],
      };
    },

    disableAskSpec() {
      return { toolName: 'AskQuestion', mechanism: 'hook', target: 'kit/guard/shim-cursor.mjs' };
    },

    // Grok turns off its scan of Claude's and Cursor's MCP files by environment, but has no per-run off for servers in
    // ~/.grok/config.toml, a trusted project's .grok/config.toml or a plugin. The shim refuses every MCP tool in a seat.
    mcpGate: 'no MCP server in ~/.grok/config.toml, in an enabled plugin, or in the seat folder\'s .grok/config.toml on the seat\'s machine (check: grok mcp list from the seat\'s folder, with GROK_CLAUDE_MCPS_ENABLED=0 GROK_CURSOR_MCPS_ENABLED=0, lists none): Grok has no per-run way to drop them',
    mcpOff() {
      return {
        args: [],
        env: { GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0' },
        note: 'Claude and Cursor MCP sources are off for the run; Grok\'s own config and plugin servers are the install gate',
      };
    },
  };
  return adapter;
}

export const cursorAdapter: AgentAdapter = createCursorAdapter();
