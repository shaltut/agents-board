// The Pi coding agent CLI (`pi`, @earendil-works/pi-coding-agent) adapter (#4964). Pure: no database, no files.
// Delivery and liveness go through herdr (`herdr agent prompt` / `herdr agent get`), like Codex and agy; the board's
// guard extension (~/.claude-board/guard/pi-extension.js, slice 1) is the fence, loaded via `-e`.
// Per Ahmed Q3272 + Q3277: production Pi seats use the owner's Pi setup (default ~/.pi/agent — no PI_CODING_AGENT_DIR set
// by buildLaunch, and no -ne so the owner's global extensions like key rotation load); project-local .pi files are refused
// both by --no-approve and by seat-prestart.ts. Verified in Pi 1.7.0 dist/core/extensions/runner.js (emitToolCall) and live:
// -e extensions load first, any tool_call { block: true } short-circuits and wins, and a later extension cannot undo it.
import { join } from 'node:path';
import { execFile, type ExecFileException } from 'node:child_process';
import { classifyAgentGet, type Runner } from '../squad-up.ts';
import { checkedEffort } from './effort.ts';
import { stripClaudeOnly, withNoPrompt } from './env.ts';
import type { AgentAdapter, AgentState, DeliveryResult, DisableAskSpec, LaunchInput, QuotaSignal, SeatHandle } from './types.ts';
import { partResume, refuseTooBig, sendInParts } from './herdr-prompt.ts';

/** Pinned Pi CLI version: prestart refuses any other until live guard cases are re-verified on an upgrade. */
export const PI_VERSION = '1.7.0';
/** provider/model (same shape as OpenCode and cb._check_model for pi). */
export const PI_MODEL = /^[a-z0-9][a-z0-9._-]{0,31}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
/** Built-in tools enabled for a Pi seat; notably excludes powershell (starts with -ExecutionPolicy Bypass). */
export const PI_TOOLS = 'read,bash,edit,write,grep,find,ls';
/** Installed guard extension path. Pi expands `~` in `-e` (verified live on 1.7.0 Windows), so one path works on every machine. */
export const PI_EXTENSION_PATH = '~/.claude-board/guard/pi-extension.js';
/** Default session storage outside any repo: Pi reads a project's sessionDir before trust. */
export const PI_DEFAULT_SESSION_DIR = '~/.pi/agent/sessions';

const CLAUDE_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'fable']);
const STATES = new Set<string>(['idle', 'working', 'blocked', 'done']);
const trimSlash = (s: string) => s.replace(/[\/\\]+$/, '');
const ok = (r: { status: number | null; error?: unknown }) => r.status === 0 && !r.error;

/** Throws on a model Pi cannot be given. '' is allowed: no --model, Pi's own default. */
export function checkPiModel(model: string): void {
  if (model === '') return;
  if (CLAUDE_ALIASES.has(model.toLowerCase())) throw new Error(`pi model "${model}" is a Claude alias: give provider/model (pi --list-models)`);
  if (!PI_MODEL.test(model)) throw new Error(`pi model must be provider/model (got ${JSON.stringify(model)})`);
}

type PiRunner = (...args: Parameters<Runner>) => ReturnType<Runner> | Promise<ReturnType<Runner>>;
// #5168: a prompt can wait for 10-15 s. Keep the event loop free so the relay's 2 s seat-lock heartbeat still runs,
// including when one inbox read contains several separate submissions. Tests may still inject a synchronous runner.
type ExecFile = (file: string, args: string[], opts: { encoding: 'utf8'; timeout: number; windowsHide: boolean },
  cb: (error: ExecFileException | null, stdout: string, stderr: string) => void) => unknown;
