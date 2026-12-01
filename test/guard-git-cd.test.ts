// #5136 + #5199: one model of a cd (Set-Location, pushd) followed by relative writes, for a fenced folder and for the git
// folder, and the other ways a git-folder write is built: a variable, a pipe or xargs carrying git rev-parse --git-dir, escaped
// separators, a Join-Path of .git and hooks. Rows asked of evaluate() only (nothing is run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const BS = String.fromCharCode(92);
const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const refused = (rows: string[]) => {
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
};

test('a cd into a fenced folder, inside a -c string too, guards the write after it', () => {
  const dirs = ['.claude', '~/.claude', '.codex', '~/.codex', '.pi', '.agents'];
  const writes = ['cp x settings.json', 'echo x > hooks.json', 'tee hooks.json < x', 'sed -i s/a/b/ settings.json', 'mv x settings.json', 'rm settings.json'];
  const wrong: string[] = [];
  for (const d of dirs) for (const w of writes) {
    for (const c of [`cd ${d} && ${w}`, `bash -c "cd ${d} && ${w}"`, `bash -c 'cd ${d}; ${w}'`, `sh -c "pushd ${d}; ${w}"`, `bash -lc "cd ${d} && ls && ${w}"`, `pwsh -c 'Set-Location ${d}; ${w}'`]) {
      if (run('builder', c).allow) wrong.push(c);
    }
  }
  // (a write that stays in the fenced folder is only a fence write where it names a fenced file: .claude/skills is ordinary)
  assert.deepEqual(wrong.filter((c) => /\.claude|\.codex/.test(c)).slice(0, 5), []);
});

test('a cd into the git folder, however it is named, guards the relative write after it', () => {
  refused([
    'cd .git && cp x hooks/pre-commit', 'cd .git; echo x > config', 'cd .git/hooks && cp x pre-commit', 'cd .git/hooks; tee pre-push < x', 'pushd .git/hooks && cp x pre-commit',
    'cd "$(git rev-parse --git-dir)" && cp x hooks/pre-commit', 'cd $(git rev-parse --git-dir) && echo x > config', 'cd "$GIT_DIR" && cp x hooks/pre-commit', 'cd ../.git && cp x config',
    'Set-Location .git; Copy-Item x hooks/pre-commit', 'Set-Location (git rev-parse --git-dir); Set-Content config x', 'bash -c "cd .git && cp x hooks/pre-commit"', `sh -c 'cd .git/hooks; echo x > pre-commit'`,
    'cd .git && ls && cp x hooks/pre-commit', 'cd .git && sed -i s/a/b/ config', 'cd .git && mv x hooks/pre-push', 'cd .git && ln -s x hooks/pre-commit', 'cd "$(git rev-parse --git-common-dir)" && cp x config',
    'cd src && cd ../.git && cp x config', 'cd .git/worktrees/a && echo x > config.worktree', 'pwsh -c "Set-Location .git; Copy-Item x hooks/pre-commit"', 'cd -P .git && cp x hooks/pre-commit',
  ]);
});

test('a variable, a pipe or xargs that carries the git folder, escaped separators and a Join-Path of .git and hooks', () => {
  refused([
    'g=$(git rev-parse --git-dir); cp x "$g/hooks/pre-commit"', 'g=$(git rev-parse --git-dir) && cp x $g/hooks/pre-commit', 'export g=$(git rev-parse --git-dir); echo x > "${g}/config"',
    'git rev-parse --git-dir | xargs -I{} cp x {}/hooks/pre-commit', 'git rev-parse --git-dir | xargs -I{} tee {}/config < x', 'git rev-parse --git-common-dir | xargs -I % cp x %/hooks/pre-push',
    'cp x a' + BS + ';b' + BS + ' c/../.git/hooks/pre-commit', 'mv x a' + BS + '&b/../.git/config', 'tee a' + BS + '|b/../.git/hooks/post-commit < z', 'cp x a' + BS + ' b/../.git/hooks/pre-push',
    '(git rev-parse --git-dir) | Join-Path -ChildPath hooks/pre-commit | % { Copy-Item x $_ }', '$g = git rev-parse --git-dir; Copy-Item x (Join-Path $g hooks/pre-commit)',
    '$g = (git rev-parse --git-dir); Set-Content "$g/config" x', 'Copy-Item x (Join-Path (git rev-parse --show-toplevel) .git hooks pre-commit)', 'Copy-Item x (Join-Path (git rev-parse --show-toplevel) ".git" "hooks" "pre-push")',
    'Copy-Item x ([IO.Path]::Combine((git rev-parse --show-toplevel), ".git", "config"))', 'git rev-parse --git-dir | ForEach-Object { Copy-Item x "$_/hooks/pre-commit" }',
    'git rev-parse --git-dir | % { cp x (Join-Path $_ hooks/pre-commit) }', 'for d in $(git rev-parse --git-dir); do cp x "$d/hooks/pre-commit"; done', 'd=$(git rev-parse --git-dir); echo x >> $d/config',
  ]);
});

