// The board's guard extension for Pi (#4964). node kit/guard/install.mjs --agents pi writes this file to
// <installed guard>/pi-extension.js with NODE and SHIM filled in (the installed guard, never the checkout), and a Pi seat
// is started with -ne -e <that file>. tool_call sends EVERY call to the shim as {"tool","input","cwd"} on stdin, with the
// pane's env (CB_ROLE, CB_AGENT, ...), and returns { block: true } to stop it. It fails closed: the shim not starting,
// exiting non-zero, timing out or printing anything other than {} (allow) or {"decision":"block","reason":...} stops the
// call. The shim itself denies a tool it does not know. As written here (not installed) NODE is no program, so it blocks.
import { spawnSync } from 'node:child_process';

const NODE = "__CB_NODE__";
const SHIM = "__CB_SHIM__";
const TIMEOUT_MS = 15000;
const CHECK = 'run node kit/guard/install.mjs --check --agents pi';

// null to allow, else why the call is stopped
function judge(tool, input, cwd) {
  const r = spawnSync(NODE, [SHIM], { input: JSON.stringify({ tool, input, cwd }), encoding: 'utf8', env: process.env, timeout: TIMEOUT_MS, windowsHide: true });
  if (r.error || r.status !== 0) return `Blocked: the board guard did not run (${r.error ? r.error.message : `exit ${r.status}`}): ${CHECK}`;
  let out;
  try { out = JSON.parse(String(r.stdout).trim()); } catch { return `Blocked: the board guard printed something that is not its answer: ${CHECK}`; }
  if (out && typeof out === 'object' && !Array.isArray(out) && Object.keys(out).length === 0) return null;
  if (out?.decision === 'block' && typeof out.reason === 'string' && out.reason) return out.reason;
  return 'Blocked: the board guard gave no decision';
}

export default function cbGuard(pi) {
  pi.on('tool_call', async (event, ctx) => {
    let why;
    try {
      why = judge(event?.toolName, event?.input, ctx?.cwd);
    } catch (e) {
      why = `Blocked: the board guard could not read this call (${String(e?.message ?? e).slice(0, 200)})`;
    }
    return why === null ? undefined : { block: true, reason: why };
  });
  // a ! or !! line typed into the editor does not pass tool_call, so no shell line runs from a seat's pane
  pi.on('user_bash', async () => ({
    result: { output: 'Blocked: this is a board seat, and a ! line is not checked by the board guard. Ask the agent to run it, or use your own terminal.', exitCode: 1, cancelled: false, truncated: false },
  }));
}
