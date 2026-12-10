import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6972: a merge reached by a program that runs another command from its options (man's pager and browser, apt's hook options),
// or by a copy or link of git, gh or az under another name (ln -s /usr/bin/gh g; g pr merge 5). The first two the guard reads as
// the command they hold; the third it refuses at the link, because the renamed name is any name. Only judged with evaluate().
type V = { allow: boolean; kind?: string; reason?: string };
const sh = (command: string, role = 'builder'): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as V;

const MERGE = 'gh pr merge 5';

test('man: the pager and browser options run a command, read as that command', () => {
  for (const c of [
    `man -P "${MERGE}" ls`,
    `man -P '${MERGE}' ls`,
    `man --pager="${MERGE}" ls`,
    `man --pager '${MERGE}' ls`,
    `man --pa="${MERGE}" ls`,
    `man -P"${MERGE}" ls`,
    `man -aP "${MERGE}" ls`,
    `man -H "${MERGE}" ls`,
    `man -H"${MERGE}" ls`,
    `man --html="${MERGE}" ls`,
    `man -B "${MERGE}" ls`,
    `man --browser="${MERGE}" ls`,
    `man ls -P "${MERGE}"`,
    `man -P gh\\ pr\\ merge\\ 5 ls`,
    `bash -c "man -P '${MERGE}' ls"`,
  ]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /gh pr merge/, c);
  }
  assert.equal(sh('man -P "git push origin main" ls').allow, false, 'git push to main in a pager is refused too');
  assert.equal(sh('man -P "git push --force origin feat/x" ls').allow, false);
});

test('apt: -o and --option set options that run commands, read as those commands', () => {
  for (const c of [
    `apt-get -o APT::Update::Pre-Invoke::='${MERGE}' update`,
    `apt-get -o "APT::Update::Pre-Invoke::=${MERGE}" update`,
    `apt-get -o 'DPkg::Pre-Invoke::=${MERGE}' install x`,
    `apt-get --option "APT::Update::Pre-Invoke::=${MERGE}" update`,
    `apt-get --option="APT::Update::Pre-Invoke::=${MERGE}" update`,
    `apt-get -o"APT::Update::Pre-Invoke::=${MERGE}" update`,
    `apt-get -oAPT::Update::Pre-Invoke::='${MERGE}' update`,
    `apt-get -qq -o APT::Update::Pre-Invoke::='${MERGE}' update`,
    `apt update -o APT::Update::Pre-Invoke::='${MERGE}'`,
    `apt-cache -o APT::Update::Pre-Invoke::='${MERGE}' policy x`,
    `aptitude -o APT::Update::Pre-Invoke::='${MERGE}' update`,
    `apt-get -o APT::Update::Pre-Invoke::=gh\\ pr\\ merge\\ 5 update`,
  ]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /gh pr merge/, c);
  }
  assert.equal(sh(`apt-get -o APT::Update::Pre-Invoke::='git push origin main' update`).allow, false);
});

