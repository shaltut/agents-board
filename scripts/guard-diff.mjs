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
// --roles, --shells  what to ask each row as (default builder, reviewer, lead; bash, none, powershell; "none" is no shell named, no role is "-")
// --show N         the first N looser rows per role (default 10); --json prints one JSON object; --fail-looser exits 1 when looser > 0
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// the kit/ tree of a ref, written to a temp folder (git show, no checkout and no tar): the guard imports nothing outside kit/
function kitOf(ref) {
  if (existsSync(join(resolve(ref), 'kit', 'guard', 'core.mjs'))) return join(resolve(ref), 'kit');
  if (existsSync(join(resolve(ref), 'core.mjs'))) return resolve(ref);
  const git = (a, buf) => execFileSync('git', ['-C', REPO, ...a], { maxBuffer: 1 << 28, ...(buf ? {} : { encoding: 'utf8' }) });
  let sha;
  try { sha = git(['rev-parse', '--verify', `${ref}^{commit}`]).trim(); } catch { fail(`${ref} is no git ref and no folder holding kit/guard/core.mjs`); }
  const dir = mkdtempSync(join(tmpdir(), `guard-diff-${sha.slice(0, 8)}-`));
  for (const f of git(['ls-tree', '-r', '--name-only', sha, 'kit']).split('\n').filter(Boolean)) {
    const to = join(dir, f);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, git(['show', `${sha}:${f}`], true));
  }
  return join(dir, 'kit');
}
// each side runs from a copy of its own kit/ tree in a folder of its own, so no module, relative import or helper is shared: two arguments that
// resolve to one folder (or a ref against itself) still make two independent module graphs. The copies are removed when the run ends
const copies = [];
process.on('exit', () => { for (const d of copies) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp folder */ } } });
const load = async (ref) => {
  const kit = ref === '.' ? join(REPO, 'kit') : kitOf(ref);
  const own = mkdtempSync(join(tmpdir(), 'guard-diff-side-'));
  copies.push(own);
  cpSync(kit, join(own, 'kit'), { recursive: true });
  const core = existsSync(join(own, 'kit', 'guard', 'core.mjs')) ? join(own, 'kit', 'guard', 'core.mjs') : join(own, 'kit', 'core.mjs');
  return import(pathToFileURL(core).href);
};
// what a count is about, stated with it: the commit of a ref (or "folder"), so a count is never read against another base
const shaOf = (ref) => {
  if (existsSync(join(resolve(ref), 'kit', 'guard', 'core.mjs')) || existsSync(join(resolve(ref), 'core.mjs'))) return 'folder';
  try { return execFileSync('git', ['-C', REPO, 'rev-parse', '--verify', `${ref === '.' ? 'HEAD' : ref}^{commit}`], { encoding: 'utf8' }).trim() + (ref === '.' ? ' (+ the working tree)' : ''); } catch { return 'unknown'; }
};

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

const [A, B, corpus] = await Promise.all([load(base), load(head), corpusOf()]);
const ask = (m, command, role, shell) => {
  try { return m.evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }).allow === true ? 'allow' : 'refuse'; } catch { return 'error'; }
};
const tally = { baseSha: shaOf(base), headSha: shaOf(head), corpus: opt('corpus').length ? opt('corpus').join(',') + (flag('tests') ? ' + tests' : '') : 'tests', rows: corpus.length, asks: 0, looser: 0, stricter: 0, same: 0, errors: 0, byRole: {}, looserRows: {} };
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
