// #7270: scripts/guard-diff.mjs judges a corpus with two copies of kit/ and counts looser and stricter rows. Pure: stub guards in temp folders, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'guard-diff.mjs');
const root = mkdtempSync(join(tmpdir(), `cb-guard-diff-${process.pid}-`));
// a guard that refuses a command holding any of the words (a reviewer is also refused anything holding "push")
const guard = (name: string, words: string[]) => {
  const dir = join(root, name, 'kit', 'guard');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'core.mjs'), `export const evaluate = (r) => ({ allow: !${JSON.stringify(words)}.some((w) => r.command.includes(w)) && !(r.role === 'reviewer' && r.command.includes('push')) });\n`);
  return join(root, name);
};
const BASE = guard('base', ['rm', 'merge']);
const HEAD = guard('head', ['rm', 'sudo']); // allows merge (looser), refuses sudo (stricter)
const run = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8' });
const json = (...a: string[]) => { const r = run(...a, '--json'); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const corpusFile = (name: string, content: unknown) => { const f = join(root, name); writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content)); return f; };

test('#7270: looser and stricter rows are counted per role and shell, and the first looser rows are shown', () => {
  const rows = corpusFile('rows.json', ['ls', 'rm -rf x', 'git merge b', 'sudo ls', 'git push', 'echo merge and sudo']);
  const r = json('--base', BASE, '--head', HEAD, '--corpus', rows, '--roles', 'builder,reviewer,-', '--shells', 'bash,none');
  assert.equal(r.rows, 6);
  assert.equal(r.asks, 6 * 3 * 2);
  // merge (looser): "git merge b" only; "echo merge and sudo" is refused by both; sudo (stricter): "sudo ls"
  assert.equal(r.looser, 3 * 2);
  assert.equal(r.stricter, 3 * 2);
  assert.deepEqual(Object.keys(r.byRole).sort(), ['-', 'builder', 'reviewer']);
  assert.equal(r.byRole.builder.looser, 2);
  assert.ok(r.looserRows.builder.every((x: string) => x.includes('git merge b')));
  assert.equal(r.looserRows.builder.length, 2);
});

