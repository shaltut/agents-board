// OpenCode 2.x seats (#4817 slice 2). Pure: no database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ADAPTERS, AGENT_KINDS, defaultModelFor, getAdapter } from '../cli/agents/index.ts';
import { clearOpencodeEndpoint, writeOpencodeEndpoint, type FreellmRule } from '../cli/agents/opencode.ts';
import { guardProven, makeOpencode2Adapter, opencode2Adapter, opencode2FilesRefusal, opencode2GlobalFilesRefusal, opencode2VersionRefusal } from '../cli/agents/opencode2.ts';
import type { LaunchInput, SeatHandle } from '../cli/agents/types.ts';

// A made-up disk, so that nothing on this machine counts: files by path, and the folders that hold them. null: cannot be read
function disk(files: Record<string, string | null>) {
  const norm = (p: string) => resolve(p).replace(/\\/g, '/').toLowerCase();
  const all = new Map(Object.entries(files).map(([p, text]) => [norm(p), { name: p, text }]));
  return {
    text(path: string) {
      const f = all.get(norm(path));
      if (f && f.text === null) throw new Error('permission denied');
      return f?.text ?? null;
    },
    names(folder: string) {
      const under = `${norm(folder)}/`, names = new Set<string>();
      for (const [path, f] of all) {
        if (!path.startsWith(under)) continue;
        if (f.text === null && path.slice(under.length).indexOf('/') < 0 && f.name.endsWith('/')) throw new Error('permission denied');
        names.add(f.name.replace(/\\/g, '/').split('/')[under.split('/').length - 1]!);
      }
      return names.size ? [...names] : null;
    },
  };
}
const ENV = { HOME: '/users/seat', USERPROFILE: '/users/seat', XDG_CONFIG_HOME: '/cfg', ProgramData: '/managed' };
const check = (files: Record<string, string | null>) => opencode2FilesRefusal('/work/repo/seat', ENV, disk(files), 'win32');
const BOARD = { '/cfg/opencode/plugins/cb-guard.js': 'x', '/cfg/opencode/plugins/cb-guard-v2.js': 'x' };

test('a seat with only the board\'s two plugin files and configs that list no plugin may start', () => {
  assert.equal(check({}), null);
  assert.equal(check({ ...BOARD, '/cfg/opencode/opencode.json': '{"providers":{}}', '/work/repo/opencode.jsonc': '// "plugins": ["in a comment"]\n{ "username": "http://x /* not a comment */", "plugins": [], }',
    '/work/repo/seat/.opencode/opencode.json': '﻿{}', '/cfg/opencode/plugins/.DS_Store': 'x', '/cfg/opencode/AGENTS.md': 'x', '/work/repo/seat/plugins/a.js': 'not a place 2.x reads' }), null);
});

