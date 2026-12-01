// #5273: a secret file named in one segment and read in another (a for loop whose body cats the loop variable, the path echoed into
// xargs cat or a while read loop, a variable or an array holding the path and a later cat of it) is refused for every role, as a
// direct cat of the path is. Ordinary loops over other files stay allowed. Pure: evaluate() only; nothing is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const ask = (command: string, role: string) => evaluate({ tool: 'shell', command, role }) as { allow: boolean; reason?: string };
const refused = (rows: string[]) => {
  for (const role of ROLES) for (const c of rows) {
    const v = ask(c, role);
    assert.equal(v.allow, false, `${role} must be refused: ${c}`);
    assert.match(v.reason ?? '', /secret files/, c);
  }
};
const passes = (rows: string[]) => {
  for (const role of ROLES) for (const c of rows) assert.deepEqual(ask(c, role), { allow: true }, `${role} must pass: ${c}`);
};

test('a secret named in one segment and read in another is refused', () => {
  refused([
    'for f in .env; do cat $f; done', 'for f in .env .env.local; do cat "$f"; done', 'for f in ~/.netrc; do head -1 $f; done', 'for f in .env; do while read l; do echo $l; done < $f; done',
    'echo .env | xargs cat', 'printf "%s\\n" .env | xargs -I{} cat {}', 'echo .env | while read f; do cat $f; done', 'ls .env | xargs cat', 'find . -name .env | xargs cat',
    'a=(.env); cat ${a[0]}', 'p=.env; cat $p', 'p=.env; cat "$p"', 'p=.env; Get-Content $p', 'p=~/.aws/credentials; cat $p', 'f=.env; head -n 1 ${f}', 'f=.env; grep KEY $f', 'f=.env; cp $f /tmp/x',
    'p=.env && cat $p', 'p=.env\ncat $p', 'p=.env; x=$(cat $p)', 'for f in .env; do tee /tmp/x < $f; done',
  ]);
});

test('loops and variables over other files, and a secret named but not read, stay allowed', () => {
  passes([
    'for f in a.txt b.txt; do cat $f; done', 'echo a.txt | xargs cat', 'p=a.txt; cat $p', 'ls .env; cat README.md', 'ls .env && echo done', 'cat .env.example', 'p=.env.example; cat $p', 'for f in .env; do echo $f; done',
    'p=.env; echo $p', 'p=.env; ls $p', 'for f in .env; do wc -c $f; done', 'docker compose --env-file .env up -d', 'node --env-file=.env app.js; cat $LOG', 'for f in src/*.ts; do cat $f; done',
    'git ls-files | xargs cat', 'ls | xargs cat', 'head -1 `git ls-files | head -1`; ls -la .env', 'ls -la .env; cat $(git ls-files | head -1)', 'ls .env; wc -l $(ls src)',
  ]);
});

test('the cross-segment reading stays linear', () => {
  const t0 = Date.now();
  evaluate({ tool: 'shell', command: `${'p=a; '.repeat(20000)}cat $p`, role: 'builder' });
  evaluate({ tool: 'shell', command: `p=.env; ${'echo $p; '.repeat(20000)}cat $p`, role: 'builder' });
  evaluate({ tool: 'shell', command: `${'for f in a b; do cat $f; done; '.repeat(5000)}`, role: 'builder' });
  assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
});

// PR 384 round two
const ps = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, shell: 'powershell' }) as { allow: boolean; reason?: string };
test('PowerShell: a splat is an operand, and a reader fed by a listing that names a secret reads it', () => {
  for (const role of ROLES) for (const c of ['ls .env | cat', 'Get-Item .env | gc', 'ls .env | sls .', 'gci .env | Get-Content', "$a=@('.env'); gc @a", "$h=@{Path='.env'}; Get-Content @h", 'Get-ChildItem .env | Select-String x', "ls ~/.netrc | type"]) {
    const v = ps(c, role);
    assert.equal(v.allow, false, `${role} must be refused: ${c}`);
    assert.match(v.reason ?? '', /secret files/, c);
  }
  for (const c of ['ls src | cat', 'Get-Item a.txt | gc', 'ls .env.example | cat', 'ls .env', 'ls .env; cat README.md', "$a=@('a.txt'); gc @a"]) assert.equal(ps(c).allow, true, c);
});

test('--env-file is no read only after a program that takes it', () => {
  refused(['echo --env-file .env | xargs -n1 cat', 'for f in --env-file .env; do cat -- "$f"; done', 'printf "%s\\n" --env-file=.env | xargs cat']);
  passes(['node --env-file=.env app.js; cat $LOG', 'docker run --env-file .env img; cat $LOG', 'bun --env-file=.env run x; cat $f', 'FOO=1 node --env-file .env a.js; tail $LOG']);
});

test('single-quoted text, heredoc bodies and a lone % are no operand or name', () => {
  passes([
    "ls .env; awk '{print $1}' data.txt", "ls .env; sed -n '$p' log.txt", "ls .env; grep -c '%s' fmt.c", 'ls .env; git show -s --format=%H HEAD', "gh pr create --body-file - <<'EOF'\nmentions .env here\nEOF\ntail $LOG",
    "cat <<'EOF' > notes.md\nthe .env file\nEOF\ncat $LOG", 'ls .env; scp a user@host:b', "ls .env; cat 'a b'",
  ]);
  refused(['ls .env; cat $f', 'ls .env; cat %f%', "ls .env; echo x <<'EOF'\n.env\nEOF\ncat $p; cat .env"]);
});
