// cb doctor (#4352, slice 1): is this machine's cb what the release says? It compares the files with a release manifest
// (cli/release.ts), then runs the guard check and the hook-wiring check (kit/guard/install.mjs, as --check does).
// With a board address it also asks the board's worker API who this machine's key is (#4928), within 10 s.
// It writes nothing and never connects to the database or a relay, so it works on a stale worker and while the board is
// down (the key check then fails and says so).
// Installing the guard or changing ~/.claude stays Ahmed's: doctor only says what is wrong.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { GUARD_FILES, installGuard, checkWiring } from '../kit/guard/install.mjs';
import { buildManifest, compareManifest, headSha, readManifest, type Manifest } from './release.ts';
import { agentFlagsReport, realProbe, type AgentProbe } from './agent-flags.ts';
import { dotenv } from '../server/db.ts';
import { keyCmd } from './key.ts';
import { chooseTransport, readKey } from './transport.ts';

export type DoctorOptions = {
  root: string; // the checkout to check
  manifest: string | null; // the release manifest, or null: <root>/release.json when there is one
  guardTarget: string; // the installed guard every hook runs
  settingsFile: string | null; // the Claude settings holding the hook, or null to skip the wiring check
  probes?: boolean; // run the 6 probes through the hook's command (default true, as install.mjs --check does)
  agentProbe?: AgentProbe; // #4607: check each installed agent CLI's --help against its adapter's launch flags (cb doctor passes the real one)
  board?: BoardReport | null; // #4928: boardReport()'s answer, or null when this machine has no board address
};
export type BoardReport = { ok: boolean; lines: string[]; json: Record<string, unknown> };

const REPLY_MS = 10_000;
const SILENT = 'board key: until this passes, the session hooks cannot use the board and end without saying why';

/** #4928: can this machine's hooks use the board's API? null when it has no board address (it uses the database).
 *  The database address a shell may carry is set aside, as cb key check does: the sessions may not carry it. A board
 *  key is never put in a line: the only text repeated is transport.ts's, key.ts's and the board's, which hold none. */
export async function boardReport(o: { env?: Record<string, string | undefined>; file?: (key: string) => string | undefined; replyTimeoutMs?: number } = {}): Promise<BoardReport | null> {
  const env = o.env ?? process.env, file = o.file ?? dotenv;
  if (!(env.CB_BOARD_URL || file('CB_BOARD_URL'))) return null;
  const fail = (...said: string[]): BoardReport => ({ ok: false, lines: [...said.map((s) => `board key: ${s}`), SILENT], json: { ok: false, error: said.join(' ') } });
  let keyFile = '';
  try {
    const target = chooseTransport('machine', { ...env, CB_DATABASE_URL: '' }, file);
    if (target.mode !== 'api') return null;
    keyFile = target.keyFile;
    readKey(keyFile, target.url);
  } catch (e: any) {
    // a system error is the file's own: say which file and what to do
    return fail(e?.code ? `the machine key file ${keyFile} cannot be read (${e.code}): fix it, or install the key again with cb key install machine` : String(e?.message ?? e));
  }
  try {
    const { out, json } = await keyCmd(['check', 'machine'], { env, file, replyTimeoutMs: o.replyTimeoutMs ?? REPLY_MS });
    const [takes, ...wrong] = out.split('\n');
    if (wrong.length) return fail(takes!, ...wrong); // the board knows this key as another machine's
    return { ok: true, lines: [`board key: ${takes}`], json: { ok: true, ...json } };
  } catch (e: any) {
    const said = String(e?.message ?? e);
    const unheard = said.startsWith('could not check') && !said.includes('(401)');
    return fail(unheard ? `${said}; check CB_BOARD_URL and that the board is up` : said);
  }
}

const LIST = 20; // file names shown per kind; the rest are counted
const short = (s: string | null) => (s ? s.slice(0, 7) : 'unknown');
const AHMED = "the fix is Ahmed's (ask him with cb ask; never install the guard or edit ~/.claude yourself)";

function names(kind: string, list: string[]) {
  return list.slice(0, LIST).map((p) => `  ${kind}: ${p}`).concat(list.length > LIST ? [`  ... and ${list.length - LIST} more ${kind}`] : []);
}

/** The files under root against a release: one summary line, then each missing, changed, extra or outside file.
 *  Shared by cb doctor and cb update --check. Reads only. */
