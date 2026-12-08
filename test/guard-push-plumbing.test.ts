import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, READ_ONLY_ROLES, evaluate } from '../kit/guard/core.mjs';

// #5251: git remote helpers and push-side plumbing push past the role rules. A remote helper (git remote-https and the other
// remote-* ones, by git, by its git-remote-* name or by path) takes the push on its stdin; http-push, send-pack and receive-pack
// write refs without git push's branch rules; daemon with receive-pack enabled serves pushes; svn dcommit pushes to a server.
// All are refused for every role, in any case (an external program runs by any case on a case-insensitive file system). lfs push
// uploads objects and moves no ref: allowed for the roles that may push, refused for the read-only ones. Fetch, clone, ls-remote,
// upload-pack and the reading forms stay allowed. Only judged with evaluate(), never run.
const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const eachRole = (check: (role: string) => string[]) => {
  for (const role of ROLES) assert.deepEqual(check(role), [], role);
};

test('#5251: remote helpers and push-side plumbing are refused for every role', () => {
  const refused = [
    "printf 'push origin main\\n' | git remote-https origin https://x/y.git", "printf 'push refs/heads/feat/x:refs/heads/feat/x\\n' | git remote-https origin https://x/y.git",
    'git remote-https origin https://x/y.git', 'git remote-http origin http://x/y.git', 'git remote-ftp origin ftp://x/y.git', 'git remote-ftps origin ftps://x/y.git', "git remote-ext origin 'ext::x'",
    'git REMOTE-HTTPS origin https://x/y.git', 'git -C x remote-https origin https://x/y.git', 'git remote-fd origin x', 'git-remote-https origin https://x/y.git', 'git-remote-http.exe origin http://x/y.git',
    '/usr/lib/git-core/git-remote-https origin https://x/y.git', '"C:/Program Files/Git/mingw64/libexec/git-core/git-remote-https.exe" origin https://x/y.git',
    'git-http-push origin feat/x', '/mingw64/libexec/git-core/git-http-push.exe https://x/y.git feat/x', 'git-http-push.exe --all https://x/y.git', 'GIT-HTTP-PUSH origin x',
    'git-send-pack origin feat/x', '/usr/lib/git-core/git-send-pack origin x', 'git receive-pack .', 'git-receive-pack .', 'git receive-pack ./x.git', 'git RECEIVE-PACK .', '/usr/lib/git-core/git-receive-pack .',
    // round two (lead): git daemon in every form (no seat needs a git server; the config routes are moot)
    'git daemon --export-all', 'git daemon --base-path=. --export-all --reuseaddr', 'git daemon', 'git -c daemon.receivepack=true daemon --export-all', 'git-daemon --export-all', 'git DAEMON --export-all',
    'git daemon --enable=receive-pack', 'git daemon --base-path=. --enable=receive-pack --export-all', 'git daemon --export-all --enable=receive-pack --reuseaddr', 'git-daemon --enable=receive-pack', 'git DAEMON --enable=receive-pack',
    // the svn siblings that write to the server
    'git svn commit-diff a b url', 'git svn set-tree abc', 'git svn branch feat', 'git svn tag v1', 'git-svn commit-diff a b', 'git SVN set-tree abc',
    // a program reached through git's exec path: a call operator, a substitution at a command start, a variable, a cd then a relative name
    '& (Join-Path (git --exec-path) git-remote-https) origin u', '& ((git --exec-path) + "/git-remote-https") origin u', '$p = Join-Path (git --exec-path) git-remote-https; & $p origin u',
    'Set-Location (git --exec-path); .\\git-receive-pack.exe .', 'cd "$(git --exec-path)" && ./git-receive-pack .', '$(git --exec-path)/git-remote-https origin u', "printf 'push x\\n' | $(git --exec-path)/git-remote-https origin u",
    'p=$(git --exec-path)/git-http-push; $p origin x', '`git --exec-path`/git-send-pack origin x', '"$(git --exec-path)/git-daemon" --enable=receive-pack', '& ((git --exec-path) + "/git-remote-" + "https") origin u',
    // round three (lead): the program path is built from git's exec path and the name is not read in full: a listing, a glob, a join, a variable
    "'capabilities`n`n' | & (Get-ChildItem (git --exec-path) -Filter '*te-https.exe').FullName origin u", "& ((git --exec-path) + '/git-rem' + 'ote-https') origin u",
    'p=$(git --exec-path); printf "capabilities\\n\\n" | "$p"/git-r*te-ht*s.exe origin u', 'p=$(git --exec-path); "$p"/git-rec*-pack .', 'p=$(git --exec-path); "$p"/git-r?ceive-pack .',
    'p=$(git --exec-path); n=receive; "$p/git-$n-pack" .', 'PATH=$(git --exec-path):$PATH git-r*te-https origin u', 'cd "$(git --exec-path)" && ./git-r*ive-pack .', '$q = git --exec-path; & "$q\\git-http-pu*.exe" origin x',
    // round four (lead): the exec path asked in another spelling, every command start, a glob on the fixed path
    '$p = GIT --exec-path; "capabilities`n`n" | & ($p + \'/git-rem\' + \'ote-https\') origin u', 'q=$(git -c x=y --exec-path); printf x | "$q"/git-r*te-ht*s.exe origin u', 'q=$(git -C . --exec-path); "$q"/git-r*ive-pack .', 'q=$(Git.exe --exec-path); "$q"/git-r*ive-pack .',
    'p=$(git --exec-path); for f in "$p"/git-r*te-ht*s.exe; do "$f" origin u; done', 'p=$(git --exec-path); out=$("$p"/git-r*te-ht*s.exe origin u <<< x)', 'p=$(git --exec-path); if true; then "$p"/git-r*ive-pack .; fi',
    'p=$(git --exec-path); while true; do "$p"/git-r*ive-pack .; done', 'p=$(git --exec-path); { "$p"/git-r*ive-pack .; }', 'p=$(git --exec-path); ! "$p"/git-r*ive-pack .', 'p=$(git --exec-path); x=`"$p"/git-r*ive-pack .`',
    '$p = git --exec-path; . ((git --exec-path) + \'/git-rem\' + \'ote-https\') origin u', '$p = git --exec-path; & ($p + \'/git-receive-pack\') .',
    'printf x | /mingw64/libexec/git-core/git-r*te-ht*s.exe origin u', '& "$env:ProgramFiles\\Git\\mingw64\\libexec\\git-core\\git-r*te-ht*s.exe" origin u', '/usr/lib/git-core/git-rec*-pack .', '/usr/lib/git-core/* .', 'git-r*te-https origin u',
    'git svn dcommit', 'git svn dcommit --dry-run', 'git -C x svn dcommit', 'git-svn dcommit', 'git SVN dcommit',
    // round six (lead): a word anywhere that starts with --exec (any case), read without quotes, backslashes, expansions, backticks and
    // braces, refuses the command unless it is the plain print; and any git-core or libexec/git word refuses, assignment values included
    'git --exec-pathx', 'git --exec-path-x', 'git --exec-path_ x', 'git --exec-{path,}', 'e=pat; git --exec-pa${e}th', 'git --exec-pat`echo h`', "git --exec-pa$('th')", 'git --exec-path=/tmp', 'GIT --EXEC-PATH x', 'x git --exec-path y',
    'p=$(git --exec-pa"th"); "$p"/git-x', 'git --exec-path; ls', 'git --exec-path && echo hi', 'git -c a=b --exec-path x', 'git grep -n -- --exec-path', 'cb x; git --exec-pa\\th',
    'p=/mingw64/libexec/git-core; h=git-rem"ote-https"; "$p/$h" origin u', 'p=/usr/lib/git-core', 'x="C:/Program Files/Git/mingw64/libexec/git-core"', 'ls /usr/lib/git-core', 'ls /usr/lib/git-core/', 'cat /usr/lib/git-core/git-remote-https',
    'ls /usr/lib/GIT-CORE', 'ls C:\\Git\\mingw64\\libexec\\git', 'cd /usr/lib/git-core', 'echo "see libexec/git/"',
    // round five (lead ruling): git --exec-path in any spelling refuses the whole command unless it is the plain print; a word naming a
    // git-core or libexec/git folder whose last part holds a variable, a glob, a join or a plumbing name refuses the command; the accepted cost
    'echo "use git --exec-path to find git-remote-https"', 'cb log 1 "see git --exec-path (git-remote-https)"', 'git --exec-path; man git-remote-https', 'echo $(git --exec-path)', 'ls $(git --exec-path)', 'Get-ChildItem (git --exec-path)',
    '[ -x "$(git --exec-path)/git-remote-https" ] && echo yes', '(git --exec-path) -replace "a", "b"', 'p=$(git --exec-path); echo "$p"', 'p=$(git --exec-path); cd "$p"; ls', 'ls /usr/lib/git-core/*.sh', 'ls /usr/lib/git-core/git-r*',
    'p=$(git --exec-path); ls "$p"/git-r*', 'ls /usr/lib/git-core/git-remote-https', 'p=$(git --exec-path); case x in x) "$p"/git-r*ive-pack .;; esac', 'x=`echo \\`git --exec-path\\``; "$x"/git-r*te-https y',
    '$h = (git --exec-path) + "/git-remote-https"; $r = . $h', "p=$(git --exec-pa'th'); \"$p\"/git-r*te-https x", 'p=$(git --exec-\\\npath); "$p"/git-x', 'p=$(g"i"t --exec-path); "$p"/git-x', 'n=receive; /usr/lib/git-core/git-$n-pack .',
    'g=/usr/lib/git-core; "$g/git-$n-pack" .', 'C:\\Git\\mingw64\\libexec\\git-core\\git-r*te-https.exe origin u', '"C:/Program Files/Git/mingw64/libexec/git-core/git-$n.exe" x', 'ls /usr/lib/GIT-CORE/git-r*', 'git-r*te-https origin u',
    'sudo git receive-pack .', 'env A=1 git remote-https origin u', 'x=$(git receive-pack .)', 'cd y && git svn dcommit', "bash -c 'git receive-pack .'", 'timeout 5 git-http-push origin x',
  ];
  const allowed = [
    'git fetch origin', 'git clone https://x/y.git', 'git ls-remote origin', 'git upload-pack .', 'git-upload-pack .',
    'git svn fetch', 'git svn rebase', 'git svn clone x', 'git svn log', 'git svn info', 'git svn log --grep branch', 'git svn fetch --branches tag', 'git svn log tag', 'git --exec-path', 'GIT --exec-path', 'echo -S--exec-path', 'ls -S--exec-path-x', 'echo "a--exec-path"', 'cb log 1 "x-S--exec-path"', 'x=--exec-path; echo $x', 'git -c x=y --exec-path', 'git -C . --exec-path', 'git --no-pager --exec-path', 'git --exec-path > /tmp/p', 'git --exec-path 2>&1',
    'man git-receive-pack', 'git remote -v', 'git remote add origin u', 'git remote show origin', 'git push origin feat/x',
    'echo git-http-push', 'grep -rn git-http-push docs', 'cat notes-git-receive-pack.md', 'cb log 1 "git receive-pack is refused"',
    'git commit -m "git svn dcommit is refused"', 'git status', 'git log --oneline',
  ];
  eachRole((role) => [...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow && !(READ_ONLY_ROLES.includes(role) && /^git (?:push|commit)|--exec-path (?:2>&1|> )/.test(c))).map((c) => `must allow: ${c}`)]);
});