test('#7270: --show caps the looser rows per role, --fail-looser exits 1 on a looser row and 0 on none', () => {
  const rows = corpusFile('many.json', Array.from({ length: 30 }, (_, i) => `git merge b${i}`));
  const r = json('--base', BASE, '--head', HEAD, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', '--show', '4');
  assert.equal(r.looser, 30);
  assert.equal(r.looserRows.builder.length, 4);
  assert.equal(run('--base', BASE, '--head', HEAD, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', '--fail-looser').status, 1);
  assert.equal(run('--base', BASE, '--head', HEAD, '--corpus', corpusFile('s.json', ['sudo ls']), '--roles', 'builder', '--shells', 'bash', '--fail-looser').status, 0); // stricter only
  assert.equal(run('--base', BASE, '--head', BASE, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', '--fail-looser').status, 0);
});

test('#7270: the corpus may be a product of lists, or a module', () => {
  const product = corpusFile('p.json', { product: [['cd /tmp && ', ''], ['git merge', 'ls'], [' b']], join: '' });
  const r = json('--base', BASE, '--head', HEAD, '--corpus', product, '--roles', 'builder', '--shells', 'bash');
  assert.equal(r.rows, 4);
  assert.equal(r.looser, 2);
  const mod = corpusFile('m.mjs', "export default () => ['git merge x', 'ls', 'git merge x'];\n");
  const m = json('--base', BASE, '--head', HEAD, '--corpus', mod, '--roles', 'builder', '--shells', 'bash');
  assert.equal(m.rows, 2); // (a repeated row is judged once)
  assert.equal(m.looser, 1);
});

test('#7270: --tests reads the string literals of test/guard*.test.ts and agents.test.ts, and nothing in comments or a template with ${}', () => {
  const dir = join(root, 'tests');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'guard-x.test.ts'), "// 'git merge in a comment'\n/* \"git merge block\" */\nconst a = ['git merge one', \"git merge two\", `git merge ${three}`, `git merge\nfour`, 'x'];\nconst re = /[\"']/; const b = 'git merge five';\nconst c2 = x.replace(/[/\"]/g, ''); const d = \"git merge six\";\nconst e = (a / 2) + (b / 3); const f = 'git merge seven';\n");
  writeFileSync(join(dir, 'other.test.ts'), "const c = 'git merge not-read';\n");
  writeFileSync(join(dir, 'agents.test.ts'), "const d = 'git merge agents';\n");
  const r = json('--base', BASE, '--head', HEAD, '--tests', '--tests-dir', dir, '--roles', 'builder', '--shells', 'bash');
  assert.deepEqual(r.looserRows.builder.map((x: string) => JSON.parse(x.slice(x.indexOf(': ') + 2))).sort(), ['git merge\nfour', 'git merge agents', 'git merge five', 'git merge one', 'git merge seven', 'git merge six', 'git merge two']);
  assert.equal(r.looser, 7);
});

test('#7270: a git ref is read with git show and compared: a ref against itself is 0 and 0', () => {
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
  if (git.status !== 0) return; // not a git checkout (an exported tree): nothing to read
  const r = json('--base', 'HEAD', '--head', '.', '--corpus', corpusFile('g.json', ['ls', 'git status']), '--roles', 'builder', '--shells', 'bash');
  assert.equal(r.looser + r.stricter, 0);
  assert.equal(r.asks, 2);
});

test('#7270: a missing base is named, not a stack trace', () => {
  const r = run('--base', join(root, 'nope'), '--corpus', corpusFile('n.json', ['ls']));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /guard-diff: .* is no git ref and no folder holding kit\/guard\/core\.mjs/);
  assert.equal(run('--corpus', corpusFile('n2.json', ['ls'])).status, 2);
});

const stub = (name: string, body: string) => {
  const dir = join(root, name, 'kit', 'guard');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'core.mjs'), body);
  return join(root, name);
};