// every place 2.2.0 was seen to read (test/guard-opencode2-live.test.ts), plus the home and the machine's own folder
for (const [where, file, text] of [
  ['the seat folder\'s config', '/work/repo/seat/opencode.json', '{"plugins":["some-package"]}'],
  ['a comment and trailing commas', '/work/repo/seat/.opencode/opencode.jsonc', '/* c */ {\n // c\n "plugins": [ "some-package", ],\n }'],
  ['a parent folder\'s config, under the older key', '/work/opencode.jsonc', '{"plugin":["some-package"]}'],
  ['a parent\'s .opencode config', '/work/repo/.opencode/opencode.json', '{"plugins":[{"package":"some-package"}]}'],
  ['a plugin entry that is not a list', '/work/repo/seat/opencode.json', '{"plugins":"some-package"}'],
  ['the home config', '/users/seat/.opencode/opencode.json', '{"plugins":["some-package"]}'],
  ['the config folder', '/cfg/opencode/opencode.jsonc', '{"plugins":["some-package"]}'],
  ['the machine\'s config', '/managed/opencode/opencode.json', '{"plugins":["some-package"]}'],
  ['a file in the seat\'s plugins folder', '/work/repo/seat/.opencode/plugins/some-package.ts', 'x'],
  ['a folder in a plugin folder', '/work/repo/seat/.opencode/plugins/some-package/index.js', 'x'],
  ['the singular folder', '/work/repo/.opencode/plugin/some-package.js', 'x'],
  ['a parent at the top of the disk', '/.opencode/plugins/some-package.js', 'x'],
  ['the home plugins folder', '/users/seat/.opencode/plugins/some-package.js', 'x'],
  ['the config folder\'s singular folder', '/cfg/opencode/plugin/some-package.js', 'x'],
  ['a third file beside the board\'s two', '/cfg/opencode/plugins/some-package.js', 'x'],
  ['the board\'s file name in the seat\'s folder', '/work/repo/seat/.opencode/plugins/cb-guard-v2.js', 'x'],
  ['the board\'s file name in the singular config folder', '/cfg/opencode/plugin/cb-guard.js', 'x'],
] as const) {
  test(`a 2.x seat may not start with a plugin from ${where}`, () => {
    const why = check({ ...BOARD, [file]: text }) ?? '';
    const named = file.includes('/plugin') ? file.split('/').slice(0, file.split('/').findIndex((p) => /^plugins?$/.test(p)) + 2).join('/') : file;
    assert.ok(why.replace(/\\/g, '/').includes(named), `names ${named}: ${why}`);
    if (text.includes('some-package')) assert.match(why, /some-package/);
    assert.match(why, /[Rr]emove/);
  });
}

test('a config or plugin folder that cannot be read stops the seat', () => {
  for (const [file, text] of [['/work/repo/seat/opencode.json', '{"plugins":'], ['/work/repo/seat/opencode.json', '[]'], ['/work/opencode.json', null],
    ['/work/repo/seat/opencode.json', '{"{env:KEY}":["some-package"]}'], ['/work/repo/seat/opencode.json', `{"a":"${'x'.repeat(1_100_000)}"}`]] as const) {
    const why = check({ [file]: text }) ?? '';
    assert.match(why, /cannot be (read|checked)/, String(text).slice(0, 40));
    assert.ok(why.replace(/\\/g, '/').includes(file), why);
  }
});


// A 2.x build is started only when someone has seen that build call the guard's hook for a tool call: the marker the
// plugin writes shows the hook is in, not that OpenCode calls it
test('only an accepted OpenCode 2.x version is started', () => {
  assert.equal(opencode2VersionRefusal('opencode v2.2.0\n'), null);
  assert.equal(opencode2VersionRefusal('opencode v2.2.0\r\n'), null);
  for (const out of ['opencode v2.2.1', 'opencode v2.2.0-beta.1', 'opencode v2.2.00', 'opencode v12.2.0', 'opencode v2.3.0 (compatible with v2.2.0)', 'opencode v1.19.4', 'opencode v2.2.0\nopencode v2.3.0', '2.2.0', '']) {
    assert.match(opencode2VersionRefusal(out) ?? '', /accepted: 2\.2\.0/, JSON.stringify(out));
  }
});

test('the guard counts as proven only by a marker holding this launch\'s nonce', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-oc2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'marker.json');
  assert.equal(guardProven(marker, 'nonce-of-this-launch'), false, 'no file');
  for (const text of ['', 'nonce-of-this-launch', 'null', '[]', '{}', '{"nonce":"an-older-launch","at":1}', '{"nonce":null}']) {
    writeFileSync(marker, text);
    assert.equal(guardProven(marker, 'nonce-of-this-launch'), false, JSON.stringify(text));
  }
  writeFileSync(marker, JSON.stringify({ nonce: 'nonce-of-this-launch', at: 1 }));
  assert.equal(guardProven(marker, 'nonce-of-this-launch'), true);
  assert.equal(guardProven(marker, ''), false, 'an empty nonce proves nothing');
  writeFileSync(marker, JSON.stringify({ nonce: '', at: 1 }));
  assert.equal(guardProven(marker, ''), false);
});