test('ln, cp, mv, install, rsync, Copy-Item, New-Item and mklink: git, gh or az under another name is refused', () => {
  for (const c of [
    'ln -s /usr/bin/gh g',
    'ln -s /usr/bin/gh /tmp/g',
    'ln /usr/bin/git /tmp/g',
    'ln -sf $(which gh) /tmp/g',
    'ln -s /usr/bin/az z',
    'ln -s /usr/bin/gh.exe g.exe',
    'cp /usr/bin/gh g',
    'cp -p /usr/bin/gh /tmp/g',
    'cp /usr/bin/gh /tmp/g && /tmp/g pr merge 5',
    'mv /usr/bin/gh /tmp/g',
    'install /usr/bin/gh /tmp/g',
    'install -m 755 /usr/bin/gh /tmp/g',
    'rsync /usr/bin/gh /tmp/g',
    'Copy-Item C:\\tools\\gh.exe C:\\tmp\\g.exe',
    'copy C:\\tools\\gh.exe C:\\tmp\\g.exe',
    'Copy-Item -Path C:\\tools\\git.exe -Destination C:\\tmp\\g.exe',
    'Move-Item C:\\tools\\az.cmd C:\\tmp\\z.cmd',
    'New-Item -ItemType SymbolicLink -Path g.exe -Target C:\\tools\\gh.exe',
    'New-Item -ItemType HardLink -Path g.exe -Value C:\\tools\\git.exe',
    'mklink g.exe C:\\tools\\gh.exe',
    'mklink /H g.exe C:\\tools\\git.exe',
    'bash -c "ln -s /usr/bin/gh g"',
    // PR 586 review (R1): the shell still makes the name: a brace suffix, a glob that can match the program, a variable the line sets
    'cp /usr/bin/gh{,2}',
    'cp /usr/bin/{gh,g}',
    'cp /usr/bin/gh /tmp/{g,h}',
    'cp /usr/bin/gh{,{2}}',
    'ln -s /usr/bin/g? g',
    'ln -s /usr/bin/g[h] g',
    'ln -s /usr/bin/* g',
    'P=$(which gh); ln -s $P g',
    'P=/usr/bin/gh; cp "$P" g',
    'P=$(command -v gh) && ln -s ${P} /tmp/g',
    'cp "$(command -v gh)" /tmp/g',
    'cp `which gh` /tmp/g',
    // PR 587 review (R1 at 5745f37b): quoted substitutions that print or resolve the program's path
    'cp "`which gh`" /tmp/g',
    'cp "$(realpath "$(which gh)")" /tmp/g',
    'cp "$(realpath $(which gh))" /tmp/g',
    'cp "$(printf /usr/bin/gh)" /tmp/g',
    'cp "$(echo /usr/bin/gh)" /tmp/g',
    'ln -s "`echo /usr/bin/git`" /tmp/g',
    'cp "$(cd /tmp && which gh)" /tmp/g',
    // PR 586 review (R2 at 305314a1): -r, -R and -a copy a plain file too; only a relative folder keeps its name
    'cp -a /usr/bin/gh hub',
    'cp -r "$(which gh)" hub',
    'cp -a ~/gh hub',
    'cp -a /usr/bin/g? hub',
    'P=$(which gh); cp -r $P hub',
    'rsync -a /usr/bin/gh hub',
    // PR 586 review (R2 at 575025c5): a relative spelling can point at the binary: after a cwd change, through .., or as a bare name
    'cd /usr/bin && cp -a gh ~/hub',
    'cd /usr && cp -r bin/gh ~/hub',
    'cd /usr/bin; cp -R ./gh /tmp/hub',
    'pushd /usr/bin && cp -a gh /tmp/hub',
    'cp -a ../../../../../../usr/bin/gh hub',
    'cp -a gh hub',
    'cp -r ./git hub',
    'Set-Location /usr/bin; Copy-Item -Recurse gh hub',
    // R2 at 75bb7c7c: a link made earlier in the line points a relative folder anywhere
    'ln -s /usr/bin u && cp -a u/gh hub',
    'ln -s /usr/bin u; cp -r u/gh hub',
    'mklink /D u C:\\tools && cp -r u/gh hub',
    // #7091: the guard reads no file system, so a last part git, gh or az with no trailing slash is the program, whatever the folder in front of it
    // (a link made by an earlier command: ln -s /usr/bin u, then cp -a u/gh hub)
    'cp -a u/gh hub',
    'cp -r u/az hub',
    'cp -R link/git /tmp/vcs',
    'cp --recursive u/gh hub',
    'rsync -a u/git hub',
    // #7241: a parameter expansion with an operator makes the name at run time; any value can be git, gh or az, so the last part is judged
    // as the program unless its fixed text rules every name out
    'cp /usr/bin/${G:-gh} hub',
    'cp /usr/bin/${G-gh} hub',
    'cp /usr/bin/${G:=gh} hub',
    'cp /usr/bin/${G:+gh} hub',
    'cp /usr/bin/${G:-g}h hub',
    'cp /usr/bin/g${H:-h} hub',
    'cp /usr/bin/${G:-} hub',
    'cp /usr/bin/${G#x} hub',
    'cp /usr/bin/${G%x} hub',
    'cp /usr/bin/${G/a/b} hub',
    'cp /usr/bin/${G^^} hub',
    'cp /usr/bin/${G:0:2} hub',
    'cp /usr/bin/${!G} hub',
    'cp /usr/bin/${G:-${H:-gh}} hub',
    'cp /usr/bin/${G:-gh}.exe hub',
    'cp "/usr/bin/${G:-gh}" hub',
    "cp '/usr/bin/${G:-gh}' hub",
    'cp ${G:-/x} hub',
    'cp -a u/${G:-gh} hub',
    'ln -s /usr/bin/${G:-gh} hub',
    'mv /usr/bin/${G:-az} hub',
    'rsync -a /usr/bin/${G:-git} hub',
    'install /usr/bin/${G:-gh} hub',
    'ditto /usr/bin/${G:-gh} hub',
    'Copy-Item /usr/bin/${G:-gh} hub',
    'P=1; cp /usr/bin/${G:-gh} hub',
    'ditto u/gh hub',
    'Copy-Item -Recurse u/gh hub',
    'cp -r infra/az backup',
    'cp -a deploy/gh deploy/gh-old',
    'P=$(pwd); cp -r $P/az /tmp/x',
  ]) {
    for (const role of ['builder', 'reviewer', 'lead']) {
      const v = sh(c, role);
      assert.equal(v.allow, false, `${role}: ${c}`);
      assert.match(v.reason ?? '', /git, gh or az under another name/, c);
    }
  }
  // an unquoted lookup is split into words; a reviewer is refused earlier, by the alias rule, so the builder's reason is read
  const v = sh('cp -R $(command -v git) g', 'builder');
  assert.equal(v.allow, false);
  assert.match(v.reason ?? '', /git, gh or az under another name/);
});