/** The real runner; exec is execFile, or a stand-in in tests. */
export const herdrRunner = (exec: ExecFile = execFile as ExecFile): PiRunner => (machine, args, timeout = 15_000) => new Promise<ReturnType<Runner>>((resolve) => {
  try {
    exec('herdr', [...(machine ? ['--machine', machine] : []), ...args], { encoding: 'utf8', timeout, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve({ status: 0, stdout, stderr });
        // A killed child can also report a numeric exit code. It is still an uncertain submission, not a refusal.
        if (!error.killed && typeof error.code === 'number') return resolve({ status: error.code, stdout, stderr });
        resolve({ status: null, stdout, stderr,
          // execFile's error.message may include the whole argv (the prompt). Keep only the system code or signal.
          error: error.killed ? Object.assign(new Error('herdr timed out'), { code: 'ETIMEDOUT' })
            : Object.assign(new Error(`herdr failed (${error.code ?? error.signal ?? 'unknown'})`), { code: error.code }) });
      });
  } catch (e) {
    // #6702: execFile throws at once, with no callback, when the system refuses the command line (E2BIG, ENAMETOOLONG).
    // Resolved the way spawnSync reports it, so refuseTooBig sees the code and the relay stops trying the same push.
    // Code only: the thrown message is "spawn <code>" today, but nothing promises it leaves the argv out.
    const code = (e as NodeJS.ErrnoException)?.code;
    resolve({ status: null, error: Object.assign(new Error(`herdr could not start (${code ?? 'unknown'})`), { code }) });
  }
});

const runHerdr = herdrRunner();