const NO_REPO: FreellmRule = { root: 'X:\\Work', allowed: ['X:\\Work\\alpha'], git: () => ({ ok: true, notRepo: true }) };
const A2 = makeOpencode2Adapter(undefined, undefined, NO_REPO);
const input2 = (extra: Partial<LaunchInput> = {}): LaunchInput => ({
  name: 'demo-R1@m', role: 'reviewer', repo: 'main', agent: 'opencode2', model: 'anthropic/claude-opus-5-5',
  board: 'C:/w/board', cwd: 'C:/w/x', env: { CB_ROLE: 'reviewer', CB_AGENT: 'opencode2', CB_OPENCODE_PORT: '41235' }, ...extra,
});
const seat2 = (p: string): SeatHandle => ({ machine: 'testbox', pane: p, agent: 'opencode2' });

test('opencode2 adapter: registry, MCP gate, defaultModelFor', () => {
  assert.equal(ADAPTERS.opencode2, opencode2Adapter);
  assert.ok(AGENT_KINDS.includes('opencode2'));
  assert.equal(opencode2Adapter.kind, 'opencode2');
  assert.equal(opencode2Adapter.relayStart, 'pane-prestart');
  assert.equal(defaultModelFor('opencode2', 'reviewer'), null);
  assert.throws(() => getAdapter('opencode2', { env: {} }), /agent "opencode2" cannot start a seat with MCP off/);
  assert.equal(getAdapter('opencode2', { env: { CB_MCP_GATE_OK: 'opencode2' } }), opencode2Adapter);
});

test('opencode2 buildLaunch: herdr kind opencode, PATH-shim args, no password, no OPENCODE_CONFIG*, no effort', () => {
  const s = A2.buildLaunch(input2({ env: { ...input2().env, OPENCODE_CONFIG: '/bad.json', OPENCODE_CONFIG_DIR: '/bad', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1' } }));
  assert.equal(s.kind, 'opencode');
  assert.deepEqual(s.args, ['C:/w/x', '--port', '41235', '--model', 'anthropic/claude-opus-5-5']);
  assert.deepEqual(s.prestart, { args: [] });
  assert.equal(s.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT, '1');
  assert.equal(s.env.OPENCODE_DISABLE_AUTOUPDATE, '1');
  assert.deepEqual(Object.keys(s.env).filter((k) => /^(OPENCODE_CONFIG|ANTHROPIC_|CLAUDECODE)/i.test(k)), []);
  assert.throws(() => A2.buildLaunch(input2({ model: '' })), /provider\/model/);
  assert.throws(() => A2.buildLaunch(input2({ model: 'opus' })), /provider\/model/);
  assert.throws(() => A2.buildLaunch(input2({ effort: 'high' })), /takes no effort/);
  assert.throws(() => A2.buildLaunch(input2({ cwd: 'rel/path' })), /absolute cwd/);
  assert.throws(() => A2.buildLaunch(input2({ env: { CB_ROLE: 'reviewer' } })), /CB_OPENCODE_PORT/);
  for (const k of ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'opencode_password']) {
    assert.throws(() => A2.buildLaunch(input2({ env: { ...input2().env, [k]: 'pw' } })), /refuses OPENCODE_PASSWORD/, k);
  }
  assert.throws(() => A2.buildLaunch(input2({ model: 'freellmapi/auto', cwd: 'X:\\Work\\secret' })), /freellmapi refused/);
  assert.doesNotThrow(() => A2.buildLaunch(input2({ model: 'freellmapi/auto', cwd: 'X:\\Work\\alpha\\ok' })));
});

test('opencode2 deliver, isAlive and sessionId use /api/session/<id> and refuse HTML web pages', async (t) => {
  const p = `oc2-${process.pid}-1`;
  t.after(() => clearOpencodeEndpoint('testbox', p));
  const calls: { url: string; init: any }[] = [];
  const fake = (answers: (Response | Error)[]) => async (url: string, init?: any) => {
    calls.push({ url, init });
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

  assert.equal(opencode2Adapter.sessionId?.(seat2(p)), null);
  assert.equal(await makeOpencode2Adapter(fake([])).isAlive(seat2(p)), false);
  await assert.rejects(makeOpencode2Adapter(fake([])).deliver(seat2(p), 'hi'), /no opencode2 endpoint/);

  // endpoint without session id is refused
  writeOpencodeEndpoint('testbox', p, { port: 41235, password: 'pw' });
  assert.equal(await makeOpencode2Adapter(fake([])).isAlive(seat2(p)), false);
  await assert.rejects(makeOpencode2Adapter(fake([])).deliver(seat2(p), 'hi'), /no session id/);

  writeOpencodeEndpoint('testbox', p, { port: 41235, password: 'pw', session: 'ses_abc' });
  assert.equal(opencode2Adapter.sessionId?.(seat2(p)), 'ses_abc');

  await makeOpencode2Adapter(fake([json({ ok: true })])).deliver(seat2(p), 'hello 2x');
  assert.equal(calls[0]!.url, 'http://127.0.0.1:41235/api/session/ses_abc/prompt');
  assert.equal(calls[0]!.init.method, 'POST');
  assert.equal(calls[0]!.init.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0]!.init.body), { text: 'hello 2x' });
  assert.equal(calls[0]!.init.headers.authorization, 'Basic ' + Buffer.from('opencode:pw').toString('base64'));
  await assert.rejects(makeOpencode2Adapter(fake([json({}, 500)])).deliver(seat2(p), 'x'), (e: Error) => /answered 500/.test(e.message) && !e.message.includes('pw'));

  assert.equal(await makeOpencode2Adapter(fake([json({ id: 'ses_abc' })])).isAlive(seat2(p)), true);
  assert.equal(calls.at(-1)!.url, 'http://127.0.0.1:41235/api/session/ses_abc');
  // 2.x returns 200 HTML for unknown routes (like /global/health): never counts as alive
  assert.equal(await makeOpencode2Adapter(fake([new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })])).isAlive(seat2(p)), false);
  for (const st of [401, 403, 404]) assert.equal(await makeOpencode2Adapter(fake([json({}, st)])).isAlive(seat2(p)), false, String(st));
  assert.equal(await makeOpencode2Adapter(fake([json({}, 500)])).isAlive(seat2(p)), true);
  assert.equal(await makeOpencode2Adapter(fake([new DOMException('timed out', 'TimeoutError')])).isAlive(seat2(p)), true);
  assert.equal(await makeOpencode2Adapter(fake([Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })])).isAlive(seat2(p)), false);
});

