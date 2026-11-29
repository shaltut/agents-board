// OpenCode 2.x seats (#4817 slice 2). Pure: no database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { guardProven, opencode2FilesRefusal, opencode2VersionRefusal } from '../cli/agents/opencode2.ts';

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
