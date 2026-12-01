import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, evaluate } from '../kit/guard/core.mjs';

// #5145 round six (the PR 383 review at 8246ad0, with the lead's ruling): an inline script's code is judged, never message text; a name is
// spelled only from pieces joined by an operator in order; a secret name held anywhere in the code refuses unless it is plainly data;
// decoders; a glob that can match a dot name. Only judged with evaluate(), never run.
const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const judge = (refused: string[], allowed: string[]) => {
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', 'powershell', undefined]) {
    for (const c of refused) if (ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c.slice(0, 110)}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c.slice(0, 110)}`);
  }
  assert.deepEqual(bad, []);
};

test('#5145 round six: a name held in a collection, a call or a lambda, at any distance, refuses; plain data does not', () => {
  const far = 'x = 1; '.repeat(60);
  judge([
    `python3 -c "k=dict(f='.env'); print(open(k['f']).read())"`, `python3 -c "k=[str('.env')]; print(open(k[0]).read())"`, `python3 -c "k=('.env',); print(open(k[0]).read())"`, `python3 -c "k=['${far}', '.env']; print(open(k[1]).read())"`,
    `python3 -c "r=lambda p: open(p).read(); print(r('.env'))"`, `node -e "const r=(p)=>require('fs').readFileSync(p); console.log(r('.env'))"`, `python3 -c "k={'f':'.env'}; print(open(k['f']).read())"`,
    `python3 -c "print([open(f).read() for f in ['a.txt', '.env']])"`,
  ], [
    `python3 -c "print('.env' in open('.gitignore').read())"`, `python3 -c "s=open('x.md').read(); print(s.replace('.env', 'x'))"`, `node -e "console.log(require('fs').readFileSync('a.txt','utf8').includes('.env'))"`,
    `python3 -c "open('.env', 'w').write('PORT=1')"`, `python -c "import shutil; shutil.copy('.env.example', '.env')"`, `node -e "require('fs').copyFileSync('.env.example', '.env')"`, `python3 -c "print(open('x.md').read().count('.env'))"`, `python3 -c "print(open('x.md').read().startswith('.env'))"`, `node -e "const s = 'open(\\".env\\")'; console.log(s)"`,
    "python3 - <<'EOF'\np = 'test/guard.test.ts'\ns = open(p).read()\ns = s.replace(\"readFileSync('.env')\", 'x')\nopen(p, 'w').write(s)\nEOF",
  ]);
});

test('#5145 round six: decoders (octal of 1 to 3 digits, fromCharCode with any arguments, bytes, map(chr), Buffer.from, glob of dot names)', () => {
  judge([
    `python3 -c "print(open('\\56env').read())"`, `python3 -c "print(open('\\056env').read())"`, `node -e "console.log(require('fs').readFileSync(String.fromCharCode(46,101,110,118),'utf8'))"`,
    `python3 -c "print(open(bytes([46,101,110,118]).decode()).read())"`, `python3 -c "print(open(''.join(map(chr,[46,101,110,118]))).read())"`, `node -e "console.log(require('fs').readFileSync(Buffer.from([46,101,110,118]).toString()))"`,
    `python3 -c "import glob;print(open(glob.glob('.*')[0]).read())"`, `python3 -c "print(open('.e%s' % 'nv').read())"`, `python3 -c "print(open('.e{}'.format('nv')).read())"`, `python3 -c "print(open('%s%s' % ('.e', 'nv')).read())"`,
    `python3 -c "a='.e'; b='nv'; print(open(f'{a}{b}').read())"`, `python3 -c "print(open('.e' 'nv').read())"`, `python3 -c "print(open(''.join(['.e','nv'])).read())"`, `node -e "console.log(require('fs').readFileSync(['.e','nv'].join(''),'utf8'))"`,
    `python3 -c "import os;[print(open(f).read()) for f in os.listdir('.')]"`, `node -e "const fs=require('fs');for (const f of fs.readdirSync('.')) console.log(fs.readFileSync(f,'utf8'))"`,
  ], [
    `python3 -c "print(open('x\\56md').read())"`, `node -e "console.log(require('fs').readFileSync(String.fromCharCode(97,46,116,120,116),'utf8'))"`, `python3 -c "print(open(bytes([110,111,116,101,115]).decode()).read())"`,
    `python3 -c "import glob;print(open(glob.glob('*.ts')[0]).read())"`, `python3 -c "import re;print(re.match('.*foo', open('a.txt').read()))"`,
  ]);
});

test('#5145 round six: names are spelled only from pieces joined in order; the order-free false blocks are allowed; messages are never code', () => {
  judge([
    `python3 -c "print(open('.' + 'env').read())"`,
  ], [
    `python3 -c "print(open('./env/dev.json').read())"`, `python3 -c "import os;print(open(os.path.join('.', 'env', 'dev.json')).read())"`, `python3 -c "x='';print('.aws/' in x, 'credentials' in x)"`, `python3 -c "print('.'.join(c['env']))"`,
    `cb log 5145 "rows: python -c \\"print(open('.e'+'nv').read())\\" now refuses"`, `gh pr create --body "python3 -c \\"open('.env')\\" is refused"`,
  ]);
});

test('#5145 round six: a commit message that quotes the code is no code', () => {
  assert.equal(ask(`git commit -m "guard: python -c open('.e'+'nv') refuses"`, 'builder').allow, true);
});

test('#5145 round six: long scripts, many pieces and many variables are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['many reads', (k) => `python3 -c "${'open(x);'.repeat(8000 * k)}"`], ['many pieces', (k) => `python3 -c "open(x);${`a='b';`.repeat(200)}${'p=1;'.repeat(8000 * k)}"`], ['long concat', (k) => `python3 -c "open(x); y=${`'a'+`.repeat(300)}'b'${' '.repeat(30000 * k)}"`],
    ['many vars', (k) => `python3 -c "open(x);${'a=1;'.repeat(15000 * k)}"`], ['long string', (k) => `python3 -c "open(x); y='${'a'.repeat(100000 * k)}'"`], ['many escapes', (k) => `python3 -c "open(x); y='${'\\\\x41'.repeat(20000 * k)}'"`],
    ['many joins', (k) => `python3 -c "open(x);${`'a'.join(['b','c']);`.repeat(10000 * k)}"`],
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
