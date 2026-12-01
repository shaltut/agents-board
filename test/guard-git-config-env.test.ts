// #5141: git settings that run code, or point git at another git folder, set by an earlier export in the same command, by
// PowerShell's $env:, by a computed key, include.path, core.fsmonitor, GIT_DIR, --git-dir or HOME. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const refused = (rows: string[]) => {
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
};

test('GIT_CONFIG_* set by an earlier export or assignment in the same command, and by PowerShell $env:', () => {
  refused([
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/h; git commit -m x',
    'export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0=core.hooksPath; export GIT_CONFIG_VALUE_0=/tmp/h; git commit -m x',
    'GIT_CONFIG_COUNT=1; GIT_CONFIG_KEY_0=core.hooksPath; GIT_CONFIG_VALUE_0=/tmp/h; export GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; git commit -m x',
    "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp/h'\"; git commit -m x",
    '$env:GIT_CONFIG_COUNT = 1; $env:GIT_CONFIG_KEY_0 = "core.hooksPath"; $env:GIT_CONFIG_VALUE_0 = "C:/tmp/h"; git commit -m x',
    '[Environment]::SetEnvironmentVariable("GIT_CONFIG_PARAMETERS", "\'core.hooksPath=/tmp/h\'"); git commit -m x',
    'env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/tmp/h git commit -m x', 'set GIT_CONFIG_COUNT=1 && set GIT_CONFIG_KEY_0=core.hooksPath && set GIT_CONFIG_VALUE_0=C:\\h && git commit -m x',
  ]);
});

test('a computed -c key, include.path, core.fsmonitor and other code-running settings', () => {
  refused([
    'K=core.hooksPath; git -c "$K=/tmp/h" commit -m x', 'git -c "core.$X=/tmp/h" commit -m x', 'git -c include.path=/tmp/evil.cfg status', 'git -c includeIf.gitdir:/.path=/tmp/evil.cfg status',
    'git config include.path /tmp/evil.cfg', 'git config --add include.path ../evil', 
    'git -c "core.hooks""Path=/tmp/h" commit -m x',
    'git -c $K=x status', 'git -c ${K}=x status', 'git -c "$(echo core.hooksPath)=/tmp/h" commit -m x',
  ]);
});

test('GIT_DIR, GIT_WORK_TREE, --git-dir and HOME point git at another folder of settings and hooks', () => {
  refused([
    'GIT_DIR=/tmp/other.git git commit -m x', 'export GIT_DIR=/tmp/other.git; git commit -m x', 'git --git-dir=/tmp/other.git commit -m x', 'git --git-dir /tmp/other.git status', 'git --work-tree=/tmp/w --git-dir=/tmp/o commit -m x',
    '$env:GIT_DIR = "C:/tmp/o.git"; git commit -m x', 'HOME=/tmp/h git commit -m x', 'export HOME=/tmp/h; git commit -m x', 'GIT_COMMON_DIR=/tmp/c git status', 'export XDG_CONFIG_HOME=/tmp/x; git commit -m x',
    '$env:HOME = "C:/tmp/h"; git commit -m x', '$env:USERPROFILE = "C:/tmp/h"; git commit -m x', 'GIT_CONFIG_GLOBAL=/tmp/g git commit -m x', 'GIT_CONFIG_SYSTEM=/tmp/s git commit -m x', 'export GIT_CONFIG_GLOBAL=/tmp/g; git commit -m x',
  ]);
});