test('opencode2 spec methods', () => {
  assert.equal(opencode2Adapter.guardInstallSpec('/board', 'win32').targetPath, '~/.config/opencode/plugins/cb-guard-v2.js');
  assert.equal(opencode2Adapter.guardInstallSpec('/board', 'win32').shimFile, '/board/kit/guard/shim-opencode.mjs');
  assert.match(opencode2Adapter.mcpGate ?? '', /opencode2 mcp list/);
  assert.deepEqual(opencode2Adapter.mcpOff('/board').args, []);
  assert.match(opencode2Adapter.trustSpec([], 'win32').dialogHint, /OpenCode 2\.x/);
  assert.equal(opencode2Adapter.userRulesFile('/h', {}), join('/h', '.config', 'opencode', 'AGENTS.md'));
});

test('#4971: opencode2GlobalFilesRefusal checks only global and machine config folders, ignoring project/parent/home files', () => {
  const g = (files: Record<string, string | null>) => opencode2GlobalFilesRefusal(ENV, disk(files), 'win32');
  assert.equal(g({ ...BOARD, '/work/repo/seat/opencode.json': '{"plugins":["some-package"]}', '/work/repo/seat/.opencode/plugins/x.js': 'x', '/users/seat/.opencode/plugins/y.js': 'x' }), null);
  assert.match(g({ ...BOARD, '/cfg/opencode/plugins/extra.js': 'x' }) ?? '', /extra\.js/);
  assert.match(g({ ...BOARD, '/cfg/opencode/opencode.json': '{"plugins":["pkg"]}' }) ?? '', /pkg/);
  assert.match(g({ ...BOARD, '/managed/opencode/plugins/m.js': 'x' }) ?? '', /m\.js/);
});