// #7014: the folder name inside a search pattern or a cb message is data. Running a program from the folder, listing it,
// or naming it as a file operand stays refused.
test('#7014: a grep pattern or a cb message that names the exec-path folder is data', () => {
  const allowed = [
    'grep -n git-core test/guard-push-plumbing.test.ts', "grep -n 'libexec/git-core' test/x.ts", 'grep -e /usr/lib/git-core test/x.ts',
    'grep --regexp=git-core test/x.ts', "grep -e git-core -e 'libexec/git-core' test/x.ts",
    'rg -n git-core test/x.ts', 'git grep -n git-core -- test/x.ts',
    'cb tell lead "the folder is /usr/lib/git-core"', 'cb log 1 "see libexec/git-core"',
  ];
  const refused = [
    'ls /usr/lib/git-core', '/usr/lib/git-core/git-remote-https origin https://x/y.git', 'grep git-core /usr/lib/git-core/git-remote-https',
    'echo "see libexec/git/"', 'p=/usr/lib/git-core', 'grep "$(echo /usr/lib/git-core/git-remote-https)"',
    'cb tell lead "the folder is /usr/lib/git-core"; /usr/lib/git-core/git-remote-https origin u',
  ];
  eachRole((role) => [...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)]);
});

// #7014 review: each word named grep restarted a scan to the end of its segment. One pass stays under 2 s.
test('#7014: a long run of grep words is judged in linear time', () => {
  const command = 'echo /usr/lib/git-core; ' + 'grep '.repeat(32000);
  const from = cpuNow();
  ask(command);
  const ms = cpuNow() - from;
  assert.ok(ms < 2000, `${Math.round(ms)} ms for 32000 grep words`);
});

