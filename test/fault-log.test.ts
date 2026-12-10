// #4535: the local fault log. Every test points CB_FAULTS_HOME (and HOME/USERPROFILE) at a temp folder: nothing here
// may write to this machine's real log.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { API, REFUSED, boardAt, freshDb, inRun } from './cb-run.ts';
import { noTestDb } from './helpers.ts';
import { mask, tmplOf, buildLine, writeFault, readFaults, releaseOf, wordsDrift, wordsText, parseWords, literals, buildWords, faultsOn, CAP_BYTES, sourceFiles, unterminated } from '../kit/fault-line.mjs';
import { argvShape, kindOf } from '../cli/fault-hook.ts';

const NO_DB = await noTestDb(); // #7277: false, or why the rows that open the test database skip here
const clients: any[] = [];
const temps: string[] = [];
after(async () => { await Promise.all(clients.map((c) => c.end())); for (const t of temps) rmSync(t, { recursive: true, force: true }); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'cb-faults-')); temps.push(d); return d; };

/** cb with its own fault home and home folder; returns the lines it wrote. */
function cb(args: string[], env: Record<string, string> = {}, home = temp()) {
  const run = inRun('cli/cb.ts', { CB_ACTOR: 'W9@testbox', HERDR_PANE_ID: '', CB_MACHINE: 'testbox', CB_AGENT: '',
    CLAUDE_CODE_MESSAGING_SOCKET: '', CB_FAULTS_HOME: join(home, 'faults'), HOME: home, USERPROFILE: home, CB_FAULT_SLOW_MS: '', ...env }, args);
  const r = spawnSync(process.execPath, [run.script, ...args], { encoding: 'utf8', timeout: 60_000, cwd: run.cwd, env: run.env });
  return { code: r.status, out: r.stdout, err: r.stderr, home, lines: lines(join(home, 'faults')) };
}
function lines(dir: string): any[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir).filter((n) => n.endsWith('.jsonl')).flatMap((n) => readFileSync(join(dir, n), 'utf8').split('\n').filter(Boolean).map((s) => JSON.parse(s)));
}
const allText = (dir: string) => existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir, { recursive: true } as any).map((n: any) => { try { return readFileSync(join(dir, String(n)), 'utf8'); } catch { return ''; } }).join('\n') : '';

test('canaries: no argument value, flag value, URL part, path or environment value reaches the fault log', { skip: NO_DB }, async () => {
  const sql = await freshDb(); clients.push(sql);
  const rnd = () => `zq${createHash('sha1').update(String(Math.random())).digest('hex').slice(0, 10)}`;
  const C = Array.from({ length: 8 }, rnd);
  // a title made only of cb's own words: random strings alone would pass while real titles leaked
  const words = 'show next card mine';
  const home = temp();
  const env = { FOO_TOKEN: C[0]!, CB_EXTRA: `${C[1]} ${words}` };
  const runs = [
    ['show', '--bogus', C[2]!, words],
    ['frob', C[3]!, words],
    ['show', words],
    ['move', '987654', 'done', `${words} ${C[4]}`],
    ['add', words.split(' ')[0]!, words, '-b', C[5]!, '--title', `${C[6]} ${words}`, '--as', `${C[7]}@testbox`, '-s', `${C[0]}x`],
    ['bug', 'board', `C:\\Users\\${C[1]}\\x`, '-b', `/home/${C[2]}/y 10.1.2.3 user:${C[3]}@host.example`],
  ];
  for (const a of runs) cb(a, env, home);
  // the board URL carries a user and a password; local and refused, so it fails fast (refused, not a retry wait)
  // an API board's address takes no user: one with a user is refused before anything is sent, one with a path is dialled
  const secret: Record<string, string>[] = API
    ? [boardAt(`http://127.0.0.1:1/${C[6]}`), { CB_BOARD_URL: `https://${C[4]}:${C[5]}@board.invalid/${C[6]}` }]
    : [{ CB_DATABASE_URL: `postgres://${C[4]}:${C[5]}@127.0.0.1:1/${C[6]}` }];
  for (const board of secret) cb(['show', '42'], { ...env, ...board }, home);
  const text = allText(join(home, 'faults'));
  assert.doesNotMatch(text, /cbk1_/, 'a board key reached the fault log');
  const ls = lines(join(home, 'faults'));
  assert.ok(ls.length >= 6, `expected a line per failing run, got ${ls.length}`);
  for (const c of C) assert.ok(!text.includes(c), `canary ${c} leaked into the fault log`);
  assert.ok(!text.includes(words), 'a title of dictionary words leaked');
  for (const leak of ['10.1.2.3', 'Users', 'home/', 'host.example', '987654']) assert.ok(!text.includes(leak), `${leak} leaked`);
  for (const l of ls) assert.equal(l.flags.every((f: string) => /^[a-z][a-z0-9-]*$/.test(f)), true);
  assert.deepEqual(ls.find((l) => l.cmd === 'add')?.flags, ['as', 'body', 'status', 'title']);
});

test('mask: values echoed unquoted, quoted spans and words outside cb\'s source become ‹v›; numbers become N', () => {
  assert.equal(mask('board has no squad yet', ['board']), '‹v› has no squad yet');
  assert.equal(mask('"show next card mine" is not a task id'), '"‹v›" is not a task id');
  assert.equal(mask('task #4242 not found at zzyzxhost'), 'task #N not found at ‹v›');
  assert.equal(mask('--image C:\\Users\\someone\\shot.png: no such file', ['C:\\Users\\someone\\shot.png']), '--image ‹v›: no such file');
  assert.match(mask('read ECONNRESET at أحمد'), /‹v›$/);
});