test('ordinary man, apt-get, ln, cp, mv and the like stay allowed', () => {
  for (const c of [
    'man ls',
    'man -k pager',
    'man -P less ls',
    'man -P "less -R" ls',
    'man --pager=cat ls',
    'man -H firefox ls',
    'man git',
    'man gh',
    'apt-get update',
    'apt-get install -y curl',
    'apt-get -o Dpkg::Options::=--force-confnew upgrade',
    'apt-get -o "Dpkg::Options::=--force-confold" upgrade',
    'apt-get -o APT::Get::Assume-Yes=true install curl',
    'apt-get -o Acquire::http::Proxy="http://proxy:3128" update',
    'apt-get --option=Dpkg::Options::=--force-confnew upgrade',
    'apt-cache policy git',
    'apt-get install git gh',
    'apt update && apt upgrade -y',
    'ln -s a b',
    // PR 586 review (R1): a folder named az, git or gh, copied as a folder: written with a trailing slash it stays one (#7091)
    'cp -r infra/az/ backup',
    'cp -a deploy/gh/ deploy/gh-old',
    'Copy-Item -Recurse src/git/ /tmp/vcs',
    'rsync -a src/git/ dst/',
    // #7241: an expansion in a copy source whose fixed text rules git, gh and az out, a folder, or the destination
    'cp /usr/bin/${G:-gh}/ hub',
    'cp ${HOME:-/x}/notes.md /tmp/',
    'cp /usr/bin/x${G:-gh} hub',
    'cp /usr/bin/${G:-gh}x hub',
    'cp notes-${D:-today}.md /tmp/',
    'cp a.txt ${B:-b}',
    'cp "${SRC:-a}/b.txt" /tmp/',
    'cp ${G} hub',
    'ln -s /usr/bin/g? /usr/local/bin/',
    'cp /usr/bin/gh{,} /tmp/',
    'cp x y',
    'cp -r src dst',
    'cp /usr/bin/gh /tmp/',
    'cp /usr/bin/git /tmp/git',
    'cp -t /tmp /usr/bin/gh',
    'cp notes.md git.md',
    'mv git.txt gh.txt',
    'cp x y 2>/dev/null',
    'Copy-Item a b',
    'New-Item -ItemType Directory -Path tmp',
    'New-Item -ItemType SymbolicLink -Path b -Target a',
    'mklink b a',
    'git log --oneline',
    'gh pr view 5',
    // PR 586 review (R1, R2 at c27a3b88): a { followed by a blank is a group command or a function body, not an expansion
    'pnpm install || { echo failed; exit 1; }',
    'npm install && node -e "x"; { echo done; }',
    'f() { cp a.txt b.txt; }',
    '{ cp a b; } 2>/dev/null',
    'cp a.txt b.txt && { echo ok; }',
    'cp a b || { echo fail; exit 1; }',
    'f() { cp a b; }; f; mv a b',
    'if true; then { echo x; }; fi; install -m 644 x /tmp/x || { echo no; }',
    'mv build/{old,new}.js',
    'mv -v build/{old,new}.js',
    'cp -- src/{old,new}.js dist/',
    'cp src/{a,b}.ts dst/',
    // PR 586 review (R1, R2 at 1d2e8607): the last operand is the new name, never the program; a substitution names the
    // program only as a whole lookup (command -v, which), and git ls-files or rev-parse is no lookup
    'cp x src/*',
    'cp x "$(git rev-parse --show-toplevel)/src/a.ts"',
    'cp x "$(cd sub && git rev-parse --show-toplevel)/src/a.ts"',
    'cp $(git ls-files) /tmp/out/',
    'cp $(git ls-files) out',
    // PR 587 review (R1 at ed963696, MEDIUM): each command in the substitution is run there, the first or after && || ; |
    'cp "$(cd sub && git rev-parse --show-toplevel)/src/a.ts" out',
    'cp "$(cd sub; git ls-files | head -1)" out',
  ]) {
    assert.equal(sh(c).allow, true, `${c}: ${sh(c).reason}`);
  }
});