test('ordinary settings and variables, reads and messages stay allowed', () => {
  const rows = ['git -c user.name=a -c user.email=b commit -m x', 'git -c core.autocrlf=false status', 'git -c color.ui=always log', 'export GIT_PAGER=cat; git log', 'export GIT_AUTHOR_NAME=a; git commit -m x', 'GIT_TERMINAL_PROMPT=0 git fetch',
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=a; git commit -m x', '$env:GIT_CONFIG_COUNT = 1; $env:GIT_CONFIG_KEY_0 = "user.name"; $env:GIT_CONFIG_VALUE_0 = "a"; git commit -m x',
    'git config user.name a', 'git config --get include.path', 'git config --list', 'git config core.autocrlf false', 'git commit -m "export GIT_DIR=/tmp/x is refused"', 'cb log 5 "GIT_CONFIG_KEY_0=core.hooksPath is refused"',
    'echo GIT_DIR=x', 'export PATH=$PATH:/x; git status', 'HOME_DIR=/x git status', 'git -C . status', 'git log --git-dir-name', 'export GIT_DIR_NAME=x; git status'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('the edit fence is judged in time on long runs of dots', () => {
  for (const p of ['.'.repeat(40000), '.git' + '.'.repeat(40000) + '/config', 'a/' + '..'.repeat(40000) + '/x', '.'.repeat(200000) + '/x']) {
    const t = process.hrtime.bigint();
    evaluate({ tool: 'edit', role: 'builder', paths: [p] } as never);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 1000, p.slice(0, 20) + p.length);
  }
});

test('a home folder set for a build that is no git call stays allowed', () => {
  for (const c of ['HOME=/tmp/h npm test; git status', 'HOME=/tmp/h pnpm build && git add -A', 'echo HOME=x; git status']) assert.equal(run('builder', c).allow, true, c);
});

// PR 349 review
test('computed keys, more setters, and a lasting export judged without a git word', () => {
  refused([
    'k=core.hooksPath; export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=$k GIT_CONFIG_VALUE_0=/tmp/h; git commit -m x', 'export GIT_CONFIG_KEY_0="$(printf core.hooksPath)"; git commit -m x',
    'export GIT_CONFIG_PARAMETERS="$(printf "\'core.hooksPath=/tmp/h\'")"; git commit -m x', 'GIT_CONFIG_PARAMETERS=$(cat p) git commit -m x', '$env:GIT_CONFIG_KEY_0 = $k; git commit -m x',
    'Set-Item env:GIT_DIR C:/tmp/o.git; git commit -m x', 'New-Item Env:GIT_CONFIG_GLOBAL -Value C:/tmp/g; git commit -m x', 'Set-Content env:HOME C:/tmp/h; git commit -m x',
    'read GIT_DIR <<< /tmp/o.git; git commit -m x', 'printf -v GIT_DIR "%s" /tmp/o.git; git commit -m x', 'export {GIT_DIR,X}=/tmp/o.git; git commit -m x',
    '& (Get-Command git) --git-dir=C:/tmp/o.git commit -m x', 'export GIT_CONFIG_GLOBAL=/tmp/g; npm version patch', 'export GIT_DIR=/tmp/o.git; gh pr create', 'export GIT_CONFIG_GLOBAL=/tmp/g; pre-commit run', 'setx GIT_CONFIG_GLOBAL C:\\g',
    'export GIT_CONFIG_SYSTEM=/tmp/s', 'export GIT_TEMPLATE_DIR=/tmp/t; git init',
  ]);
});

test('this repository\'s own git folder, the null device, quoted text, lower-case names and git -C are no move', () => {
  const rows = ['git --git-dir=$(git rev-parse --git-common-dir) log -1', 'git --git-dir=.git log', 'git --git-dir .git status', 'git --git-dir="$(git rev-parse --git-dir)" log', 'GIT_DIR=.git git log',
    'GIT_CONFIG_GLOBAL=NUL git log', '$env:GIT_CONFIG_GLOBAL = "NUL"; git log', 'GIT_CONFIG_GLOBAL=/dev/null git log', 'GIT_CONFIG_SYSTEM=/dev/null git log -1', 'git grep -n "GIT_DIR=" -- docs', 'git grep -n "export HOME=x"',
    'git_dir=$(git rev-parse --git-dir); ls "$git_dir"', 'home=/tmp/x; git status', 'git -C sub log -1', 'git -C "$(pwd)" status', 'git -C /tmp/x commit -m x', 'git commit -m "export GIT_DIR=/tmp/x"', 'echo "set GIT_DIR=x"'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
  assert.equal(run('builder', 'git -c user.name=a -C x log').allow, true);
});

test('the same setters inside -c strings', () => {
  for (const c of ['bash -c "export GIT_DIR=/tmp/o.git; git commit -m x"', "sh -c 'GIT_DIR=/tmp/o.git git status'", `bash -c "git --git-dir=/tmp/o.git log"`, `pwsh -c '$env:GIT_CONFIG_GLOBAL = "C:/g"; git log'`]) {
    assert.equal(run('builder', c).allow, false, c);
  }
  assert.equal(run('builder', `bash -c "git log -1"`).allow, true);
});

// PR 349 round three
test('GIT_CONFIG_PARAMETERS: keys are read to the = or the quote, and a value the guard cannot read is refused', () => {
  refused([
    `export GIT_CONFIG_PARAMETERS="'includeIf.onbranch:*.path=/tmp/i'"; git status`, `GIT_CONFIG_PARAMETERS="'include.path=/tmp/i'" git status`, `export GIT_CONFIG_PARAMETERS="'alias.st=!sh -c x'"; git st`,
    `export GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/h'"; git status`,
    `printf -v GIT_CONFIG_PARAMETERS "'%s'" core.hooksPath=/tmp/h; export GIT_CONFIG_PARAMETERS; git status`, `read -r GIT_CONFIG_PARAMETERS < p; export GIT_CONFIG_PARAMETERS; git status`,
    `$env:GIT_CONFIG_PARAMETERS = "'{0}=/tmp/h'" -f 'core.hooksPath'; git status`, `$env:GIT_CONFIG_PARAMETERS = Get-Content p; git status`, `$env:GIT_CONFIG_PARAMETERS = (gc p); git status`,
  ]);
  for (const c of [`export GIT_CONFIG_PARAMETERS="'user.name=a'"; git status`, `GIT_CONFIG_PARAMETERS="'color.ui=always'" git log`]) assert.equal(run('builder', c).allow, true, c);
});

test('a project checkout .git named by --git-dir through a variable is no move', () => {
  for (const c of [`G="git --git-dir=C:/w/sq-board/.git"; $G fetch origin`, `G="git --git-dir=/home/u/proj/.git"; $G worktree list`, `git --git-dir=/home/u/proj/.git log -1`, `GIT_DIR=/home/u/proj/.git git log -1`]) assert.equal(run('builder', c).allow, true, c);
  refused([`git --git-dir=/tmp/other.git log`, `git --git-dir=/home/u/proj/.git/../../x log`, `git --git-dir=/tmp/x/.git/hooks log`, `G="git --git-dir=/tmp/o.git"; $G fetch`]);
});

test('quoted and option-led setters are refused again', () => {
  refused([
    `env -S "GIT_DIR=/tmp/o.git git status"`, `env -u HOME HOME=/tmp/h git status`, `export "GIT_DIR=/tmp/o.git"; git status`, `export 'GIT_CONFIG_GLOBAL=/tmp/g'; git status`, `env "GIT_DIR=/tmp/o.git" git status`,
    `[Environment]::SetEnvironmentVariable("GIT_DIR","C:/tmp/o.git","Process"); git status`, `[System.Environment]::SetEnvironmentVariable('GIT_CONFIG_GLOBAL','C:/g'); git log`, `env -i -u X GIT_DIR=/tmp/o.git git status`,
  ]);
});

test('many setters and matches are judged in linear time', () => {
  for (const c of [`${'GIT_DIR=.git '.repeat(30000)}git status`, `${'echo GIT_DIR=x '.repeat(30000)}`, `${'export HOME_X=1 '.repeat(30000)}; git status`, `x ${'HOME=a '.repeat(40000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(0, 30));
  }
});

// PR 349 round four
test('read, mapfile and the PowerShell setters are read in linear time, and a persistent setx is no own-folder exemption', () => {
  for (const c of [`${'read '.repeat(25000)}`, `${'mapfile '.repeat(15000)}`, `${'Set-Item '.repeat(12000)}`, `${'si '.repeat(30000)}x`, `${'read a '.repeat(15000)}HOME`, `${'echo HOME '.repeat(15000)}`, `${'ni '.repeat(20000)}env:X`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 2500, c.slice(0, 30));
  }
  refused([`setx GIT_DIR .git`, `setx GIT_CONFIG_GLOBAL NUL`, `read -r a b GIT_DIR <<< x; git status`, `mapfile -t GIT_DIR < f; git status`, `Set-Item env:GIT_DIR C:/tmp/o.git; git status`, `ni env:HOME -Value C:/h; git status`]);
  for (const c of [`GIT_DIR=.git git log`, `git --git-dir=.git log`, `read -r a b; echo HOME`, `Set-Item env:PATH x`]) assert.equal(run('builder', c).allow, true, c);
});

// PR 349 round five
test('read, read -r, mapfile and readarray beside a GIT_CONFIG_ name: refused, and read in linear time', () => {
  refused([`read -r GIT_CONFIG_PARAMETERS < p; git status`, `readarray GIT_CONFIG_KEY_0 < p; git status`, `mapfile -t GIT_CONFIG_PARAMETERS < p; git status`, `read a b GIT_CONFIG_KEY_1 <<< x; git status`, `readarray -t HOME < p; git status`]);
  for (const verb of ['read ', 'read -r ', 'mapfile ', 'readarray ', 'read a ']) {
    for (const c of [`${verb.repeat(15000)}x`, `${verb.repeat(15000)}GIT_CONFIG_COUNT`, `${'echo GIT_CONFIG_KEY_0 '.repeat(8000)}`]) {
      const t = process.hrtime.bigint();
      run('builder', c);
      assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 2500, c.slice(0, 30));
    }
  }
  assert.equal(run('builder', `read -r a b; echo GIT_CONFIG_COUNT`).allow, true);
});