// #4535 review I1(b), M3: shapes that are values whatever their words, lists cb echoes, quotes of every kind
test('mask: URLs, emails, session names, paths, dotted hosts, echoed lists and unbalanced or curly quotes; idempotent', () => {
  const cases: [string, string][] = [
    ['cannot reach https://board.example.com/release.json for ahmed@example.com at /home/ubuntu/work/board/.env', 'cannot reach ‹v› for ‹v› at ‹v›'],
    ['file:///C:/Users/x_/board/cli/cb.ts failed', '‹v› failed'],
    ['board-macbook-pro.tail12.ts.net refused', '‹v› refused'],
    ['SQUAD@macbook holds it', '‹v› holds it'],
    ['title "patient member refused because', 'title "‹v›'],
    ['title \u201cpatient member claim\u201d is long', 'title "‹v›" is long'],
    ['unknown project "iris"; known: iris, board, show', 'unknown project "‹v›"; known: ‹v›'],
    ['C:\\Users\\someone\\shot.png: no such file', '‹v› no such file'],
    // review r2: a path with spaces is masked whole, up to its file name
    ['C:\\Users\\Some Person\\My Board\\cli\\cb.ts: no such file', '‹v› no such file'],
    ['C:/Program Files/node/node.exe failed', '‹v› failed'],
    ['\\\\server\\share name\\dir\\x.txt missing', '‹v› missing'],
    ['see cli/cb.ts:120 and docs/ops/maintain.md', 'see cli/cb.ts:N and docs/ops/maintain.md'],
  ];
  for (const [raw, want] of cases) assert.equal(mask(raw), want, raw);
  assert.match(mask('"yes" is not one of Q12\'s options: show, next, done'), /options: ‹v›$/);
  for (const raw of [...cases.map((c) => c[0]), "it doesn't run, it's fine", 'task #42 not found. Run: cb help show'])
    assert.equal(mask(mask(raw)), mask(raw), `not idempotent: ${raw}`);
});

// #4535 review M2: every writer is masked by buildLine, and every line read back is re-checked
test('buildLine masks whatever a writer sent; readFaults re-checks every field of a line read back', () => {
  const dir = temp(), env = { CB_FAULTS_HOME: dir } as any;
  writeFault({ src: 'relay', kind: 'db', code: '40P01', msg: 'lost https://h.example/x for SQUAD@macbook', exit: 1 }, env);
  const day = new Date().toISOString().slice(0, 10);
  writeFileSync(join(dir, `${day}.jsonl`), JSON.stringify({ v: 1, at: new Date().toISOString(), src: 'cb', cmd: 'Bad Cmd!', sub: 'x y', code: 'lower',
    kind: 'weird', release: 'not-a-sha', msg: 'see /home/someone/secret and "a title"', tmpl: 'ft-000000000000' }) + '\n', { flag: 'a' });
  const [a, b] = readFaults(Date.now() - 60_000, env);
  assert.equal(a.msg, 'lost ‹v› for ‹v›');
  assert.equal(b.msg, 'see ‹v› and "‹v›"');
  assert.deepEqual([b.cmd, b.sub, b.code, b.kind, b.release], ['‹other›', null, null, 'crash', null]);
  assert.notEqual(b.tmpl, 'ft-000000000000');
  assert.equal(readFileSync(join(dir, `${day}.jsonl`), 'utf8').includes('h.example'), false);
});

test('minors: the test guard also covers a test file run without --test; fault files are owner-only on POSIX', () => {
  assert.equal(faultsOn({ CB_DATABASE_URL: 'postgres://cb@127.0.0.1:5434/claude_board_test_x' } as any), false);
  assert.equal(faultsOn({ CB_DATABASE_URL: 'postgres://cb@127.0.0.1:5434/claude_board_test_x', CB_FAULTS_HOME: 'x' } as any), true);
  assert.equal(faultsOn({ CB_DATABASE_URL: 'postgres://cb@127.0.0.1:5434/claude_board' } as any), true);
  if (process.platform === 'win32') return;
  const dir = join(temp(), 'faults');
  writeFault({ src: 'cb', kind: 'usage', msg: 'x', exit: 1 }, { CB_FAULTS_HOME: dir } as any);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, readdirSync(dir)[0]!)).mode & 0o777, 0o600);
});

