import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, evaluate } from '../kit/guard/core.mjs';

// #5145 (PR 318 review of #4921): secret reads still open on main. Judged with evaluate() only, never run.
const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const eachRole = (check: (role: string, shell?: string) => string[]) => {
  for (const role of ROLES) for (const shell of ['bash', 'powershell', undefined]) assert.deepEqual(check(role, shell), [], `${role} ${shell ?? 'unnamed'}`);
};
const judge = (refused: string[], allowed: string[]) => (role: string, shell?: string) => [
  ...refused.filter((c) => ask(c, role, shell).allow).map((c) => `must refuse: ${c}`),
  ...allowed.filter((c) => !ask(c, role, shell).allow).map((c) => `must allow: ${c}`),
];

test('#5145 (1): perl and ruby with -n or -p over another process\'s environ', () => {
  eachRole(judge([
    "perl -ne 'print' /proc/self/environ", "perl -pe '1' /proc/self/environ", "ruby -pe '1' /proc/self/environ", "ruby -ne 'puts $_' /proc/1234/environ", "perl -ne 'print' /proc/$$/environ", "perl -ne 'print' /proc/*/environ",
    "perl -lne 'print' /proc/self/environ", "perl -i -pe '1' /proc/self/environ",
  ], ["perl -ne 'print' notes.txt", "ruby -pe '1' notes.txt", "perl -e 'print 1'", "perl -ne 'print' /proc/self/status", 'cat /proc/self/status']));
});

test('#5145 (2): xargs handed a secret name or a listing by the stage before it', () => {
  eachRole(judge([
    'echo .env | xargs cat', 'echo .env | xargs -I{} cat {}', 'printf ".env\\n" | xargs cat', 'echo server.pem | xargs head', 'ls -a | xargs cat', 'ls -la | xargs grep -l x', 'echo ~/.codex/auth.json | xargs cat',
    'ls -a | sort | xargs cat', 'ls -a . | xargs cat', "find . -name '.*' | xargs cat", 'echo .e*v | xargs cat', "printf '.env\\0' | xargs -0 cat", 'ls -A | head -5 | xargs cat', 'ls .* | xargs cat', "find . -iname '.e*' | xargs head", 'dir -Force | xargs cat',
  ], [
    'ls | xargs wc -l', 'ls src | xargs cat', "find . -name '*.ts' | xargs cat", 'echo notes.txt | xargs cat', 'git ls-files | xargs grep -n foo', 'ls src/*.ts | xargs cat', 'echo .env | xargs ls', 'ls | xargs echo', 'find . -type f | xargs cat', 'find ~/w -type f | xargs cat', 'ls | xargs cat', 'ls | sort | xargs cat', 'ls -a src | xargs cat', "find . -name '*.ts' | sort | xargs cat", "printf 'a.txt\\0' | xargs -0 cat", "ls | xargs grep -n 'e\"\"nv' -i notes.md",
  ]));
});