export function createPiAdapter(run: PiRunner = runHerdr): AgentAdapter {
  const resume = partResume(); // #6702: a retry after a failed part goes on from that part
  // One submission, waited for until the turn starts (or blocks).
  const submit = async (seat: SeatHandle, name: string, text: string): Promise<DeliveryResult> => {
    const r = await run(seat.herdr ?? null, ['agent', 'prompt', name, text,
      '--wait', '--until', 'working', '--until', 'blocked', '--timeout', '10000'], 15_000);
    refuseTooBig(r);
    if (!ok(r)) {
      const codes = [r.stderr, r.stdout].flatMap((output) => {
        const text = String(output ?? '');
        // Herdr can print a log line before/after its JSON, or pretty-print it. Only match a code field or a bare
        // code line: prose such as "invalid option: timeout" is still a real refusal, not an uncertain submission.
        return [...text.split(/\r?\n/).map((line) => line.trim()),
          ...Array.from(text.matchAll(/"code"\s*:\s*"(agent_prompt_stalled|timeout)"/g), (m) => m[1])];
      });
      if (codes.includes('agent_prompt_stalled')) return { unconfirmed: 'stalled' } as const;
      if ((r.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' || codes.includes('timeout'))
        return { unconfirmed: 'timeout' } as const;
    }
    if (!ok(r)) throw new Error(`herdr agent prompt failed (exit ${r.status}): ${String(r.error?.message ?? r.stderr ?? '').replace(/\s+/g, ' ').slice(0, 120)}`);
  };
  const adapter: AgentAdapter = {
    kind: 'pi',
    relayStart: 'pane-prestart',

    // `herdr agent start <name> --kind pi --pane <pane> -- <args>`.
    // `--no-mcp` disables Pi's built-in MCP extension; `-e` loads the installed cb guard extension first (no `-ne`, so
    // the owner's global extensions such as key rotation still load per Q3277); `--no-approve` ignores project-local .pi
    // files (and seat-prestart refuses a seat folder holding them); `--session-dir` keeps transcripts outside the repo.
    buildLaunch(l: LaunchInput) {
      checkPiModel(l.model);
      const effort = checkedEffort('pi', l.name, l.effort);
      const env = withNoPrompt(stripClaudeOnly(l.env));
      env.PI_OFFLINE = '1'; // no version or catalog network calls at start
      return {
        kind: 'pi',
        args: [
          ...adapter.mcpOff(l.board).args,
          '-e', PI_EXTENSION_PATH,
          '--no-approve',
          '--no-skills',
          '--no-prompt-templates',
          '--tools', PI_TOOLS,
          '--session-dir', PI_DEFAULT_SESSION_DIR,
          ...(l.model ? ['--model', l.model] : []),
          ...(effort ? ['--thinking', effort] : []),
        ],
        env,
        prestart: { args: [] },
      };
    },

    // #5158: a plain prompt confirms only the write. Wait briefly for working/blocked, not the end of a turn (a busy
    // seat takes a steer). A stall/timeout may have left text in the editor: report it without a second paste.
    // Message text is never logged or included in the error.
    // #6667: a long text goes in parts (one herdr argument has a size limit), each waited for on its own.
    // #6702: a part that comes back unconfirmed (stalled or timed out) does not stop the rest: the parts after it still go
    // out, each with its own wait, and the relay reports the first unconfirmed one once. If part 2 stalled because the
    // turn never started, parts 3.. may queue behind it in Pi's editor; none is pasted twice.
    async deliver(seat: SeatHandle, text: string, opts?: { raw?: boolean }) {
      if (!seat.herdrName) throw new Error('no herdr name for this pi seat');
      const name = seat.herdrName;
      return sendInParts(text, opts?.raw, (part) => submit(seat, name, part), { state: resume, seat: seat.machine + '/' + name });
    },

    // `herdr agent get`: exit 0 running, agent_not_found gone, anything else counts as alive.
    async isAlive(seat: SeatHandle) {
      if (!seat.herdrName) return false;
      return classifyAgentGet(await run(seat.herdr ?? null, ['agent', 'get', seat.herdrName], 10_000)) !== 'absent';
    },

    async readStatus(_seat, herdrAgent) {
      const s = herdrAgent?.agent_status ?? '';
      const state: AgentState = STATES.has(s) ? (s as AgentState) : 'unknown';
      return { state, safeToClose: state === 'idle' || state === 'done' };
    },

    // `/quit` closes Pi's TUI. The supervisor confirms closure through isAlive.
    async close(seat: SeatHandle, runner) {
      if (!seat.herdrName) return 'failed';
      return ok(runner(seat.herdr ?? null, ['agent', 'prompt', seat.herdrName, '/quit'], 30_000)) ? 'sent' : 'failed';
    },

    // Pi's quota/rate-limit wording is unknown until captured live: never trigger automatic backup switching yet (#4787).
    atQuotaBanner: () => false,
    detectQuotaStop: (): QuotaSignal | null => null,

    guardInstallSpec(boardDir) {
      return {
        targetPath: PI_EXTENSION_PATH,
        shimFile: `${trimSlash(boardDir)}/kit/guard/shim-pi.mjs`,
        matchers: { win32: '.*', darwin: '.*', linux: '.*' },
        notes: 'Pi extension installed under ~/.claude-board/guard/pi-extension.js (loaded first via -e); intercepts every tool_call through shim-pi.mjs (fail closed on unknown tools or errors; any block short-circuits) and blocks user_bash (! shell lines)',
      };
    },

    userRulesFile(home: string, env: NodeJS.ProcessEnv) {
      return join(env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'), 'AGENTS.md');
    },

    instructionMapping() {
      return {
        nativeFiles: ['AGENTS.md', 'CLAUDE.md', '~/.pi/agent/AGENTS.md'],
        extraArgs: [],
        env: {},
        note: 'Pi reads AGENTS.md and CLAUDE.md natively from the working folder, parents, and ~/.pi/agent (PI_CODING_AGENT_DIR)',
      };
    },

    trustSpec() {
      return {
        dialogHint: 'none expected: Pi runs with --no-approve (ignores project-local .pi files) and --session-dir outside the repo',
        extraArgs: [],
      };
    },

    disableAskSpec(): DisableAskSpec {
      return { toolName: 'none', mechanism: 'hook', target: 'kit/guard/shim-pi.mjs' };
    },

    // `--no-mcp` disables Pi's built-in MCP extension (disabledBuiltinExtensions: ["mcp"]) for this run: no CB_MCP_GATE_OK step.
    mcpGate: null,
    mcpOff() {
      return {
        args: ['--no-mcp'],
        env: {},
        note: '--no-mcp disables Pi\'s built-in MCP extension for this run; global user extensions stay loaded per Q3277 (shim-pi still blocks any unrecognized/MCP tool)',
      };
    },
  };
  return adapter;
}

export const piAdapter: AgentAdapter = createPiAdapter();