test('minor: console.error of an object with no toString still prints and exits as before', () => {
  const script = `import { faultHook } from ${JSON.stringify(new URL('../cli/fault-hook.ts', import.meta.url).href)};
    faultHook([], () => ({}), () => null); console.error(Object.create(null)); console.log('after');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, CB_FAULTS_OFF: '1' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /after/);
});

test('kinds: wrong use, a refusal, a database error, a crash, the board unreachable', { skip: NO_DB }, async () => {
  const sql = await freshDb(); clients.push(sql);
  const usage = cb(['show', '--bogus']);
  assert.equal(usage.code, 1);
  assert.equal(usage.lines[0].kind, 'usage');
  assert.equal(usage.lines[0].exit, 1);
  const refused = cb(['move', '987654', 'done']); // the schema raises (P0001)
  assert.equal(refused.lines[0]?.kind, 'refused', refused.err);
  const local = cb(['show', '42'], REFUSED);
  assert.equal(local.lines[0]?.kind, 'not_run'); // this machine's own board refused: nothing ran (no retry wait)
  assert.equal(local.lines[0]?.board, 'local');
  // a board on another machine that never answers: retried, then exit 3, not_run with the tries
  const remote = cb(['show', '42'], API ? boardAt('https://cb-fault-test.invalid')
    : { CB_DATABASE_URL: 'postgres://cb@cb-fault-test.invalid:5432/claude_board_test_none' });
  assert.equal(remote.code, 3, remote.err);
  assert.equal(remote.lines[0].kind, 'not_run');
  assert.equal(remote.lines[0].board, 'remote');
  assert.ok(remote.lines[0].tries >= 2);
  assert.equal(kindOf(Object.assign(new Error('x'), { code: '40P01' }), null, ''), 'db');
  assert.equal(kindOf(new TypeError('x is undefined'), null, ''), 'crash');
  assert.equal(kindOf(Object.assign(new Error('nope'), { code: 'P0001' }), null, 'nope'), 'refused');
});

test('not faults: a queued lock (exit 2) writes nothing; cb start unreachable exits 0 and writes not_run; slow writes slow', { skip: NO_DB }, async () => {
  const sql = await freshDb(); clients.push(sql);
  assert.equal(cb(['lock', 'take', 'db'], { CB_ACTOR: 'A1@testbox' }).code, 0);
  const queued = cb(['lock', 'take', 'db'], { CB_ACTOR: 'B1@testbox' });
  assert.equal(queued.code, 2, queued.err);
  assert.equal(queued.lines.length, 0);
  const start = cb(['start'], REFUSED);
  assert.equal(start.code, 0);
  assert.equal(start.lines[0]?.kind, 'not_run');
  const slow = cb(['help'], { CB_FAULT_SLOW_MS: '1' });
  assert.equal(slow.code, 0);
  assert.equal(slow.lines[0]?.kind, 'slow');
  assert.equal(slow.lines[0]?.cmd, 'help');
});

test('a success creates no folder; under node:test without CB_FAULTS_HOME nothing is written at all', () => {
  const ok = cb(['help']);
  assert.equal(ok.code, 0);
  assert.equal(existsSync(join(ok.home, 'faults')), false);
  const home = temp();
  const r = cb(['show', '--bogus'], { CB_FAULTS_HOME: '' }, home); // NODE_TEST_CONTEXT reaches the child
  assert.equal(r.code, 1);
  assert.equal(existsSync(join(home, '.claude-board')), false);
});

test('never fails the command: an unwritable fault home leaves output and exit code as with the log off', () => {
  const home = temp();
  writeFileSync(join(home, 'faults'), 'a file where the folder should be');
  for (const args of [['show', '--bogus'], ['frob'], ['help', 'faults']]) {
    const a = cb(args, {}, home), b = cb(args, { CB_FAULTS_OFF: '1' }, home);
    assert.deepEqual([a.code, a.out, a.err], [b.code, b.out, b.err]);
  }
});

test('templates: the same fault with other values is one group; an outage is one group across commands; wrong use is per command', () => {
  const l = (o: any) => buildLine({ machine: 'a', src: 'cb', exit: 1, ...o });
  const a = l({ cmd: 'show', kind: 'refused', msg: mask('task #12 not found at hostone', ['hostone']) });
  const b = l({ cmd: 'show', kind: 'refused', msg: mask('task #9876 not found at hosttwo', ['hosttwo']), machine: 'b', release: 'abcdef1234' });
  assert.equal(a.tmpl, b.tmpl);
  const outage = ['show', 'mine', 'next'].map((cmd) => l({ cmd, kind: 'not_run', code: 'CONNECT_TIMEOUT', msg: 'board unreachable' }).tmpl);
  assert.equal(new Set(outage).size, 1);
  const usage = ['show', 'mine'].map((cmd) => l({ cmd, kind: 'usage', msg: 'unknown option ‹v›' }).tmpl);
  assert.equal(new Set(usage).size, 2);
  // a database missing at connect is the seat's, not the command's: one group, whatever cb help hint follows
  const missing = ['mine', 'brief'].map((cmd) => l({ cmd, kind: 'db', code: '3D000', msg: `database "‹v›" does not exist. Run: cb help ${cmd}` }).tmpl);
  assert.equal(new Set(missing).size, 1);
  assert.notEqual(l({ cmd: 'mine', kind: 'db', code: '40P01', msg: 'deadlock' }).tmpl, l({ cmd: 'brief', kind: 'db', code: '40P01', msg: 'deadlock' }).tmpl);
  assert.match(a.tmpl, /^ft-[0-9a-f]{12}$/);
  assert.equal(tmplOf(a), a.tmpl);
  // argv: the subcommand of a fixed list only; a first value is never kept
  assert.deepEqual(argvShape(['lock', 'take', 'db'], {}).sub, 'take');
  assert.equal(argvShape(['squad', 'primary', 'demo', 'B1@pc'], {}).sub, 'primary');
  assert.equal(argvShape(['models', 'report'], {}).sub, 'report');
  assert.equal(argvShape(['key', 'install', 'machine'], {}).sub, 'install');
  assert.equal(argvShape(['key', 'check', 'runner'], {}).sub, 'check');
  assert.equal(argvShape(['show', '42'], {}).sub, null);
});

test('#5060: worktree remove keeps its subcommand, including after global flags, while its path stays masked', { skip: NO_DB }, async () => {
  const sql = await freshDb(); clients.push(sql);
  const path = join(temp(), 'not-registered');
  const options = { json: { type: 'boolean' }, as: { type: 'string' }, force: { type: 'boolean' } };
  for (const prefix of [[], ['--json', '--as', 'W9@testbox']]) {
    const args = [...prefix, 'worktree', 'remove', path, '--force'];
    const shape = argvShape(args, options);
    assert.equal(shape.cmd, 'worktree');
    assert.equal(shape.sub, 'remove');
    assert.equal(shape.argc, 1, 'the only positional value is the path');
    assert.deepEqual(shape.values, prefix.length ? ['W9@testbox', path] : [path]);
    const r = cb(args);
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /not a registered linked worktree|not inside a git repository/); // API fixture is a copy without .git
    assert.deepEqual(r.lines.map((l) => [l.cmd, l.sub]), [['worktree', 'remove']]);
    assert.ok(!allText(join(r.home, 'faults')).includes(path));
  }
  assert.equal(argvShape(['worktree', 'not-a-subcommand', path], options).sub, null);
});

// review M1: a word missing from the file is only masked (a note, regenerated at release); a word gone from the source
// must not stay (a removed name), and a denied name never belongs
test('the vocabulary holds only words still in the source, and no client or person name', (t) => {
  const file = readFileSync('kit/fault-words.json', 'utf8');
  const d = wordsDrift();
  assert.deepEqual(d.extra, [], 'kit/fault-words.json holds words no longer in the source: run node kit/fault-line.mjs --words');
  if (d.missing.length) t.diagnostic(`note: ${d.missing.length} new source words are not in kit/fault-words.json yet (only masked); node cli/release.ts reports it at release`);
  // client, product and person names that must never be cb vocabulary, as sha256 prefixes: this repo is public, so the
  // list must not spell them. Add one with: node -e "console.log(require('crypto').createHash('sha256').update('<name>').digest('hex').slice(0, 16))"
  const hashes = new Set(['a2ba597eed6f656e', 'a9a6d86ec5b16639', '5ea83b530ba80969', '6862ed95c7c0bd3d', 'a8a34b63086e2165',
    '046b3f95f318bb19', '2b54971bb79ed11e', '9eeb1a7fdbdb4f72', '654b0ca8f8f44ffb',
    '21297e6e966afbd0', '94e75f5d3b1e2ded', '7314222aaec22193', 'ae9777a110ef32e6', '96a26fc3089e1e70']);
  for (const w of parseWords(file)) assert.ok(!hashes.has(createHash('sha256').update(w).digest('hex').slice(0, 16)), 'a denied name is in kit/fault-words.json');
  assert.deepEqual(literals("a('one two'); // it's a comment\nb(`x ${c('three')} four`)"), ['one two', 'x ', 'three', ' four']);
});

// #6659: a regex literal holding a quote or a backtick opened a string, and code up to the next such quote (13,547
// characters once, from MISCOUNTS in kit/guard/core.mjs) became vocabulary; a / where an expression starts is a regex
test('literals: a regex literal is no string, whatever quotes it holds; a division is still a division', () => {
  const miscounts = "const MISCOUNTS = /#|--%|`|\\$[({[']|@[\"']|\\\\[\"']|[\\u2018-\\u201E]/;\nconst after = 'after';\nf(`tpl`);";
  assert.deepEqual(literals(miscounts), ['after', 'tpl']);
  assert.deepEqual(literals("const runnerArg = (a) => /^[({`]$/.test(a) ? 'yes' : 'no';"), ['yes', 'no']);
  assert.deepEqual(literals("if (/'/.test(s)) f(\"two\"); x = [/\"/g, 'three']; y = !/`/.test(t) && 'four';"), ['two', 'three', 'four']);
  assert.deepEqual(literals("const re = /[/']x/i, s = 'five'; function g() { return /'/u.test(z) }\nh('six')"), ['five', 'six']);
  assert.deepEqual(literals("case 1: return typeof /'/ === 'object' ? 'seven' : '';"), ['object', 'seven', '']);
  // divisions: after a name, a number, ) or ], a / divides; the strings after it are still read
  assert.deepEqual(literals("const r = n / 2; const s = 'it'; const t = (m) / 3; u = a[0] / b; v('ok'); w = 4 / 2 / 1; x('end')"),
    ['it', 'ok', 'end']);
  // a / that would open a regex but meets the line end first is a division after all (or broken code): nothing skipped
  assert.deepEqual(literals("x = (1,\n  / 2); f('kept')\n"), ['kept']);
  // the whole source: no literal of the words sources is code any more (the longest real ones are help pages, ~6k)
  for (const f of ['kit/guard/core.mjs', 'cli/runner.ts', 'cli/cb.ts'])
    for (const s of literals(readFileSync(f, 'utf8'))) assert.ok(!/\bconst [A-Za-z_]+ = /.test(s), `${f}: a literal holds code: ${s.slice(0, 120)}`);
});

// #6716: the four shapes the PR 457 review found literals() reading wrong, each with a quote or backtick in its regex
test('literals: a regex after the ) of if/while/for, after a comment, after export default; a / after i++ divides', () => {
  const read = (src: string) => { assert.deepEqual(unterminated(src), [], JSON.stringify(src)); return literals(src); };
  assert.deepEqual(read("if (x) /`/.test(s) && f('one');\ng('two')\n"), ['one', 'two']);
  assert.deepEqual(read("while (x) /'/.test(s);\nfor (;;) /\"/.test(s);\nf('three')\n"), ['three']);
  assert.deepEqual(read("n = i++ / 2 + '/'; m = j-- / 3 / 1; f('four')\n"), ['/', 'four']);
  assert.deepEqual(read("function g() { return /* c */ /'/ }\nf('five')\n"), ['five']);
  assert.deepEqual(read("function g() { return // c\n /'/ }\nf('six')\n"), ['six']);
  assert.deepEqual(read("export default /'/\nf('seven')\n"), ['seven']);
  // still divisions: ) of a call or a plain group, a name called if, a property named default
  assert.deepEqual(read("a = f(x) / 2; b = (y) / 3; c = o.if / 4; d = o.default / 5; e('eight')\n"), ['eight']);
  // R4 on PR 649: a property named if or default stays a property across a comment, and for await ( ) is a header
  assert.deepEqual(read("const n = obj. /* comment */ default / f('kept') / 2;\n"), ['kept']);
  assert.deepEqual(read("obj. /* comment */ if(x) / f('kept') / 2;\n"), ['kept']);
  assert.deepEqual(read("obj.\n// comment\n default / f('kept') / 2;\n"), ['kept']);
  assert.deepEqual(read("a?.default / f('kept') / 2; b = o?.\n if(x) / f('kept2') / 2;\n"), ['kept', 'kept2']);
  assert.deepEqual(read("async function g() { for await (const x of xs) /'/.test(x); f('nine') }\n"), ['nine']);
  assert.deepEqual(read("async function g() { for /* c */ await (const x of xs) /`/.test(x); f('ten') }\n"), ['ten']);
  // R4's second round: a private name is a name (this.#default, #if), and i+++ / re / is i++ then a binary +, so a regex follows
  assert.deepEqual(read("class C { #default = 1; m() { return this.#default / f('kept') / 2; } }\n"), ['kept']);
  assert.deepEqual(read("class C { #if(x) { return 1 } m() { return this.#if(1) / f('kept') / 2; } }\n"), ['kept']);
  assert.deepEqual(read("n = i+++ /'/.test(s); f('kept');\n"), ['kept']);
  assert.deepEqual(read("n = i--- /'/.test(s); f('kept');\n"), ['kept']);
  assert.deepEqual(read("n = a + +/'/.test(s); m = j-- / 3 / 1; f('kept')\n"), ['kept']);
});

// rv457's net: a / the scanner reads the wrong way (regex for division, or the reverse) leaves a quote string or a
// template unterminated where the code has none, so a source with none left is read right, and one with any fails here
test('no .ts or .mjs words source leaves a quote string or template unterminated; the shapes still mis-read are caught', () => {
  const bad = sourceFiles().filter((f) => !f.endsWith('.sql')).flatMap((f) => unterminated(readFileSync(f, 'utf8')).map((at) => `${f}:${at.line}: ${at.kind}`));
  assert.deepEqual(bad, [], 'a words source the scanner mis-reads: teach literals() its shape, then node kit/fault-line.mjs --words');
  assert.deepEqual(unterminated("a('one'); b(`two ${c('three')} four`);\nd(\"five\")\n"), [], 'well-formed code');
  // a shape literals() still reads the wrong way (a division after the } of an object literal), with a quote after it: caught
  for (const src of ["n = {} / 2 + '/';\nf('a')\n"])
    assert.ok(unterminated(src).length > 0, `not caught: ${JSON.stringify(src)}`);
  assert.deepEqual(unterminated('x = `open ${y'), [{ line: 1, kind: 'template' }]);
  assert.deepEqual(unterminated("x = 1\ny = 'open\n"), [{ line: 2, kind: 'string' }]);
});

test('the vocabulary drops a word longer than 32 letters: none is cb vocabulary, all are noise', () => {
  const root = temp();
  mkdirSync(join(root, 'kit'));
  writeFileSync(join(root, 'kit', 'a.mjs'), `f('short ${'x'.repeat(33)} ${'y'.repeat(32)}')`);
  assert.deepEqual(buildWords(root), ['short', 'y'.repeat(32)]);
});

test('release: release.json, a checkout, a worktree .git file with packed refs, and neither', () => {
  const sha = 'a'.repeat(40), sha2 = 'b'.repeat(40);
  const rel = temp(); writeFileSync(join(rel, 'release.json'), JSON.stringify({ sha: 'c'.repeat(40) }));
  assert.equal(releaseOf(rel), 'cccccccccc');
  const co = temp(); mkdirSync(join(co, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(co, '.git', 'HEAD'), 'ref: refs/heads/main\n'); writeFileSync(join(co, '.git', 'refs', 'heads', 'main'), sha + '\n');
  assert.equal(releaseOf(co), 'aaaaaaaaaa');
  const wt = temp(), gd = join(co, '.git', 'worktrees', 'w');
  mkdirSync(gd, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${gd}\n`); writeFileSync(join(gd, 'HEAD'), 'ref: refs/heads/feat\n'); writeFileSync(join(gd, 'commondir'), '../..\n');
  writeFileSync(join(co, '.git', 'packed-refs'), `# pack-refs\n${sha2} refs/heads/feat\n`);
  assert.equal(releaseOf(wt), 'bbbbbbbbbb');
  assert.equal(releaseOf(temp()), null);
});

test('files: the cap stops the day, an old day file is deleted on a new day, parallel writers never tear a line', async () => {
  const dir = temp(), env = { CB_FAULTS_HOME: dir } as any;
  const day = new Date().toISOString().slice(0, 10);
  writeFileSync(join(dir, `${day}.jsonl`), 'x'.repeat(CAP_BYTES) + '\n');
  assert.equal(writeFault({ src: 'cb', kind: 'usage', msg: 'a', exit: 1 }, env), false);
  assert.equal(writeFault({ src: 'cb', kind: 'usage', msg: 'a', exit: 1 }, env), false);
  assert.equal(readFileSync(join(dir, `${day}.jsonl`), 'utf8').split('"kind":"cap"').length, 2); // one cap line
  const dir2 = temp();
  const old = new Date(Date.now() - 15 * 86400_000).toISOString().slice(0, 10), kept = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10);
  writeFileSync(join(dir2, `${old}.jsonl`), '{}\n'); writeFileSync(join(dir2, `${kept}.jsonl`), '{}\n');
  assert.equal(writeFault({ src: 'cb', kind: 'usage', msg: 'a', exit: 1 }, { CB_FAULTS_HOME: dir2 } as any), true);
  assert.deepEqual(readdirSync(dir2).sort(), [`${kept}.jsonl`, `${day}.jsonl`].sort());
  // 20 processes x 50 lines
  const dir3 = temp();
  const script = `import { writeFault } from ${JSON.stringify(new URL('../kit/fault-line.mjs', import.meta.url).href)};
    for (let i = 0; i < 50; i++) writeFault({ src: 'cb', kind: 'refused', cmd: 'show', msg: 'task #N not found ' + 'pad '.repeat(80), exit: 1 });`;
  await Promise.all(Array.from({ length: 20 }, () => new Promise((res) => spawn(process.execPath, ['--input-type=module', '-e', script],
    { env: { ...process.env, CB_FAULTS_HOME: dir3 }, stdio: 'ignore' }).on('exit', res))));
  const got = readFaults(Date.now() - 3600_000, { CB_FAULTS_HOME: dir3 } as any);
  assert.equal(got.length, 1000);
  // a torn line is skipped by readers
  writeFileSync(join(dir3, `${day}.jsonl`), '{"v":1,"at":"' + new Date().toISOString() + '","tmpl":"ft-000000000000"}\n{"v":1,"at":', { flag: 'a' });
  assert.equal(readFaults(Date.now() - 3600_000, { CB_FAULTS_HOME: dir3 } as any).length, 1001);
});

test('speed: 200 writes, median under 5 ms and at most 3 over 20 ms', (t) => {
  const dir = temp(), env = { CB_FAULTS_HOME: dir } as any;
  const times: number[] = [];
  // the first fault of a process also makes the folder and reads the vocabulary once. One sample cannot be judged
  // tightly (it reached 688 ms on a busy PC), so this bound only catches a first write that takes seconds
  const t0 = performance.now();
  writeFault({ src: 'cb', kind: 'refused', cmd: 'show', msg: mask('task #0 not found'), exit: 1 }, env);
  const first = performance.now() - t0;
  assert.ok(first < 2000, `first write ${first.toFixed(1)} ms`);
  for (let i = 0; i < 200; i++) {
    const t = performance.now();
    writeFault({ src: 'cb', kind: 'refused', cmd: 'show', msg: mask(`task #${i} not found`), exit: 1 }, env);
    times.push(performance.now() - t);
  }
  // A few scheduling or filesystem stalls pass. The median catches writes that all got slower, the count catches slow
  // ones that come too often to be stalls.
  times.sort((a, b) => a - b);
  const median = times[99]!, slow = times.filter((ms) => ms > 20).length;
  const seen = `first ${first.toFixed(1)} ms, median ${median.toFixed(2)} ms, ${slow} over 20 ms, slowest ${times[199]!.toFixed(1)} ms`;
  t.diagnostic(seen);
  assert.ok(median < 5, seen);
  assert.ok(slow <= 3, seen);
});

// #5260: two branches that add different new words, even into the same gap of the sorted file, merge with no conflict
// (.gitattributes: merge=union); the control shows the same merge conflicts without it. The drift check above reads the
// file as a set, so the union's order does not matter, and a stale word still fails it
test('#5260: kit/fault-words.json merges without a conflict when two branches add different words', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-words-'));
  try {
    const git = (...args: string[]) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8' }); return r; };
    const list = (...extra: string[]) => wordsText([...['alpha', 'bravo', 'delta', 'echo', 'foxtrot', 'hotel', 'india', 'kilo'], ...extra].sort());
    const write = (words: string) => writeFileSync(join(dir, 'kit-words.json'), words);
    const attrs = readFileSync('.gitattributes', 'utf8').replace(/kit\/fault-words\.json/, 'kit-words.json');
    for (const [withUnion, expected] of [[true, 0], [false, 1]] as const) {
      rmSync(join(dir, '.git'), { recursive: true, force: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(dir, '.gitattributes'), withUnion ? attrs : '* text=auto eol=lf\n');
      write(list());
      git('add', '-A'); git('commit', '-qm', 'base');
      git('checkout', '-q', '-b', 'a'); write(list('charlie', 'golf')); git('commit', '-qam', 'a');
      git('checkout', '-q', 'main'); git('checkout', '-q', '-b', 'b'); write(list('cobra', 'juliet')); git('commit', '-qam', 'b');
      const merged = git('merge', '-q', '--no-edit', 'a');
      assert.equal(merged.status, expected, `${withUnion ? 'union' : 'control'}: ${merged.stdout}${merged.stderr}`);
      if (withUnion) {
        const words = parseWords(readFileSync(join(dir, 'kit-words.json'), 'utf8'));
        for (const w of ['charlie', 'golf', 'cobra', 'juliet', 'alpha', 'kilo']) assert.ok(words.includes(w), w);
      }
    }
    // the ends (review): both branches append after the last word, and one removes the last word while the other adds before it.
    // Union may leave no comma or a doubled one there, so the reader takes the quoted words and never parses one document
    const ends = [
      [(w: string[]) => [...w, 'zzone'], (w: string[]) => [...w, 'zztwo'], ['zzone', 'zztwo', 'alpha']],
      [(w: string[]) => w.filter((x) => x !== 'kilo'), (w: string[]) => [...w.filter((x) => x !== 'kilo'), 'juliet', 'kilo'].sort(), ['juliet', 'hotel', 'alpha']],
    ] as const;
    for (const [one, two, want] of ends) {
      rmSync(join(dir, '.git'), { recursive: true, force: true });
      git('init', '-q', '-b', 'main');
      writeFileSync(join(dir, '.gitattributes'), attrs);
      const base = ['alpha', 'bravo', 'delta', 'echo', 'foxtrot', 'hotel', 'india', 'kilo'];
      write(wordsText(base));
      git('add', '-A'); git('commit', '-qm', 'base');
      git('checkout', '-q', '-b', 'a'); write(wordsText(one(base))); git('commit', '-qam', 'a');
      git('checkout', '-q', 'main'); git('checkout', '-q', '-b', 'b'); write(wordsText(two(base))); git('commit', '-qam', 'b');
      const merged = git('merge', '-q', '--no-edit', 'a');
      assert.equal(merged.status, 0, `the end-case merge must not conflict: ${merged.stdout}${merged.stderr}`);
      {
        const text = readFileSync(join(dir, 'kit-words.json'), 'utf8');
        const words = parseWords(text);
        for (const w of want) assert.ok(words.includes(w), `${w} after the merge of ${JSON.stringify(text.slice(-60))}`);
        // and the drift reader sees the same words however the commas stand
        assert.deepEqual(new Set(words), new Set(parseWords(text.replace(/,/g, ' '))));
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(parseWords(['[', '"ab",', '"cd"', '"ef",,', '"gh"', ']'].join(String.fromCharCode(10))), ['ab', 'cd', 'gh']); // a missing comma reads; a line with a doubled one is skipped (only masked more)
  // the file in the repository is named, and a stale word still fails the drift check
  assert.match(readFileSync('.gitattributes', 'utf8'), /^kit\/fault-words\.json merge=union$/m);
});

// #5260 review: a vocabulary file that cannot be read, or holds no words, is said once on stderr, the message is masked
// whole (no word is known, so none leaks) and the line is still built; the command goes on
test('#5260: an unreadable or empty vocabulary is reported once, masks the whole message, and writeFault still writes the line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-words-'));
  const nl = String.fromCharCode(10);
  try {
    const mod = new URL('../kit/fault-line.mjs', import.meta.url).href;
    const faults = join(dir, 'faults');
    const probe = `import { writeFault } from '${mod}'; const a = writeFault({ src: 'cb', kind: 'usage', msg: 'refused: alice opened billing', exit: 1 }, { CB_FAULTS_HOME: process.env.FH });`
      + ` const b = writeFault({ src: 'cb', kind: 'usage', msg: 'again: bob closed ledger', exit: 1 }, { CB_FAULTS_HOME: process.env.FH }); console.log(JSON.stringify([a, b]));`;
    const run = (file: string, fh: string) => spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env: { ...process.env, CB_FAULT_WORDS_FILE: file, FH: fh } });
    for (const name of ['missing.json', 'empty.json']) {
      const file = join(dir, name), fh = join(faults, name);
      if (name === 'empty.json') writeFileSync(file, ['[', ']', ''].join(nl));
      const r = run(file, fh);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stderr.trim().split(nl).length, 1, 'said once'); // two lines written, one diagnostic
      assert.match(r.stderr, /kit\/fault-words\.json holds no words .*node kit\/fault-line\.mjs --words/);
      assert.deepEqual(JSON.parse(r.stdout), [true, true]);
      const written = readdirSync(fh).map((n) => readFileSync(join(fh, n), 'utf8')).join('').trim().split(nl);
      assert.equal(written.length, 2, 'both fault lines are written');
      for (const l of written) assert.doesNotMatch(l, /alice|bob|billing|ledger|refused|opened|closed/i);
    }
    // a damaged but readable file still gives its words, and no diagnostic
    const damaged = join(dir, 'damaged.json');
    writeFileSync(damaged, ['[', '"refused"', '"opened",,', '"closed"', ']'].join(nl));
    const r = run(damaged, join(faults, 'damaged'));
    assert.equal(r.stderr, '');
    const line = readdirSync(join(faults, 'damaged')).map((n) => readFileSync(join(faults, 'damaged', n), 'utf8')).join('');
    assert.match(line, /refused/);
    assert.doesNotMatch(line, /alice|billing/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PR 386 round two: a word is one whole JSON string. An escaped quote inside an entry cannot open a new word out of its tail
// (a private name after it would have joined the vocabulary and passed the mask), and an entry that is not letters is none
test('#5260: an escaped quote inside an entry admits no word', () => {
  const B = String.fromCharCode(92), nl = String.fromCharCode(10);
  const text = ['[', '"ab",', `"x${B}"privatesentinel",`, '"cd"', `"ef${B}${B}"`, '"gh1",', '"ij"', ']'].join(nl);
  assert.deepEqual(parseWords(text), ['ab', 'cd', 'ij']);
  assert.ok(!parseWords(text).includes('privatesentinel'));
  const dir = mkdtempSync(join(tmpdir(), 'cb-words-'));
  try {
    const file = join(dir, 'w.json');
    writeFileSync(file, text);
    const probe = `import { mask } from '${new URL('../kit/fault-line.mjs', import.meta.url).href}'; console.log(mask('ab privatesentinel cd'));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env: { ...process.env, CB_FAULT_WORDS_FILE: file } });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /privatesentinel/);
    assert.match(r.stdout, /ab/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PR 386 round three: a raw newline inside an unfinished entry. The file is a JSON array when it parses; else each line alone,
// so nothing restarts mid-line and no suffix becomes a word
test('#5260: a raw newline in an entry admits no word', () => {
  const B = String.fromCharCode(92), nl = String.fromCharCode(10);
  const broken = ['[', '"ab",', '"unfinished', `${B}"privatesentinel",`, '"cd"', ']'].join(nl);
  assert.deepEqual(parseWords(broken), ['ab', 'cd']);
  const dir = mkdtempSync(join(tmpdir(), 'cb-words-'));
  try {
    const file = join(dir, 'w.json');
    writeFileSync(file, broken);
    const mod = new URL('../kit/fault-line.mjs', import.meta.url).href;
    const probe = `import { writeFault } from '${mod}'; writeFault({ src: 'cb', kind: 'usage', msg: 'ab privatesentinel cd', exit: 1 }, { CB_FAULTS_HOME: process.env.FH });`;
    const fh = join(dir, 'faults');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env: { ...process.env, CB_FAULT_WORDS_FILE: file, FH: fh } });
    assert.equal(r.status, 0, r.stderr);
    const line = readdirSync(fh).map((n) => readFileSync(join(fh, n), 'utf8')).join('');
    assert.ok(line.length > 0, 'the fault line is written');
    assert.doesNotMatch(line, /privatesentinel/);
    assert.match(line, /ab/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PR 386 round four review: two words on one line are no word (the line is skipped, only masked more)
test('#5260: two words on one line read as none', () => {
  assert.deepEqual(parseWords(['[', '"ab" "cd",', '"ef"', ']'].join(String.fromCharCode(10))), ['ef']);
});

// PR 386 round four review: about 2 MB of damaged file is read in one pass. The read runs in a child with a time limit, so a
// reader that rescans (hours on the first shape) fails the test here and does not hang the run. `text` is the code that
// builds the file in the child
const readsInOnePass = (text: string, words: number) => {
  const mod = new URL('../kit/fault-line.mjs', import.meta.url).href;
  const probe = `import { parseWords } from '${mod}'; const B = String.fromCharCode(92), nl = String.fromCharCode(10); const text = ${text};`
    + ` console.log(JSON.stringify([text.length, parseWords(text).length]));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 0, `not read within 20 s (signal ${r.signal}) ${r.stderr}`);
  const [length, found] = JSON.parse(r.stdout);
  assert.ok(length >= 2_000_000, `${length} characters`);
  assert.equal(found, words);
};

test('#5260: an unclosed quote followed by 2 MB of escaped quotes is read in one pass', () => {
  readsInOnePass(`'[' + nl + '"x' + (B + '"a').repeat(700000) + nl + ']'`, 0);
});

// a growth bound only (the earlier reader was linear here too): the closing bracket is missing, so every line is read alone
test('#5260: a damaged file of 2 MB of lines is read line by line in one pass', () => {
  readsInOnePass(`'[' + nl + ('"ab",' + nl + '"w' + B + '"i' + nl).repeat(200000)`, 200000);
});

// #7277: the rows above that open the test database (freshDb) fail with ECONNREFUSED on a machine whose runner recipe has none (the Mac's guard sets:
// no Postgres at 127.0.0.1:5434, and only Windows starts a cluster of its own). They skip there, saying why; every other row is pure.
test('#7277: noTestDb says why a row needing the test database skips where none answers, and nothing where one does', async () => {
  const listener = createServer();
  await new Promise<void>((ok) => listener.listen(0, '127.0.0.1', ok));
  const port = (listener.address() as { port: number }).port;
  const up = `postgres://u@127.0.0.1:${port}/claude_board_test`;
  assert.equal(await noTestDb(up, 'linux', {}), false, 'a database that answers: no skip');
  await new Promise<void>((ok) => listener.close(() => ok()));
  const down = up; // the same port, now closed
  assert.match(String(await noTestDb(down, 'linux', {})), new RegExp(`no test database answers at 127\\.0\\.0\\.1:${port} here`));
  assert.match(String(await noTestDb(down, 'darwin', {})), /no test database answers/);
  assert.equal(await noTestDb(down, 'win32', {}), false, 'Windows starts its own cluster: a refusal there is a real failure, never a skip');
  assert.equal(await noTestDb(down, 'linux', { CB_TEST_REQUIRE_DB: '1' }), false, 'a runner that must have a database fails instead of skipping');
});

test('#7277: the four rows that open the test database carry the skip', () => {
  const src = readFileSync(new URL(import.meta.url), 'utf8').replace(/^[\s\S]*?\r?\n(?=test\()/, '');
  const rows = [...src.matchAll(/^test\((['"`])((?:(?!\1)[^\\\n]|\\.)*)\1(,[^\n]*)?/gm)];
  const opening = rows.filter((m) => src.slice(m.index!, src.indexOf('\ntest(', m.index! + 1) < 0 ? undefined : src.indexOf('\ntest(', m.index! + 1)).includes(['await', 'freshDb()'].join(' '))); // (built, so this row does not count itself)
  assert.equal(opening.length, 4, opening.map((m) => m[2]).join(' | '));
  for (const m of opening) assert.match(m[0], /\{ skip: NO_DB \}/, `${m[2]} must carry { skip: NO_DB }`);
});