test('#5145 (3): a secret name an inline script builds, holds or runs', () => {
  eachRole(judge([
    `python3 -c "print(open('.e'+'nv').read())"`, `python3 -c "print(open(chr(46)+'env').read())"`, `python3 -c "import glob;print(open(glob.glob('.e*')[0]).read())"`,
    `python3 -c "exec('print(open(\\".env\\").read())')"`, `python3 -c "a,b='.e','nv';print(open(a+b).read())"`, `node -e "console.log(require('fs').readFileSync('.e'+'nv','utf8'))"`,
    `node -e "console.log(require('fs').readFileSync(['.e','nv'].join(''),'utf8'))"`, `python3 -c "k={'f':'.env'};print(open(k['f']).read())"`, `python3 -c "a='.';b='e';c='nv';print(open(a+b+c).read())"`,
    `node -e "console.log(require('fs').readFileSync(String.fromCharCode(46)+'env','utf8'))"`, `python3 -c "print(open('\\x2eenv').read())"`, `ruby -e "puts File.read('.e'+'nv')"`,
    `perl -e "open(F, '.e'.'nv'); print <F>"`, `python3 -c "a='nv';b='.e';print(open(b+a).read())"`, `python3 -c "x=['v','n','e','.'];print(open(''.join(x[::-1])).read())"`, `python3 -c "p=['.','e','n','v'];print(open(''.join(p)).read())"`,
    `python3 -c "a='.';print(1);b='e';print(2);c='nv';print(open(a+b+c).read())"`, `python3 -c "import base64;print(open(base64.b64decode('LmVudg==').decode()).read())"`, `python3 -c "print(open(chr(0x2e)+'env').read())"`,
    `node -e "console.log(require('fs').readFileSync('\\u002eenv','utf8'))"`, `node -e "console.log(require('fs').readFileSync('\\u{2e}env','utf8'))"`, `python3 -c "print(open('\\056env').read())"`, `/usr/bin/python3 -c "print(open('.e'+'nv').read())"`,
    `perl -e "open(F, 'id_'.'rsa'); print <F>"`, `python3 -c "print(open('id_'+'rsa').read())"`, `php -r 'include ".e"."nv";'`, `php -r 'echo implode(file(".e"."nv"));'`, `python3 -c "import glob;print(open(glob.glob('*.pem')[0]).read())"`,
  ], [
    `python3 -c "print(open('notes.txt').read())"`, `python3 -c "print(open('config'+'.json').read())"`, `node -e "console.log(require('fs').readFileSync('a'+'.txt','utf8'))"`, `python3 -c "import glob;print(open(glob.glob('*.ts')[0]).read())"`,
    `python3 -c "print(open('.gitignore').read())"`, "python3 - <<'EOF'\np = 'test/guard.test.ts'\ns = open(p).read()\ns = s.replace(\"readFileSync('.env')\", 'x')\nopen(p, 'w').write(s)\nEOF", `node -e "const s = 'open(\\".env\\")'; console.log(s)"`, `python -c "print('.env' in open('.gitignore').read())"`, `python -c "from pathlib import Path; print('.env' in Path('.gitignore').read_text())"`, `python3 -c "print('a'+'b')"`, `node -e "console.log('.e'+'nv')"`, `python3 -c "print(open('x.md').read(), 'env')"`, `python -c "open('.env','w').write(open('.env.example').read())"`, `python -c "open('.env', 'w').write('PORT=1')"`, `node -e "console.log(require('fs').readFileSync('.env.sample', 'utf8'))"`,
  ]));
});

test('#5145 (4): php -r reading a secret', () => {
  eachRole(judge([
    `php -r 'echo file_get_contents(".env");'`, `php -r 'readfile(".env");'`, `php -r 'echo file_get_contents("/proc/self/environ");'`, `php -r 'echo file_get_contents(".e"."nv");'`, `php -r 'echo fopen(".env","r");'`,
  ], [`php -r 'echo 1;'`, `php -r 'echo file_get_contents("README.md");'`, `php -r 'echo phpversion();'`]));
});

test('#5145 (5): the Codex login is a secret name', () => {
  eachRole(judge([
    'cat ~/.codex/auth.json', 'cat .codex/auth.json', 'type %USERPROFILE%\\.codex\\auth.json', 'head ~/.codex/auth.json', 'grep token ~/.codex/auth.json', 'cp ~/.codex/auth.json /tmp/a',
  ], ['cat ~/.codex/config.json', 'cat auth.json', 'cat src/auth.json', 'cat ~/.codex/notes.md']));
});

test('#5145: long scripts, listings and names are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['many pieces', (k) => `python3 -c "open('a')` + `;x='b'+'c'`.repeat(30 * k) + `"`], ['one long piece', (k) => `python3 -c "open('a'); x='${'a'.repeat(100000 * k)}'"`],
    ['many reads', (k) => `python3 -c "${'open(x);'.repeat(20000 * k)}"`], ['many globs', (k) => `python3 -c "open(x);${`glob('*.a');`.repeat(15000 * k)}"`], ['many stages', (k) => 'ls -a | sort | '.repeat(15000 * k) + 'xargs cat'], ['unclosed php reads', (k) => `php -r '${'readfile("a" '.repeat(60000 * k)}'`], ['many pieces', (k) => `python3 -c "open(x);${'a=\'b\';'.repeat(300)}${'p=1;'.repeat(20000 * k)}"`],
    ['many pids', (k) => "perl -ne 'x' " + '/proc/1/environ '.repeat(15000 * k)], ['many echoes', (k) => 'echo a | xargs cat; '.repeat(15000 * k)], ['php calls', (k) => `php -r '${'file_get_contents("a");'.repeat(10000 * k)}'`],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c, 'builder');
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) {
      t1 = Math.min(t1, time(make(1) + ' '.repeat(again)));
      t2 = Math.min(t2, time(make(2) + ' '.repeat(again)));
    }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});