test('#7397: transcript comparison keeps shell and cwd, filters by call time, and prints private rows only on request', () => {
  const home = mkdtempSync(join(tmpdir(), 'guard-transcript-'));
  const timestamp = new Date().toISOString();
  const privateText = 'echo synthetic-private-query';
  const record = (tool: string, cwd: string, time = timestamp) => ({
    timestamp: time, cwd, message: { content: [{ type: 'tool_use', name: tool, input: { command: privateText } }] },
  });
  const save = (subdir: string, rows: unknown[]) => {
    const dir = join(home, subdir, 'nested');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sample.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  };
  save('.claude/projects', [record('Bash', home), record('PowerShell', home), record('Bash', join(home, 'other')),
    record('Bash', join(home, 'old'), '2000-01-01T00:00:00Z'), record('Read', home)]);
  const call = (name: string, args: object) => ({ timestamp, type: 'response_item',
    payload: { type: 'function_call', name, arguments: JSON.stringify(args) } });
  save('.codex/sessions', [{ timestamp: '2000-01-01T00:00:00Z', type: 'session_meta', payload: { cwd: home } },
    call('exec_command', { cmd: privateText, shell: 'overridden' }), call('unrelated', { command: 'ignore' }),
    call('exec_command', { cmd: 'echo previously blocked' })]);
  const guard = (name: string, expression: string) => stub(name,
    `export const localHosts = () => ['fixture-host'];
    export const scriptReader = () => () => null;
    export function evaluate(r) {
      if (!r.freshShell || !r.hosts.includes('fixture-host') || r.protectedBranches.join() !== 'fixture-branch' ||
          r.caps !== 'fixture-caps' || r.deployHost !== 'fixture-host' || r.allowAsk !== true) throw Error();
      if (r.stdin === true) {
        if ('psTool' in r || r.agent !== 'fixture-agent' || r.shell !== (process.platform === 'win32' ? 'powershell' : 'bash')) throw Error();
      } else if (r.psTool !== (r.shell === 'powershell') || 'stdin' in r || 'agent' in r) throw Error();
      return {allow: ${expression}, kind: "role", reason: r.command + r.cwd};
    }`);
  const old = guard('typed-old', '!r.command.endsWith("blocked")');
  const fresh = guard('typed-new', 'r.psTool !== true');
  const go = (...flags: string[]) => spawnSync(process.execPath, [SCRIPT, '--transcripts', '8', '--base', old,
    '--head', fresh, '--json', ...flags], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home,
      CB_PROTECTED_BRANCHES: 'fixture-branch', CB_CAPS: 'fixture-caps', CB_AGENT: 'fixture-agent', VPS: 'fixture-host', CB_ALLOW_ASK: '1' } });
  const quiet = go();
  assert.equal(quiet.status, 1, quiet.stderr);
  const out = JSON.parse(quiet.stdout);
  assert.deepEqual([out.same, out.looser, out.stricter, out.errors, out.slow], [3, 1, 1, 0, 0]);
  assert.deepEqual(out.byReason, { role: 1 });
  assert.ok(!quiet.stdout.includes(home) && !quiet.stdout.includes(privateText));
  assert.ok(go('--show-commands').stdout.includes(privateText));

  save('.claude/projects', [{ ...record('Bash', home), cwd: undefined }, record('Bash', 'relative')]);
  save('.codex/sessions', [
    call('exec_command', { cmd: privateText, workdir: home }),
    call('exec_command', { cmd: privateText }), call('exec_command', { cmd: privateText, workdir: 'relative' }),
    { timestamp, type: 'turn_context', payload: { cwd: home } },
    call('exec_command', { cmd: privateText, workdir: 'relative' }),
    call('exec_command', { cmd: privateText, workdir: join(home, 'relative') }),
  ]);
  const mixed = go();
  assert.equal(mixed.status, 0, mixed.stderr);
  const partial = JSON.parse(mixed.stdout);
  assert.deepEqual([partial.commands, partial.same, partial.missingCwd, partial.errors], [2, 2, 4, 0]);
  assert.ok(!mixed.stdout.includes(home) && !mixed.stdout.includes(privateText));
  save('.codex/sessions', []);
  const skipped = go();
  assert.equal(skipped.status, 0);
  assert.equal(JSON.parse(skipped.stdout).missingCwd, 2);
});

test('#7374: compare whole scripts for five roles without printing their contents', () => {
  const dir = join(root, 'sample scripts');
  mkdirSync(dir);
  for (const name of ['first', 'second']) writeFileSync(join(dir, name + '.sh'), 'echo private-fixture-' + name);
  const side = (name: string, changed: boolean) => stub(name, `
    export const scriptReader = (cwd, fs) => file => fs.readFileSync(fs.resolve(cwd, file), 'utf8');
    export function evaluate(req) {
      const file = req.command.slice(5).replace(/^'|'$/g, '');
      const body = req.readScript(file);
      if (${changed} && body.endsWith('first')) return {allow:false, kind:'role', reason:body};
      if (${changed}) {
        const start = process.cpuUsage();
        while (process.cpuUsage(start).user < 25000) {}
      }
      return {allow:true};
    }`);
  const base = side('scripts-base', false), head = side('scripts-head', true);
  const list = corpusFile('script-paths.txt', 'sample scripts/first.sh\nsample scripts/second.sh\n');
  for (const [before, after] of [[BASE, base], [base, BASE]]) {
    const missingReader = run('--scripts', list, '--base', before, '--head', after, '--json');
    assert.equal(missingReader.status, 3);
    const incomplete = JSON.parse(missingReader.stdout);
    assert.equal(incomplete.incomplete, true);
    assert.equal(incomplete.errors, 10);
  }
  for (const source of [dir, list]) {
    const r = run('--scripts', source, '--base', base, '--head', head, '--json');
    assert.equal(r.status, 1, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /private-fixture/);
    const report = JSON.parse(r.stdout);
    assert.equal(report.asks, 10);
    assert.deepEqual(report.findings.filter((f: any) => f.head.answer === 'refuse').map((f: any) => f.role).sort(),
      ['architect', 'builder', 'lead', 'qa', 'reviewer']);
    assert.equal(report.findings.filter((f: any) => f.file.endsWith('second.sh') && f.slow).length, 5);
  }
});