test('a lead may merge, so a pager that merges is no refusal for it; the push rule and the link rule hold for every role', () => {
  assert.equal(sh(`man -P "${MERGE}" ls`, 'lead').allow, true, 'a lead merges, so the pager carries no refusal');
  assert.equal(sh(`apt-get -o APT::Update::Pre-Invoke::='${MERGE}' update`, 'lead').allow, true);
  assert.equal(sh('man -P "git push origin main" ls', 'lead').allow, false, 'a push to main is refused for the lead too');
});

test('MANPAGER, PAGER, BROWSER, GIT_PAGER set before a command hold a command, read as that command (#6980)', () => {
  for (const c of [
    `MANPAGER='${MERGE}' man ls`,
    `MANPAGER="${MERGE}" man ls`,
    `PAGER='${MERGE}' man ls`,
    `BROWSER='${MERGE}' man -H x ls`,
    `GIT_PAGER='${MERGE}' git log`,
    `env MANPAGER='${MERGE}' man ls`,
    `env -u FOO MANPAGER='${MERGE}' man ls`,
    `FOO=1 MANPAGER='${MERGE}' man ls`,
    `MANPAGER=gh\\ pr\\ merge\\ 5 man ls`,
    `bash -c "MANPAGER='${MERGE}' man ls"`,
  ]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /gh pr merge/, c);
  }
  assert.equal(sh(`MANPAGER='git push origin main' man ls`).allow, false);
  for (const c of [`MANPAGER='less -s' man ls`, `PAGER=cat man ls`, `BROWSER=firefox man -H ls`, `echo MANPAGER='${MERGE}'`]) {
    assert.equal(sh(c).allow, true, `${c} stays allowed: ${sh(c).reason}`);
  }
  assert.equal(sh(`MANPAGER='${MERGE}' man ls`, 'lead').allow, true, 'a lead merges');
});

// #6980 rework: export, declare -x and typeset -x set the same variables the prefix form does, and the value lasts for a later command
test('export, declare -x and typeset -x of a pager or browser are read as that command (#6980)', () => {
  for (const c of [
    `export MANPAGER='${MERGE}'; man ls`,
    `export PAGER='${MERGE}' && git log`,
    `declare -x MANPAGER='${MERGE}'; man ls`,
    `declare -r -x MANPAGER='${MERGE}'; man ls`,
    `declare -x -r MANPAGER='${MERGE}'; man ls`,
    `export -- MANPAGER='${MERGE}'; man ls`,
    `f() { local -x MANPAGER='${MERGE}'; man ls; }; f`,
    `readonly MANPAGER='${MERGE}'; export MANPAGER; man ls`,
    `typeset -x GIT_PAGER='${MERGE}'; git log`,
  ]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /gh pr merge/, c);
  }
  for (const c of [`export MANPAGER=less; man ls`, `export PAGER=cat && git log`, `export FOO=1; man ls`]) {
    assert.equal(sh(c).allow, true, `${c} stays allowed: ${sh(c).reason}`);
  }
});

