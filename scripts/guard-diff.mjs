#!/usr/bin/env node
// The guard differential (#7270, Q4265): judge a corpus of command strings with two copies of kit/ (a base, usually main, and a head) and count
// what the head newly allows (looser) and newly refuses (stricter). A reviewer may GO a stricter-only guard PR when looser is 0. Pure: every string
// is only asked of evaluate(), none is run.
//
//   node scripts/guard-diff.mjs --base origin/main [--head .] [--tests] [--corpus rows.json ...] [--roles builder,reviewer,lead]
//                               [--shells bash,none,powershell] [--show 10] [--json] [--fail-looser]
// exit: 0; 1 with --fail-looser and a looser row; 2 for a bad argument; 3 when the run is incomplete (no row judged, or one side threw on any ask)
//
// --base, --head   a git ref or sha (its kit/ tree is read with git show, nothing is checked out), or a folder that holds kit/guard/core.mjs
//                  (head defaults to this checkout, ".")
// --tests          every string literal of test/guard*.test.ts and test/agents.test.ts as a command (the default when no --corpus is given);
//                  --tests-dir picks another folder. Only literals: a command built with + or a ${} is not one (the corpus file covers those)
// --corpus FILE    JSON: an array of strings, or {"product": [[..], [..]], "join": "\n"} (every combination, one part from each list, joined),
//                  or an .mjs whose default export is an array or a function returning one. Repeat it to add more
// --repo DIR      the git repository refs are read from, and what "." means (default: the repository this script is in)
// --roles, --shells  what to ask each row as (default builder, reviewer, lead; bash, none, powershell; "none" is no shell named, no role is "-")
// --show N         the first N looser rows per role (default 10); --json prints one JSON object; --fail-looser exits 1 when looser > 0
// --scripts PATH   separate mode: judge .sh files in a directory tree or a newline-separated list (relative to the list).
//                  Exit 1 for a new refusal or a head over 3 CPU seconds or twice the base, 3 for an incomplete run.
// --transcripts HOURS  compare recent Claude Code and Codex shell calls (builder by default, or --roles).
//                  Only counts and refusal categories are printed unless --show-commands is supplied.
import { transcriptCommands } from './guard-transcripts.mjs';
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const opt = (name) => { const v = []; for (let i = 0; i < args.length; i++) if (args[i] === `--${name}`) v.push(args[++i]); return v; };
const flag = (name) => args.includes(`--${name}`);
const fail = (msg) => { console.error(`guard-diff: ${msg}`); process.exit(2); };
const base = opt('base')[0];
if (!base) fail('--base <ref|sha|folder> is required (for example --base origin/main)');
const head = opt('head')[0] ?? '.';
const roles = (opt('roles')[0] ?? 'builder,reviewer,lead').split(',').map((r) => (r === '-' ? null : r));
const shells = (opt('shells')[0] ?? 'bash,none,powershell').split(',').map((s) => (s === 'none' ? undefined : s));
const show = Number(opt('show')[0] ?? 10);
const REPO = resolve(opt('repo')[0] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));