export function filesReport(root: string, m: Manifest, here: string | null) {
  const r = compareManifest(root, m);
  const bad = r.missing.length + r.changed.length + r.extra.length + r.outside.length;
  if (!bad) return { ok: true, files: r, lines: [`files: all ${r.total} match release ${short(m.sha)}`] };
  const at = here === m.sha ? `this checkout is at that commit, so files were changed by hand` : `this checkout is at ${short(here)}`;
  const kinds = [['missing', r.missing], ['changed', r.changed], ['extra', r.extra], ['outside', r.outside]] as const;
  const counts = kinds.filter(([, l]) => l.length).map(([k, l]) => `${l.length} ${k}`).join(', ');
  const lines = [`files: ${bad} differ from release ${short(m.sha)} (of ${r.total}; ${counts}); ${at}. Update this machine to the release`
    + (r.extra.length ? '. Extra = not in the release (a tar extract never deletes): remove it' : '')
    + (r.outside.length ? '. Outside = a link that leaves this checkout: replace it with the file' : '')];
  for (const [k, l] of kinds) lines.push(...names(k, l));
  return { ok: false, files: r, lines };
}

export function doctor(o: DoctorOptions) {
  const root = resolve(o.root);
  const lines: string[] = [];
  let problems = 0;
  const here = headSha(root);
  const json: any = { root, checkout_sha: here };

  // 1. the files against the release
  const manifestFile = o.manifest ? resolve(o.manifest) : existsSync(join(root, 'release.json')) ? join(root, 'release.json') : null;
  if (!manifestFile && here) {
    // a git checkout (the PC) with no release.json: git is its record. Its release files committed and nothing on disk
    // that git does not have is a pass; the release it serves is its own commit
    try {
      const f = filesReport(root, buildManifest(root), here);
      json.release = here;
      json.files = f.files;
      if (!f.ok) problems++;
      lines.push(...(f.ok ? [`files: a git checkout at ${short(here)}, all ${f.files.total} release files committed`] : f.lines));
    } catch (e: any) {
      problems++;
      json.files = null;
      json.files_error = String(e?.message ?? e);
      lines.push(`files: a git checkout at ${short(here)}: ${json.files_error}`);
    }
  } else if (!manifestFile) {
    problems++;
    json.files = null;
    lines.push(`files: not compared: no release.json in ${root}. Pass --manifest <file> (build one in an up-to-date clone with node cli/release.ts)`);
  } else {
    try {
      const m = readManifest(manifestFile);
      const f = filesReport(root, m, here);
      json.release = m.sha;
      json.files = f.files;
      if (!f.ok) problems++;
      lines.push(...f.lines);
    } catch (e: any) {
      problems++;
      json.files = null;
      json.files_error = String(e?.message ?? e);
      lines.push(`files: not compared: ${json.files_error}`);
    }
  }

  // 2. the installed guard against this checkout's kit/guard (install.mjs --check, files part)
  try {
    const g = installGuard(join(root, 'kit', 'guard'), o.guardTarget, { checkOnly: true });
    json.guard = g;
    if (g.ok) lines.push(`guard: ${g.target} matches this checkout (${GUARD_FILES.join(', ')})`);
    else { problems++; lines.push(`guard: ${g.target} differs from this checkout's kit/guard: ${g.drift.join(', ')}; ${AHMED}`); }
  } catch (e: any) {
    problems++;
    json.guard = { ok: false, error: String(e?.message ?? e) };
    lines.push(`guard: not checked: ${json.guard.error}`);
  }

  // 3. the hook that runs it (install.mjs --check, wiring part)
  if (o.settingsFile) {
    const w = checkWiring(o.settingsFile, o.guardTarget, { probes: o.probes ?? true });
    json.wiring = w;
    if (w.ok) lines.push(`hook: ${o.settingsFile} runs the guard, ${w.probes} probes passed`);
    else { problems++; lines.push(...w.problems.map((p: string) => `hook: ${p}`), `hook: ${AHMED}`); }
  } else json.wiring = null;

  // 4. each installed agent CLI still lists the flags its adapter launches with (#4607): --help only, never a session
  if (o.agentProbe) {
    const a = agentFlagsReport({ root, probe: o.agentProbe });
    json.agents = a.json;
    problems += a.problems;
    lines.push(...a.lines);
  } else json.agents = null;

  // 5. this machine's key to the board's API, when it has the board's address (#4928)
  if (o.board && !o.board.ok) problems++;
  lines.push(...(o.board?.lines ?? []));
  json.board = o.board?.json ?? null;

  json.ok = problems === 0;
  json.problems = problems;
  lines.push(problems ? `doctor: ${problems} ${problems === 1 ? 'check' : 'checks'} failed` : 'doctor: this machine matches the release');
  return { ok: json.ok, lines, json };
}

/** cb doctor [--root <dir>] [--manifest <file>]: this checkout by default, the guard and settings of this user. */
export async function doctorCmd(o: { root?: string; manifest?: string }) {
  const r = doctor({
    board: await boardReport(),
    root: o.root ?? resolve(import.meta.dirname, '..'),
    manifest: o.manifest ?? null,
    guardTarget: join(homedir(), '.claude-board', 'guard'),
    settingsFile: join(homedir(), '.claude', 'settings.json'),
    agentProbe: realProbe,
  });
  return { out: r.lines.join('\n'), json: r.json, code: r.ok ? 0 : 1 };
}