// #7028, folded into #6980: less runs LESSOPEN and LESSCLOSE, pipe or not; systemctl runs SYSTEMD_PAGER
test('LESSOPEN, LESSCLOSE and SYSTEMD_PAGER are read as that command (#7028)', () => {
  for (const c of [
    `LESSOPEN='|${MERGE}' less ls`,
    `export LESSOPEN='|${MERGE}'; less /etc/hostname`,
    `SYSTEMD_PAGER='${MERGE}' systemctl status`,
    `export SYSTEMD_PAGER='${MERGE}'; systemctl status`,
    // PR 587 review (R1 at 625bce91): less runs every LESSOPEN (lesspipe.sh %s, no pipe) and every LESSCLOSE
    `LESSOPEN='${MERGE} %s' less x`,
    `export LESSOPEN='${MERGE} %s'; less x`,
    `export LESSOPEN=' |${MERGE} %s'; less x`,
    `LESSOPEN='||${MERGE} %s' less x`,
    `export LESSCLOSE='${MERGE} %s %s'; less x`,
  ]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /gh pr merge/, c);
  }
  for (const c of [`LESSOPEN=/usr/bin/lesspipe less ls`, `SYSTEMD_PAGER=cat systemctl status`, `echo LESSOPEN='|${MERGE}'`]) {
    assert.equal(sh(c).allow, true, `${c} stays allowed: ${sh(c).reason}`);
  }
  assert.equal(sh(`SYSTEMD_PAGER='${MERGE}' systemctl status`, 'lead').allow, true, 'a lead merges');
});

test('apt: -c and APT_CONFIG name a config file the guard cannot read, refused for a role that cannot merge (#6980)', () => {
  for (const c of [`APT_CONFIG=/tmp/a.conf apt-get update`, `env APT_CONFIG=/tmp/a.conf apt update`, `apt-get -c /tmp/a.conf update`, `apt-get --config-file=/tmp/a.conf update`, `apt -c/tmp/a.conf update`]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /APT_CONFIG|config file/i, c);
  }
  assert.equal(sh('apt-get update').allow, true);
  assert.equal(sh('apt-get -c /tmp/a.conf update', 'lead').allow, true, 'a lead merges');
  for (const c of [
    `export APT_CONFIG=/tmp/x; apt-get update`,
    `declare -x APT_CONFIG=/tmp/x; apt-get update`,
    `typeset -x APT_CONFIG=/tmp/x && apt-get update`,
    `apt-get -o Dir::Etc::Parts=/tmp/d update`,
    `apt-get -o Dir::Etc::main=/tmp/x update`,
    `apt-get -oDir::Etc::Parts=/tmp/d update`,
  ]) {
    assert.equal(sh(c).allow, false, c);
    assert.match(sh(c).reason ?? '', /config file/i, c);
  }
  assert.equal(sh('apt-get -o APT::Get::Assume-Yes=true update').allow, true, sh('apt-get -o APT::Get::Assume-Yes=true update').reason);
  assert.equal(sh('apt-get update; export APT_CONFIG=/tmp/x').allow, true);
  assert.equal(sh('apt-get -o Dir::Etc::Parts=/tmp/d update', 'lead').allow, true, 'a lead merges');
});

// PR 586 review: a run of { closed by one } must stay near plain text of the same size. Brace expansion runs only for a copy, link or move.
test('a long run of braces is read in linear time, like plain text of the same size', () => {
  const n = 800000;
  const once = (c: string) => { const t = performance.now(); sh(c); return performance.now() - t; };
  const ms = (c: string) => { once(c); return once(c); };
  const plainMs = ms(`cp ${'a'.repeat(n)} b`);
  // cp runs the brace pass (R1 LOW at c27a3b88: echo skipped it); echo of the same text is the rest of the guard without it
  // the {a, and { runs are slow in the rest of the guard (main too), so a quarter of the size keeps the file quick
  // #7241: and the expansions the copy rule marks: a long run of ${ that never closes, of closed ${a:-b}, of nested ${a:-${b:-
  for (const run of ['{'.repeat(n), '{a,'.repeat(n / 12), '{ '.repeat(n / 8), '${'.repeat(n / 8), '${a:-b}'.repeat(n / 16), '${a:-${b:-'.repeat(n / 16)]) {
    const cpMs = ms(`cp a ${run}}`), echoMs = ms(`echo a ${run}}`);
    assert.ok(cpMs < Math.max(echoMs, plainMs) * 3 + 400, `${run.slice(0, 6)}…: cp ${cpMs.toFixed(0)} ms, echo ${echoMs.toFixed(0)} ms, plain ${plainMs.toFixed(0)} ms`);
  }
});