// Each side runs from a copy of its own kit/ tree in a temp folder of its own, so no module, relative import or helper is shared: two arguments
// that resolve to one folder (or a ref against itself) still make two independent module graphs. The folder is on the cleanup list before anything is
// written to it, and removed when the run ends. A side is one of: "." (this repository's working tree, labelled by the HEAD it stands on), a folder
// holding kit/guard/core.mjs (or core.mjs itself), or a git ref: resolved to a commit ONCE, and every file is read from that commit, so the label
// and the tree it names cannot differ however the ref moves while the run goes
const copies = [];
process.on('exit', () => { for (const d of copies) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp folder */ } } });
const gitIn = (a, buf) => execFileSync('git', ['-C', REPO, ...a], { maxBuffer: 1 << 28, ...(buf ? {} : { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) });
const holdsKit = (dir) => existsSync(join(dir, 'kit', 'guard', 'core.mjs')) ? join(dir, 'kit') : existsSync(join(dir, 'core.mjs')) ? dir : null;
async function load(ref) {
  const own = mkdtempSync(join(tmpdir(), 'guard-diff-'));
  copies.push(own);
  const to = join(own, 'kit');
  let label;
  if (ref === '.') { // (checked first: in a checkout "." also holds kit/guard/core.mjs, and is not "a folder")
    const here = holdsKit(REPO);
    if (!here) fail(`${REPO} holds no kit/guard/core.mjs: --head . needs a checkout (or name a ref or a folder)`);
    let head;
    try { head = gitIn(['rev-parse', '--verify', 'HEAD^{commit}']).trim(); } catch { head = null; }
    label = head ? `${head} + the working tree` : 'the working tree (no git)';
    cpSync(here, to, { recursive: true });
  } else if (holdsKit(resolve(ref))) {
    cpSync(holdsKit(resolve(ref)), to, { recursive: true });
    label = 'folder';
  } else {
    let sha;
    try { sha = gitIn(['rev-parse', '--verify', `${ref}^{commit}`]).trim(); } catch { fail(`${ref} is no git ref and no folder holding kit/guard/core.mjs`); }
    for (const f of gitIn(['ls-tree', '-r', '--name-only', sha, 'kit']).split('\n').filter(Boolean)) {
      mkdirSync(dirname(join(own, f)), { recursive: true });
      writeFileSync(join(own, f), gitIn(['show', `${sha}:${f}`], true));
    }
    label = sha;
  }
  const core = existsSync(join(to, 'guard', 'core.mjs')) ? join(to, 'guard', 'core.mjs') : join(to, 'core.mjs');
  return { mod: await import(pathToFileURL(core).href), label };
}

// every string literal of a source file (', ", and a template without ${}), comments and regex literals stepped over; one pass. A regex literal
// starts at a / where a value can start (after = ( , : ; [ ! & | ? { } + - * % < > ~ ^ or return, typeof and the like): its quotes open nothing. A
// quote that does not close on its line is one character, and the scan goes on after it, so a string that follows is still read
const REGEX_AFTER = /(?:^|[=(,:;[!&|?{}+\-*%<>~^]|(?:^|[^\w$.])(?:return|typeof|case|in|of|void|delete|throw|new|yield|await))\s*$/;
function literalsOf(src) {
  const out = [];
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
    if (c === '/' && REGEX_AFTER.test(src.slice(Math.max(0, i - 14), i))) {
      let j = i + 1, cls = false;
      for (; j < src.length && src[j] !== '\n'; j++) {
        if (src[j] === '\\') j++;
        else if (src[j] === '[') cls = true;
        else if (src[j] === ']') cls = false;
        else if (src[j] === '/' && !cls) break;
      }
      i = src[j] === '/' ? j + 1 : i + 1;
      continue;
    }
    if (c !== "'" && c !== '"' && c !== '`') { i++; continue; }
    let j = i + 1;
    while (j < src.length && src[j] !== c && (c === '`' || src[j] !== '\n')) j += src[j] === '\\' ? 2 : 1;
    if (src[j] === c) {
      const lit = src.slice(i, j + 1);
      if (!(c === '`' && lit.includes('${'))) { try { const v = new Function(`return ${lit}`)(); if (typeof v === 'string' && v.length >= 2) out.push(v); } catch { /* not a literal */ } }
      i = j + 1;
    } else i = i + 1;
  }
  return out;
}
async function corpusOf() {
  const rows = [];
  const files = opt('corpus');
  if (flag('tests') || !files.length) {
    const dir = resolve(opt('tests-dir')[0] ?? join(process.cwd(), 'test'));
    if (!existsSync(dir)) fail(`${dir} does not exist (--tests-dir)`);
    for (const f of readdirSync(dir).sort()) if (/^(?:guard[\w.-]*|agents)\.test\.ts$/.test(f) && statSync(join(dir, f)).isFile()) rows.push(...literalsOf(readFileSync(join(dir, f), 'utf8')));
  }
  for (const f of files) {
    if (f.endsWith('.mjs')) { const m = (await import(pathToFileURL(resolve(f)).href)).default; rows.push(...(typeof m === 'function' ? await m() : m)); continue; }
    const j = JSON.parse(readFileSync(f, 'utf8'));
    if (Array.isArray(j)) { rows.push(...j); continue; }
    let all = j.product[0];
    for (const list of j.product.slice(1)) all = all.flatMap((a) => list.map((b) => a + (j.join ?? '') + b));
    rows.push(...all);
  }
  return [...new Set(rows.filter((r) => typeof r === 'string' && r.length))];
}

function scriptFiles(source) {
  if (!source || !existsSync(source)) fail('--scripts needs a directory or a list of .sh paths');
  if (statSync(source).isDirectory()) {
    return readdirSync(resolve(source), { recursive: true, withFileTypes: true })
      .filter(f => f.isFile() && f.name.endsWith('.sh')).map(f => join(f.parentPath, f.name)).sort();
  }
  if (!statSync(source).isFile() || source.endsWith('.sh')) fail('--scripts expects a list file or directory');
  const files = readFileSync(source, 'utf8').split(/\r?\n/).filter(Boolean).map(f => resolve(dirname(source), f));
  if (files.some(f => !f.endsWith('.sh') || !statSync(f, { throwIfNoEntry: false })?.isFile())) fail('invalid .sh path in script list');
  return [...new Set(files)];
}

function judgeCommand(core, request, requireReader = false) {
  const start = process.cpuUsage();
  let answer = 'error', reason = 'evaluation failed';
  try {
    const readScript = core.scriptReader?.(request.cwd, { readFileSync, statSync, resolve, openSync, readSync, closeSync }) ?? null;
    if (requireReader && typeof readScript !== 'function') throw new Error('whole-script comparison requires a script reader');
    const result = core.evaluate({ tool: 'shell', freshShell: true, ...request, readScript });
    if (typeof result.allow === 'boolean' && !(result.kind === 'input' && /^guard error \(/.test(result.reason))) {
      answer = result.allow ? 'allow' : 'refuse';
      // Free-form guard reasons can quote source. Only print the guard's fixed refusal categories.
      reason = result.allow ? 'allowed' : ['role', 'dangerous', 'input', 'ask'].includes(result.kind) ? result.kind : 'guard refusal';
    }
  } catch { /* Exception text can also contain script text. */ }
  const { user, system } = process.cpuUsage(start);
  return { answer, reason, cpuMs: (user + system) / 1000 };
}

async function compareScripts() {
  if (opt('scripts').length !== 1 || ['roles', 'shells', 'corpus', 'tests', 'tests-dir'].some(flag))
    fail('--scripts takes one source and judges all five roles as bash');
  const files = scriptFiles(opt('scripts')[0]);
  const [a, b] = await Promise.all([load(base), load(head)]);
  const report = { baseSha: a.label, headSha: b.label, scripts: files.length, asks: 0, errors: 0, findings: [] };
  let regression = false;
  for (const file of files) for (const role of ['builder', 'reviewer', 'architect', 'qa', 'lead']) {
    const request = { command: "bash '" + file.replaceAll("'", "'\\''") + "'", cwd: dirname(file), role, shell: 'bash',
      protectedBranches: ['main', 'master'], hosts: [] };
    const before = judgeCommand(a.mod, request, true), after = judgeCommand(b.mod, request, true);
    report.asks++;
    const error = before.answer === 'error' || after.answer === 'error';
    if (error) report.errors++;
    const slow = after.cpuMs > 3000 || after.cpuMs > 2 * before.cpuMs;
    if (slow || error || before.answer !== after.answer) {
      report.findings.push({ file, role, base: before, head: after, slow });
      if (slow || after.answer === 'refuse' || flag('fail-looser')) regression = true;
    }
  }
  const incomplete = !report.asks || report.errors > 0;
  if (flag('json')) console.log(JSON.stringify({ base, head, incomplete, ...report }));
  else {
    console.log(`guard-diff: ${base} (${a.label}) to ${head} (${b.label}), ${report.scripts} scripts, ${report.asks} comparisons`);
    for (const f of report.findings) console.log(`${JSON.stringify(f.file)} ${f.role}: ${f.base.answer} (${f.base.reason}) -> ${f.head.answer} (${f.head.reason}); CPU ${f.base.cpuMs} -> ${f.head.cpuMs} ms${f.slow ? ' SLOW' : ''}`);
    if (incomplete) console.log(`INCOMPLETE: ${report.asks} comparisons, ${report.errors} errors`);
  }
  process.exitCode = incomplete ? 3 : regression ? 1 : 0;
}

async function compareTranscripts() {
  const hours = Number(opt('transcripts')[0]);
  if (opt('transcripts').length !== 1 || !Number.isFinite(hours) || hours <= 0 ||
      ['scripts', 'tests', 'tests-dir', 'corpus', 'shells'].some(flag)) fail('--transcripts needs one positive number of hours and uses the recorded shell');
  const [a, b] = await Promise.all([load(base), load(head)]);
  const corpus = await transcriptCommands(hours);
  const report = { baseSha: a.label, headSha: b.label, commands: 0, same: 0, looser: 0, stricter: 0,
    missingCwd: corpus.missingCwd, errors: corpus.errors, slow: 0, byReason: {} };
  if (flag('show-commands')) report.findings = [];
  const env = process.env;
  const shared = { protectedBranches: (env.CB_PROTECTED_BRANCHES ?? '').split(',').map(s => s.trim()).filter(Boolean),
    caps: env.CB_CAPS, allowAsk: env.CB_ALLOW_ASK === '1', deployHost: env.VPS };
  const host = hostname(), interfaces = networkInterfaces();
  const oldHosts = a.mod.localHosts(host, interfaces), newHosts = b.mod.localHosts(host, interfaces);
  for (const { command, cwd, tool } of corpus.rows) {
    report.commands++;
    const hook = tool === 'Codex'
      ? { shell: process.platform === 'win32' ? 'powershell' : 'bash', stdin: true, agent: env.CB_AGENT?.trim() || null }
      : { shell: tool === 'PowerShell' ? 'powershell' : 'bash', psTool: tool === 'PowerShell' };
    for (const role of flag('roles') ? roles : ['builder']) {
      const request = { ...shared, ...hook, command, cwd, role };
      const old = judgeCommand(a.mod, { ...request, hosts: oldHosts });
      const next = judgeCommand(b.mod, { ...request, hosts: newHosts });
      if (next.cpuMs > 5000) report.slow++;
      if (old.answer === 'error' || next.answer === 'error') { report.errors++; continue; }
      if (old.answer === next.answer) report.same++;
      else if (next.answer === 'allow') report.looser++;
      else {
        report.stricter++;
        report.byReason[next.reason] = (report.byReason[next.reason] ?? 0) + 1;
        report.findings?.push({ command, cwd, tool, shell: hook.shell, role, reason: next.reason });
      }
    }
  }
  if (flag('json')) console.log(JSON.stringify(report));
  else {
    for (const [k, v] of Object.entries(report)) {
      if (k !== 'findings') console.log(k, JSON.stringify(v));
    }
    for (const row of report.findings ?? []) console.log(JSON.stringify(row));
  }
  process.exitCode = (!report.commands && !report.missingCwd) || report.errors ? 3 : report.stricter || (flag('fail-looser') && report.looser) ? 1 : 0;
}

if (flag('transcripts')) await compareTranscripts();
else if (flag('scripts')) await compareScripts();
else await compareLiterals();

async function compareLiterals() {
  const [A, B, corpus] = await Promise.all([load(base), load(head), corpusOf()]);
  const ask = (m, command, role, shell) => {
    try { return m.mod.evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }).allow === true ? 'allow' : 'refuse'; } catch { return 'error'; }
  };
  const tally = { baseSha: A.label, headSha: B.label, corpus: opt('corpus').length ? opt('corpus').join(',') + (flag('tests') ? ' + tests' : '') : 'tests', rows: corpus.length, asks: 0, looser: 0, stricter: 0, same: 0, errors: 0, byRole: {}, looserRows: {} };
  for (const command of corpus) for (const role of roles) for (const shell of shells) {
    const a = ask(A, command, role, shell), b = ask(B, command, role, shell), r = role ?? '-';
    const by = (tally.byRole[r] ??= { looser: 0, stricter: 0 });
    tally.asks++;
    if (a === 'error' || b === 'error') { tally.errors++; continue; }
    if (a === 'refuse' && b === 'allow') {
      tally.looser++; by.looser++;
      const list = (tally.looserRows[r] ??= []);
      if (list.length < show) list.push(`${shell ?? 'none'}: ${JSON.stringify(command).slice(0, 300)}`);
    } else if (a === 'allow' && b === 'refuse') { tally.stricter++; by.stricter++; } else tally.same++;
  }
  // a run that judged nothing, or in which one side threw, cannot certify a zero: exit 3, with or without --fail-looser
  const incomplete = tally.asks === 0 || tally.errors > 0;
  if (flag('json')) console.log(JSON.stringify({ base, head, incomplete, ...tally }));
  else {
    console.log(`guard-diff: base ${base} = ${tally.baseSha}\n            head ${head} = ${tally.headSha}\n            corpus ${tally.corpus}: ${tally.rows} rows x ${roles.length} roles x ${shells.length} shells = ${tally.asks} asks`);
    console.log(`looser ${tally.looser}, stricter ${tally.stricter}, same ${tally.same}, errors ${tally.errors} (one side threw)`);
    if (incomplete) console.log(`INCOMPLETE: ${tally.asks === 0 ? 'no row was judged' : `${tally.errors} asks threw`}: this run certifies nothing`);
    for (const [r, v] of Object.entries(tally.byRole)) console.log(`  ${r}: looser ${v.looser}, stricter ${v.stricter}`);
    for (const [r, list] of Object.entries(tally.looserRows)) for (const row of list) console.log(`LOOSER ${r}/${row}`);
  }
  if (incomplete) process.exit(3);
  if (flag('fail-looser') && tally.looser > 0) process.exit(1);
}