test('#5251: lfs push uploads objects only: allowed for the roles that may push, refused for the read-only ones', () => {
  const pushes = ['git lfs push origin feat/x', 'git lfs push --all origin', 'git lfs push --object-id origin abc', 'git-lfs push origin x', 'git LFS push origin x', 'git -C x lfs push origin x'];
  const reads = ['git lfs pull', 'git lfs fetch', 'git lfs ls-files', 'git lfs status', 'git lfs track "*.png"', 'git lfs env'];
  eachRole((role) => {
    const readOnly = READ_ONLY_ROLES.includes(role);
    return [...pushes.filter((c) => ask(c, role).allow === readOnly).map((c) => `${readOnly ? 'must refuse' : 'must allow'}: ${c}`), ...reads.filter((c) => !ask(c, role).allow && !readOnly).map((c) => `must allow: ${c}`)];
  });
});

test('#5251: long runs of plumbing words are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['helper words', (k) => 'git remote-https '.repeat(10000 * k) + 'x'], ['git-remote names', (k) => 'git-remote-https a; '.repeat(8000 * k)], ['daemon options', (k) => 'git daemon ' + '--export-all '.repeat(20000 * k)],
    ['svn words', (k) => 'git svn fetch; '.repeat(10000 * k)], ['lfs words', (k) => 'git lfs pull; '.repeat(10000 * k)], ['long path word', (k) => '/' + 'a/'.repeat(50000 * k) + 'git-http-push x'],
    ['prefix names', (k) => 'git-remote- '.repeat(20000 * k)],
    // the exec-path reader: many segments, long assignment values, many launchers
    // round five: many git words before --exec-path, many options, many git-core words, long paths, git- words with globs
    ['git words then --exec-path', (k) => 'git '.repeat(40000 * k) + '--exec-path'], ['options then --exec-path', (k) => 'git ' + '-c a=b '.repeat(20000 * k) + '--exec-path'], ['--exec-path words', (k) => 'git ' + '--exec-path '.repeat(30000 * k)],
    ['git-core words', (k) => 'ls ' + '/usr/lib/git-core/x '.repeat(15000 * k)], ['long git-core path', (k) => 'ls /usr/lib/git-core/' + 'a'.repeat(200000 * k)], ['git- globs', (k) => 'echo ' + 'git-a* '.repeat(30000 * k)],
    ['print with options', (k) => 'git ' + '-c a=b -C x '.repeat(10000 * k) + '--exec-path'],
    // round six: many expansions, many backticks, many words that start --exec, long words
    ['expansions', (k) => 'echo ' + '$(a) ${b} `c` '.repeat(10000 * k)], ['nested expansions', (k) => 'echo ' + '$('.repeat(5000 * k) + 'a' + ')'.repeat(5000 * k)], ['unclosed expansions', (k) => 'echo ' + '${a '.repeat(20000 * k)],
    ['exec words', (k) => 'echo ' + '--exec-x '.repeat(20000 * k)], ['long exec word', (k) => 'echo --exec' + 'a'.repeat(200000 * k)], ['braces', (k) => 'echo ' + '{a,b} '.repeat(20000 * k)], ['git-core words', (k) => 'echo ' + 'x/git-core/y '.repeat(10000 * k)],
    ['exec-path segments', (k) => 'git --exec-path; ls; '.repeat(8000 * k)], ['assignments', (k) => 'git --exec-path; ' + 'p=$(git --exec-path) '.repeat(10000 * k) + 'ls'], ['launchers', (k) => 'git --exec-path; ' + 'env sudo nice '.repeat(10000 * k) + 'ls'],
    ['open substitutions', (k) => 'git --exec-path; p=' + '$('.repeat(20000 * k)],
    // round four: keyword-heavy, substitution-heavy, group-heavy and glob input
    ['keywords', (k) => 'git --exec-path; ' + 'if then do else '.repeat(10000 * k) + 'ls'], ['closed substitutions', (k) => 'git --exec-path; echo ' + '$(ls) '.repeat(15000 * k)], ['nested to the limit', (k) => 'git --exec-path; ' + '$(echo '.repeat(60) + 'a' + ')'.repeat(60) + ' x'.repeat(40000 * k)],
    ['groups', (k) => 'git --exec-path; ' + '(ls) '.repeat(15000 * k)], ['glob words', (k) => 'ls ' + '/usr/lib/git-core/git-r* '.repeat(10000 * k)], ['backticks', (k) => 'git --exec-path; ' + 'echo `ls` '.repeat(15000 * k)], ['unclosed groups', (k) => 'git --exec-path; ' + '('.repeat(30000 * k)], ['long words', (k) => 'git --exec-path; ' + 'a'.repeat(200000 * k)], ['quotes', (k) => 'git --exec-path; ' + '"a" '.repeat(20000 * k)],
  ];
  const time = (c: string) => {
    const from = performance.now();
    ask(c);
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

// round seven (PR 366 review at 3efc473): the word readings run for every command, a lone backtick is dropped, $IFS is a blank
test('#5251 round seven: --exec-path spelled with quotes, backslashes, braces, expansions, a lone backtick or $IFS is refused', () => {
  const BT = '`';
  const refused = [
    'git -""-exec-path', 'git -\\-exec-path', 'git --ex""ec-path', 'git --e\\xec-path', "git -''-exec-path", "pwsh -c \"git -''-exec-path\"", 'git -{-,}exec-path', 'git --ex${e}ec-path', `pwsh --e${BT}xec-path`,
    "git --ex$('')ec-path", 'git$IFS--exec-path', 'git${IFS}--exec-path', 'git --exec-path/x', `git --e${BT}xec-path`, 'git "--ex""ec-path"',
  ];
  const allowed = ['git --exec-path', 'git status', 'git rev-parse --show-toplevel', 'echo hello', 'git log --oneline', 'git -C x --exec-path'];
  eachRole((role) => [...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)]);
});