test('#7270: a run that judged nothing, or in which a side threw, is incomplete (exit 3, INCOMPLETE) with or without --fail-looser', () => {
  const throws = stub('throws', 'export const evaluate = () => { throw new Error("x"); };\n');
  const rows = corpusFile('t.json', ['ls', 'echo hi']);
  for (const extra of [[], ['--fail-looser']]) {
    const r = run('--base', throws, '--head', throws, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', ...extra);
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stdout, /INCOMPLETE/);
  }
  const j = JSON.parse(run('--base', throws, '--head', throws, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', '--json').stdout);
  assert.equal(j.errors, 2);
  assert.equal(j.same, 0, 'a throw is no same row');
  assert.equal(j.incomplete, true);
  // one side only
  const one = run('--base', BASE, '--head', throws, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', '--fail-looser');
  assert.equal(one.status, 3);
  // an empty corpus
  const empty = run('--base', BASE, '--head', HEAD, '--corpus', corpusFile('e.json', []), '--roles', 'builder', '--shells', 'bash', '--fail-looser');
  assert.equal(empty.status, 3);
  assert.match(empty.stdout, /no row was judged/);
  // a run that is complete is not
  assert.equal(JSON.parse(run('--base', BASE, '--head', HEAD, '--corpus', rows, '--roles', 'builder', '--shells', 'bash', '--json').stdout).incomplete, false);
});

test('#7270: a folder named as base and head is two module instances: a stateful guard compared with itself is 0 and 0', () => {
  // refuses every other ask: with one shared instance the base and the head answer alternately and every row is looser or stricter
  const state = stub('stateful', 'let n = 0;\nexport const evaluate = () => ({ allow: ++n % 2 === 0 });\n');
  const r = json('--base', state, '--head', state, '--corpus', corpusFile('sf.json', ['a', 'b', 'c', 'd']), '--roles', 'builder', '--shells', 'bash,none');
  assert.equal(r.looser + r.stricter, 0);
  assert.equal(r.same, 8);
});

test('#7270: the whole module graph of a side is its own: a counter in an imported helper is not shared by two sides naming one folder', () => {
  const dir = join(root, 'helper', 'kit', 'guard');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'counter.mjs'), 'export let n = 0;\nexport const next = () => ++n;\n');
  writeFileSync(join(dir, 'core.mjs'), "import { next } from './counter.mjs';\nexport const evaluate = () => ({ allow: next() % 2 === 0 });\n");
  const folder = join(root, 'helper');
  const r = json('--base', folder, '--head', folder, '--corpus', corpusFile('h.json', ['a', 'b', 'c', 'd', 'e']), '--roles', 'builder', '--shells', 'bash');
  assert.equal(r.looser + r.stricter, 0);
  assert.equal(r.same, 5);
});

test('#7270: the run states what a count is about: the base and head commits (or folder) and the corpus', () => {
  const r = json('--base', BASE, '--head', HEAD, '--corpus', corpusFile('st.json', ['ls']), '--roles', 'builder', '--shells', 'bash');
  assert.equal(r.baseSha, 'folder');
  assert.equal(r.headSha, 'folder');
  assert.match(r.corpus, /st\.json$/);
  const text = run('--base', BASE, '--head', HEAD, '--corpus', corpusFile('st2.json', ['ls']), '--roles', 'builder', '--shells', 'bash').stdout;
  assert.match(text, /base .* = folder/);
  assert.match(text, /corpus .*st2\.json: 1 rows/);
  const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8', cwd: join(import.meta.dirname, '..') });
  if (git.status === 0) assert.equal(json('--base', 'HEAD', '--head', 'HEAD', '--corpus', corpusFile('st3.json', ['ls']), '--roles', 'builder', '--shells', 'bash').baseSha, git.stdout.trim());
});

// a git repository of its own, with a stub guard at each commit, so a ref can be moved and the working tree changed (the harness reads --repo)
const repo = (name: string) => {
  const dir = join(root, name);
  mkdirSync(join(dir, 'kit', 'guard'), { recursive: true });
  const git = (...a: string[]) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q');
  const write = (allow: boolean) => writeFileSync(join(dir, 'kit', 'guard', 'core.mjs'), `export const evaluate = () => ({ allow: ${allow} });\n`);
  return { dir, git, write, commit: (allow: boolean, msg: string) => { write(allow); git('add', '-A'); git('commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); } };
};

test('#7270 (R4 #1506): a ref is resolved once and the label names the tree that was judged, whichever way the ref moved between runs', () => {
  const r = repo('moving');
  const refuses = r.commit(false, 'refuses all'), allows = r.commit(true, 'allows all');
  r.git('update-ref', 'refs/heads/side', refuses);
  const rows = corpusFile('mv.json', ['a', 'b']);
  const first = json('--repo', r.dir, '--base', 'side', '--head', allows, '--corpus', rows, '--roles', 'builder', '--shells', 'bash');
  assert.equal(first.baseSha, refuses);
  assert.equal(first.headSha, allows);
  assert.equal(first.looser, 2); // the base (the ref, at the refusing commit) refuses, the head allows
  r.git('update-ref', 'refs/heads/side', allows); // the ref moves
  const second = json('--repo', r.dir, '--base', 'side', '--head', allows, '--corpus', rows, '--roles', 'builder', '--shells', 'bash');
  assert.equal(second.baseSha, allows);
  assert.equal(second.looser + second.stricter, 0); // and the tree judged moved with its label
});

test('#7270 (R4 #1506): the default head "." is this repository\'s working tree, labelled by the HEAD it stands on, not "folder"', () => {
  const r = repo('workingtree');
  const committed = r.commit(false, 'refuses all');
  r.write(true); // an uncommitted change: the working tree allows, HEAD refuses
  const out = json('--repo', r.dir, '--base', 'HEAD', '--corpus', corpusFile('wt.json', ['a']), '--roles', 'builder', '--shells', 'bash');
  assert.equal(out.baseSha, committed);
  assert.equal(out.headSha, `${committed} + the working tree`);
  assert.equal(out.looser, 1);
  // a folder is still "folder"
  assert.equal(json('--repo', r.dir, '--base', r.dir, '--head', r.dir, '--corpus', corpusFile('wt2.json', ['a']), '--roles', 'builder', '--shells', 'bash').baseSha, 'folder');
});

test('#7270 (R4 #1506): the temp folders of a run, ref sides and a failed one too, are all removed at exit', () => {
  const r = repo('cleanup');
  const sha = r.commit(true, 'allows all');
  const mine = mkdtempSync(join(tmpdir(), 'cb-guard-diff-tmp-')); // the child's own temp folder: other runs on the machine are not in it
  const env = { ...process.env, TMPDIR: mine, TEMP: mine, TMP: mine };
  const go = (...a: string[]) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', env });
  assert.equal(go('--repo', r.dir, '--base', sha, '--head', sha, '--corpus', corpusFile('cl.json', ['a'])).status, 0);
  assert.equal(go('--repo', r.dir, '--base', 'no-such-ref', '--corpus', corpusFile('cl2.json', ['a'])).status, 2);
  assert.deepEqual(readdirSync(mine), []);
});