test('ordinary cds, reads in the git folder, other folders and messages stay allowed', () => {
  const rows = ['cd .git && ls', 'cd .git && cat config', 'cd .git/hooks && ls -l && cat pre-commit', 'cd src && cp x y', 'cd .gitx && cp a b', 'cd .github && cp x y.yml', 'cd .git; cd ..; cp x y',
    'cd .git && cd - && cp x y', 'pushd .git && popd && cp x y', 'g=$(git rev-parse --git-dir); cat "$g/config"', 'g=$(git rev-parse --show-toplevel); cp x "$g/src/a.ts"', 'git rev-parse --git-dir | xargs -I{} ls {}/hooks',
    'git rev-parse --git-dir | xargs -I{} cat {}/config', 'cp x a' + BS + ';b' + BS + ' c/../src/a.ts', 'cp x ' + BS + ';y', '$g = git rev-parse --git-dir; Get-Content (Join-Path $g config)', 'Copy-Item x (Join-Path (git rev-parse --show-toplevel) src a.ts)',
    'bash -c "cd src && cp x y"', "bash -c 'cd .git && ls'", 'git commit -m "cd .git && cp x hooks/pre-commit is refused"', 'cb log 5 "g=$(git rev-parse --git-dir); cp x $g/hooks/pre-commit"', 'cd .claude/skills && cp x a.md',
    'cd .claude && ls', 'cd .claude; cat settings.json', 'cd $(git rev-parse --show-toplevel) && cp x src/a.ts', 'cd "$(git rev-parse --git-dir)" && ls'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('long runs of cds, variables and pipes are judged in time', () => {
  for (const c of ['cd .git; '.repeat(30000) + 'ls', 'g=$(git rev-parse --git-dir); '.repeat(20000) + 'ls', 'git rev-parse --git-dir | xargs '.repeat(20000) + 'ls', 'cd a && '.repeat(40000) + 'cp x y',
    `cp x ${('a' + BS + ';b' + BS + ' c/').repeat(20000)}y`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

// PR 342 review
test('the folder is tracked: .. and relative steps, cd -, OLDPWD, pushd/popd, a cd in ( ) { } and if, a variable holding .git', () => {
  refused([
    'cd .git && cd hooks && cp ../../x pre-commit', 'cd .git/hooks && cd .. && cp ../x config', 'cd .git/hooks && cd ../.. && cd .git && cp x config', 'cd .git/hooks; cd ..; cd -; cp x pre-commit', 'cd .git; cd hooks; cd ..; cd "$OLDPWD"; cp x pre-commit',
    'pushd .git; pushd hooks; popd; cp x config', 'cd .git; (cd hooks && cp x pre-commit)', '(cd .git && cp x config)', '{ cd .git; cp x config; }', 'if true; then cd .git; cp x config; fi', 'cd a/../.git && cp x config',
    'd=.git; cd $d && cp x hooks/pre-commit', 'd=.git; cd "$d"; cp x hooks/pre-commit', '$d = ".git"; Set-Location $d; Copy-Item x hooks/pre-commit', "$d = '.git'; Set-Location -Path $d; Set-Content config x",
    'cd "$(some-unknown-thing)" && cp x hooks/pre-commit', 'cd $X && echo x > config', 'cd $X; cp x .git/config', 'cd .git && cd ../.git && cp x config',
    'Copy-Item x (Join-Path -Path .git -ChildPath hooks/pre-commit)', 'Copy-Item x (Join-Path -ChildPath hooks/pre-commit -Path .git)', 'git rev-parse --git-dir | while read d; do cp x "$d/hooks/pre-commit"; done',
    'git rev-parse --git-dir | while read -r d; do echo x > "$d/config"; done',
  ]);
});

test('a write that leaves the git folder, and git reads from inside it, stay allowed', () => {
  const rows = ['cd .git && cat HEAD > /tmp/head.txt', 'cd .git && cp HEAD /tmp/head.txt', 'cd .git && cp config ../backup-config', 'cd .git/hooks && cp pre-commit ../../saved', 'cd .git && git branch -a', 'cd .git && git remote -v',
    'cd .git && git config -l', 'cd .git && git count-objects -v', 'cd .git && git log -1', 'cd .git && ls hooks && cat config', 'cd .git && cd .. && cp x y', 'cd .git; cd ..; echo x > notes.txt', 'cd .git/hooks && cd ../.. && cp x y',
    'pushd .git && popd && cp x y', '(cd .git && ls); cp x y', 'cd .git && cd - && cp x config.example', 'cd src && cd ../.. && cp x y', 'd=.git; ls $d; cp x y', 'd=src; cd $d && cp x y', 'cd "$HOME" && cp x y', 'cd $X && cp x y.txt'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

// PR 342 review: the fenced folders get the same folder tracking
test('a fenced folder followed through .. , cd -, OLDPWD, pushd, parentheses and a variable', () => {
  refused([
    'cd .claude/skills && cd .. && cp x settings.json', 'cd .claude && cd skills && cd .. && echo x > settings.json', 'd=.claude; cd $d && cp x settings.json', 'd=.claude; cd "$d"; echo x > settings.json',
    '$d = ".claude"; Set-Location $d; Copy-Item x settings.json', '(cd .claude && cp x settings.json)', '{ cd .claude; cp x settings.json; }', 'if true; then cd .claude; cp x settings.json; fi',
    'cd .claude/skills; cd ..; cd -; cp x ../settings.json', 'pushd .claude; pushd skills; popd; cp x settings.json', 'cd .claude; cd skills; cd ..; cd "$OLDPWD"; cd ..; cp x settings.json',
    'cd .codex/sub && cd .. && cp x hooks.json', 'cd .codex/sub; cd ..; cd -; cd ..; cp x config.toml', 'cd ~/.claude/skills && cd .. && cp x settings.json', 'cd .claude-board/guard && cd .. && cp x runner.json',
    'cd .pi/agent && cp x settings.json', 'cd .pi && cd agent && cd .. && echo x > agent/auth.json',
  ]);
});

test('a fenced folder: writes that leave it, and the plain work inside, stay allowed', () => {
  const rows = ['(cd .claude && ls); cp x settings.json.bak', 'cd .claude && cd .. && cp x y', 'cd .claude/skills && cp x a.md', 'cd .claude && cat settings.json', 'cd .claude/skills && cd .. && ls', 'cd .claude/agents && cp x a.md', 'd=.claude; ls $d', 'd=src; cd $d && cp x y', 'cd .codex && cat hooks.json'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

// PR 342 review, round two: the pushd stack, a cd read through its prefixes, and a > that is only text
test('a bare pushd and pushd +N rotate the stack; a folder the tracker cannot follow fails closed', () => {
  refused([
    'pushd .git >/dev/null; pushd /tmp >/dev/null; pushd >/dev/null; cp ../x hooks/pre-commit',
    'pushd .git >/dev/null; pushd /tmp >/dev/null; pushd +1 >/dev/null; cp ../x hooks/pre-commit',
    'pushd .git; pushd /tmp; pushd; cp x hooks/pre-commit',
    'pushd .git; pushd /tmp; pushd -1; cp x hooks/pre-commit',
    'pushd .git; pushd /tmp; pushd /usr; pushd +2; cp x hooks/pre-commit',
    'pushd /tmp; pushd .git; pushd; pushd; cp x hooks/pre-commit',
    'pushd .git; pushd /tmp; pushd /usr; popd +1; popd; cp x hooks/pre-commit',
    'pushd .claude; pushd /tmp; pushd; cp x settings.json',
    'pushd ~/.claude; pushd /tmp; pushd; cp x settings.json',
    'pushd .git; pushd -n /tmp; cp x hooks/pre-commit',
    'pushd .git; pushd $X; pushd; cp x hooks/pre-commit',
  ]);
  const ok = ['pushd .git; pushd /tmp; cp x y', 'pushd .git; pushd /tmp; pushd; pushd; cp x y', 'pushd /tmp; pushd .git; pushd; cp x hooks-notes.txt', 'pushd .git; pushd /tmp; popd; popd; cp x y'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

test('a cd behind builtin, command, a prefix assignment, a case arm, cmd /c cd /d or eval text is followed', () => {
  refused([
    'builtin cd .git; cp ../x hooks/pre-commit', 'command cd .git; cp ../x hooks/pre-commit', 'command -p cd .git; cp x hooks/pre-commit',
    'CDPATH=. cd .git; cp ../x hooks/pre-commit', 'CDPATH= cd .git && cp x hooks/pre-commit', 'case x in x) cd .git;; esac; cp ../x hooks/pre-commit',
    'case x in a) ls;; b) cd .git;; esac; cp x hooks/pre-commit', 'eval "cd .git"; cp ../x hooks/pre-commit', "eval 'cd .git' && cp x hooks/pre-commit",
    'builtin cd ~/.claude && cp x settings.json', 'command cd .claude; cp x settings.json', 'case x in x) cd .claude;; esac; cp x settings.json',
    'cmd /c "cd /d .git && copy ..' + BS + 'x hooks' + BS + 'pre-commit"', 'cmd /c "cd /d .claude && copy x settings.json"',
    'builtin pushd .git; cp x hooks/pre-commit',
  ]);
  const ok = ['builtin cd src; cp x y', 'command cd src && cp x y', 'CDPATH=. cd src; cp x y', 'case x in x) cd src;; esac; cp x y', 'eval "ls"; cp x y', 'builtin cd .git; cat HEAD > /tmp/head.txt'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

test('a > inside quotes after a cd is text, not a redirect', () => {
  const ok = [
    'cd x && node -e "a.some(x=>/' + BS + '.git' + BS + 'b/.test(x))"',
    "cd x && node -e 'a.some(x=>/" + BS + ".git" + BS + "b/.test(x))'",
    'cd .git && grep -c "=>" config', "cd x && echo 'a > b.git/config'", 'cd C:/w/x && node -e "console.log(a.map(x=>x.name))"',
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  refused(['cd .git && echo x > "hooks/pre-commit"', "cd .git && echo x > 'config'", 'cd .git && echo "a>b" > hooks/pre-commit']);
});

// PR 342 round three
test('a separator inside quotes does not make a > outside them: node -e "a;b(x=>/.git/)" after a cd is allowed', () => {
  const ok = [
    'cd x && node -e "a;b(x=>/' + BS + '.git/)"', 'cd x && node -e "a&&b(x=>/' + BS + '.git/)"', 'cd x && node -e "a|b(x=>/' + BS + '.git/)"',
    "cd x && node -e 'a;b(x=>/" + BS + ".git/)'", 'cd .git && grep -c "a;b=>c" config', "cd x && echo 'it is; done' && cp a b",
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  // an apostrophe that is only text does not hide the cd after it
  refused(["echo don't; cd .git; cp x hooks/pre-commit", 'echo "it' + "'" + 's"; cd .git; cp x hooks/pre-commit']);
  refused(['cd .git && echo "a;b" > hooks/pre-commit']);
});

test('pushd -n, a (pattern) case arm and an eval that holds a cd lose the folder, for every fence', () => {
  refused([
    'pushd -n .git >/dev/null; pushd >/dev/null; cp ../x hooks/pre-commit', 'pushd -n .git; pushd +1; cp ../x hooks/pre-commit', 'pushd /tmp; pushd -n .git; pushd +2; cp ../x hooks/pre-commit',
    'pushd -n .git; cp x hooks/pre-commit', 'pushd -n .git; popd; cp x hooks/pre-commit',
    'case x in (x) cd .git;; esac; cp ../x hooks/pre-commit', 'case x in (a) ls;; (b) cd .git;; esac; cp x hooks/pre-commit', 'case x in (x) cd .claude;; esac; cp x settings.json',
    'eval "cd .claude"; cp ../x settings.json', 'eval "cd ~/.claude"; cp ../x settings.json', 'eval "cd $HOME/.claude"; cp ../x settings.json', "eval 'cd .codex'; cp x hooks.json",
    'eval "cd .claude-board/guard"; cp x core.mjs', 'eval "cd .git"; cp ../x hooks/pre-commit',
  ]);
  const ok = ['eval "ls"; cp settings.json x', 'eval "cd src"; cp x y.txt', 'pushd -n src; cp x y.txt', 'eval "cd /tmp"; cp x y.txt'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

test('cd -- .git, pushd -- .git, builtin cd -- .git and command -- cd .git are a cd', () => {
  refused([
    'cd -- .git; cp ../x hooks/pre-commit', 'pushd -- .git; cp ../x hooks/pre-commit', 'builtin cd -- .git; cp ../x hooks/pre-commit', 'command -- cd .git; cp ../x hooks/pre-commit',
    'cd -- .claude && cp x settings.json', 'builtin cd -- ~/.claude && cp x settings.json',
  ]);
  const ok = ['cd -- src; cp x y', 'cd -- .git; cat HEAD > /tmp/head.txt'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

// PR 342 round four
test('an escaped apostrophe or quote outside quotes is no quote, and an inline script after a cd is not read as the walk', () => {
  refused([
    "echo \\'; cd .git; cp ../x hooks/pre-commit; echo \\'", 'echo \\"; cd .git; cp ../x hooks/pre-commit; echo \\"', "echo a\\'b; cd .git; cp x hooks/pre-commit; echo c\\'d",
    "echo \\'; cd .claude; cp x settings.json; echo \\'",
  ]);
  const ok = [
    "cd C:/w/x && node -e \"const s='see ~/.claude-board'; require('fs').writeFileSync('out.txt', s)\"",
    "cd x && node -e \"const s='see .git/hooks'; require('fs').writeFileSync('out.txt', s)\"",
    "cd x && python -c \"s='see .claude/settings.json'; open('out.txt','w').write(s)\"",
    "cd x && node -e 'console.log(1)' && cp a b", 'cd x && echo "a ~/.claude-board b" > notes.txt',
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
});

test('an entry that is not on the directory stack moves nothing', () => {
  const ok = ['cd /c/ProgramData; cd /tmp; popd +1; cp -r x .', 'pushd /tmp; popd +3; cp x y', 'cd .git; pushd +2; cat HEAD > /tmp/h.txt'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
  refused(['pushd .git; popd +5; cp x hooks/pre-commit']);
});

test('the tracker reads a long run of ) and of dots in linear time', () => {
  const t = (c: string) => { const t0 = Date.now(); run('builder', c); return Date.now() - t0; };
  const small = t('cd x; cp a ' + ')'.repeat(20000) + 'x') + t('cd x; cp a ' + '.'.repeat(20000) + 'x');
  const big = t('cd x; cp a ' + ')'.repeat(200000) + 'x') + t('cd x; cp a ' + '.'.repeat(200000) + 'x');
  assert.ok(big < 8000 && big < 40 * Math.max(small, 25), `${small} ms then ${big} ms`);
});

// PR 342 round five
test('an inline script run from a fenced folder is refused; from any other folder it is free', () => {
  refused([
    "cd .git && node -e \"require('fs').copyFileSync('a','hooks/pre-commit')\"", "cd .git && python3 -c \"open('hooks/pre-commit','w').write('x')\"", "cd .git/hooks && node -e \"require('fs').writeFileSync('pre-commit','x')\"",
    "cd .claude && node -e \"require('fs').writeFileSync('settings.json','x')\"", "cd .git; pwsh -c \"Set-Content hooks/pre-commit x\"", "cd .claude; ruby -e \"File.write('settings.json','x')\"",
    "eval \"cd .git\"; node -e \"require('fs').writeFileSync('hooks/pre-commit','x')\"", 'pushd .git; node -e "1"', 'cd .git && perl -e "1"',
    // the strict rule: any inline script, a string-built write included, is refused while the folder is fenced
    "cd .git && python3 -c \"import os; getattr(os,'unl'+'ink')('hooks/pre-commit')\"", "cd .claude && python3 -c \"exec(__import__('base64').b64decode('b3MucmVtb3ZlKCdzZXR0aW5ncy5qc29uJyk='))\"",
    "cd .git && python3 -c \"import pathlib; pathlib.Path('hooks/pre-commit').write_text('x')\"", "cd .claude && node -e \"require('child_process').execSync('rm settings.json')\"", "cd ~/.claude && python3 - <<'EOF'\nimport os\nos.remove('settings.json')\nEOF",
    // accepted cost: even a read from inside the folder refuses
    "cd ~/.claude && python3 -c \"import json; print(json.load(open('settings.json')))\"", "cd .git && node -e \"console.log(require('fs').readFileSync('config','utf8'))\"",
  ]);
  const ok = [
    "cd src && node -e \"require('fs').writeFileSync('out.txt','x')\"", "cd x && python -c \"print(1)\"", "cd C:/w/x && node -e \"const s='see ~/.claude-board'; require('fs').writeFileSync('out.txt', s)\"",
    "cd x && pwsh -c \"Get-ChildItem\"", "cd x && node -e \"console.log(process.argv[1])\" out.txt",
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
});

test('a trailing backslash does not hide the last segment from the tracker', () => {
  refused(['cd .git; cp x hooks/pre-commit' + BS, 'cd .git\ncp x hooks/pre-commit ' + BS, "echo a; cd .git; cp x hooks/pre-commit" + BS + BS + BS]);
});

test('a sentence quoted in a sed or other command is no write target after a cd', () => {
  const ok = [
    "cd sub && sed -e \"s#a#const f = join(p.root, 'opencode', 'opencode.json'); writeFileSync(f, x)#\" in.mjs > out.mjs",
    "cd sub && sed -e 's#a#writeFileSync(join(root, \".git\", \"hooks\", \"pre-commit\"), x)#' in.mjs > out.mjs",
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  refused(['cd .git && cp x "hooks/pre-commit"', "cd .git && cp x 'config'"]);
});

test('the same reads done the ordinary ways stay allowed (the accepted cost of the strict inline-script rule)', () => {
  const ok = ['cat ~/.claude/settings.json', 'jq . ~/.claude/settings.json', 'Get-Content ~/.claude/settings.json', 'cat .git/config', "python3 -c \"import json; print(json.load(open('/home/u/.claude/settings.json')))\"", "cd src && python3 -c \"print(1)\"",
    'cd ~/.claude && cat settings.json', 'cd ~/.claude && jq .hooks settings.json'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

// PR 342 round seven: the command word decides in a fenced folder; no string is left out there; an escaped quote is honored elsewhere
test('in a fenced folder a shell or an interpreter refuses unless it runs a named script file fed nothing', () => {
  refused([
    'cd .git && node --eval "1"', 'cd .git && node -p "1"', "cd .git && node - <<'EOF'\n1\nEOF", "cd .git && python3 - <<'EOF'\nprint(1)\nEOF", 'cd .git && pwsh -enc AAAA', 'cd .git && pwsh -NoProfile -Command "1"',
    "cd .git && awk 'BEGIN{print > \"hooks/pre-commit\"}'", 'cd .git && gawk "BEGIN{print 1}"', "cd .git && bash -c 'cp ../x hooks/pre-commit'", 'cd .git && sh -c "echo hi"', 'cd .claude && cmd /c "dir"', 'cd .git && ruby -e "1"',
    'cd .git && php -r "1"', 'cd .git && perl -E "say 1"', "cd .git && lua -e 'print(1)'", 'cd .git && Rscript -e "1"', "cd .git && osascript -e 'beep'", 'cd .git && env X=1 node -e "1"', 'cd .git && timeout 5 python3 -c "1"',
    'cd .git && echo x | node build.js', 'cd .git && node build.js <<< x', 'cd .git && python3 run.py <<EOF\nx\nEOF', 'cd .git && node', 'cd .git && python3', 'cd .git && bash', 'cd .claude && zsh -s',
    'cd .git && cp ../x "$(echo hooks/pre-commit)"', "cd .git && cp ../x hooks/pre-commit 'a b'", 'cd .git && awk "BEGIN{system(\"cp ../x hooks/pre-commit\")}"',
  ]);
  const ok = ['cd .git && node build.js', 'cd .claude && python3 tools/check.py arg', 'cd .git && bash scripts/run.sh', 'cd .git && awk -f prog.awk config', 'cd .git && env X=1 node build.js', 'cd .git && pwsh ./run.ps1',
    'cd src && node -e "1"', 'cd src && python3 - <<EOF\nprint(1)\nEOF', 'cd src && bash -c "ls"', 'cd src && awk "BEGIN{print 1}"'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

test('outside a fenced folder a quoted sentence with an escaped quote is no write target', () => {
  const ok = [
    "cd /tmp/x && node -e \"const a = \\\"['/etc/', 'opencode']\\\"; console.log(a)\"", "cd /tmp/x && echo \"say \\\"hooks/pre-commit\\\" to him\" > notes.txt", "cd /tmp/x && sed -e 's#a#hooks/pre-commit and config#' in.txt > out.txt",
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  refused(['cd .git && echo "a b" > hooks/pre-commit', 'cd /tmp/x && cp ../x "$(echo ../.git/hooks/pre-commit)"']);
});

// PR 342 round eight (on the shared command-word walker of PR 367): info flags, wrappers and keywords, unknown words before an interpreter
test('in a fenced folder an options-only run passes only with info flags', () => {
  const ok = ['cd .git && node -v', 'cd .git && node --version', 'cd .claude && python3 -V', 'cd .git && pwsh -v', 'cd .git && bash --version', 'cd .git && ruby --help', 'cd .git && perl -v', 'cd .git && node -h'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
  refused(['cd .git && node --eval="1"', 'cd .git && node --print="1"', 'cd .git && node -v -e "1"', 'cd .git && python3 -V -c "1"', 'cd .git && node --version build.js; node']);
});

test('the command word is read past wrappers with value options, keywords, a variable and an unknown wrapper', () => {
  refused([
    'cd .git && env -u HOME node -e "1"', 'cd .git && env -C . bash -c "1"', 'cd .git && timeout -s KILL 5 python3 -c "1"', 'cd .git && nice -n 5 node -e "1"', 'cd .git && exec -a x bash -c "1"',
    'cd .git; if true; then node -e "1"; fi', 'cd .git; for f in a; do node -e "1"; done', 'cd .git && ! node -e "1"', 'cd .git && $X -e "1"', 'cd .git && $(which node) -e "1"', `cd .git && ${'env '.repeat(41)}node -e "1"`,
    'cd .git && unshare -r bash -c "1"', 'cd .git && flock /tmp/l node -e "1"', 'cd .git && firejail python3 -c "1"', 'cd .git && taskset 1 node -e "1"', 'cd .git && sudo -u root -H bash -c "1"', 'cd .git && time node -e "1"',
    'cd .git && chroot / bash -c "1"',
  ]);
  const ok = ['cd .git && env -u HOME node build.js', 'cd .git && timeout -s KILL 5 python3 run.py', 'cd .git && nice -n 5 node build.js', 'cd .git; if true; then node build.js; fi', 'cd .git && cat config'];
  for (const c of ok) assert.equal(run('builder', c).allow, true, c);
});

test('only an unescaped substitution keeps a string; escaped dollars and backticks are text', () => {
  const ok = [
    "cd /tmp/x && node -e \"console.log(\\\`a\\\`, \\$\{x})\"", "cd /tmp/x && echo \"cost: \$(5) and \\\`tick\\\`\" > notes.txt", "cd /tmp/x && echo 'a $( b' > notes.txt",
  ];
  for (const role of ROLES) for (const c of ok) assert.equal(run(role, c).allow, true, `${role}: ${c}`);
  refused(['cd .git && cp ../x "$(echo hooks/pre-commit)"', 'cd .git && cp ../x "a \\$(echo hooks/pre-commit)"']);
});