// round eight (PR 366 review at 51810ff): the flag spelled inside a substitution or between backtick pairs
test('#5251 round eight: --exec-path spelled inside $( ) or with braces, ${} and backticks together is refused', () => {
  const BT = '`';
  const refused = [
    'p=$(git -{-,}exec-path); "$p"/git-remote-https origin u', 'p=$(git --ex${e}ec-path); echo $p', `pwsh -c "$p = git --e${BT}xec-pat${BT}h"`, 'x=$(git --ex${e}ec-pa${f}th)', 'echo $(git -{-,}exec-path)',
    `$p = git --e${BT}xec-pat${BT}h`,
  ];
  const allowed = ['git --exec-path', 'p=$(git rev-parse HEAD); echo $p', 'echo ${HOME} $(pwd)', 'git log --oneline -n 3'];
  eachRole((role) => [...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)]);
});

// round nine (PR 366 review at d8b252c): an empty substitution inside an outer one
test('#5251 round nine: --exec-path with a substitution or expansion spelled inside an outer substitution is refused', () => {
  const refused = [
    'p=$(git --e$(true)xec-path); echo $p', 'echo "$(git --e$(true)xec-path)"', 'git --e$(echo)xec-path', 'git --e$(:;)xec-path', 'git --e"$(:)"xec-path', 'pwsh -c "$p = $(git --e$(@())xec-path)"',
    'p=$(git --e$(true)xec-$(true)path)', 'p=$(git --e${e}xec-pa$(true)th)', 'p=$(git --e`true`xec-path)',
  ];
  const allowed = ['git --exec-path', 'p=$(git rev-parse HEAD); echo $(date)', 'echo $(pwd) ${HOME}', 'git log --oneline'];
  eachRole((role) => [...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role).allow).map((c) => `must allow: ${c}`)]);
});

// (PR 366 round nine reviewer: rows 3-5 of the round-eight finding wrapped in an outer substitution, where d8b252c let them through)
test('#5251 round nine: an empty substitution inside the flag, wrapped in an outer substitution, is refused', () => {
  const refused = ['p=$(git --e$(echo)xec-path)', 'p=$(git --e$(:;)xec-path)', 'p=$(git --e"$(:)"xec-path)', 'p=$(git --e$(echo)xec-path); "$p"/git-remote-https origin u'];
  const allowed = ['p=$(git rev-parse HEAD)', 'p=$(git --exec-path)'];
  eachRole((role) => [...refused.filter((c) => ask(c, role).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => c !== 'p=$(git --exec-path)' && !ask(c, role).allow).map((c) => `must allow: ${c}`)]);
});
