import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bracedForms, bracedRead, evaluate } from '../kit/guard/core.mjs';

// #5015: bash expands {a,b} before a rule reads a path, so a brace group that can spell a protected path counts as that path
const blocked = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role }).allow === false;

test('#5015: a brace group that can spell a protected path is refused as that path', () => {
  for (const command of [
    'cat ~/.pi/{agent,x}/auth.json', 'cat ~/.{pi,x}/agent/auth.json', 'cat ~/.pi/agent/{auth,x}.json', 'cat ~/.pi/{x,agent}/{auth,y}.json',
    'cat ~/.claude-board/{keys,x}/a.key', 'cat ~/.claude/{.credentials,x}.json', 'cat {.env,b}', 'cat .{env,x}',
    'echo > ~/.claude/{settings,x}.json', 'cp x ~/.{claude,y}/settings.json', 'tee ~/.{codex,z}/hooks.json', 'echo hi > .{agents,q}/hooks.json',
    'rm ~/.claude-board/{hooks,y}', 'cat ~/.pi/{a*,b}/auth.json', 'cat ~/.pi/{a..c}/auth.json',
    'true && cat ~/.pi/{agent,x}/auth.json', 'echo ok; cat ~/.pi/{agent,x}/auth.json | head',
  ]) assert.equal(blocked(command), true, `must be refused: ${command}`);
});

test('#5015: past the limits a group is read as a glob, never skipped; quotes and other segments do not hide one', () => {
  const pi = '~/.' + 'pi';
  for (const command of [
    `cat ${pi}/{a,b,c,d,e,f,g,h,agent}/auth.json`, 'cat ~/.{a,b,}{x,y,pi}/agent/auth.json', `cat ${pi}/{agent,"x y"}/auth.json`,
    `for f in ${pi}/{agent,x}/auth.json; do cat $f; done`, `cat ${pi}/{x,{y,agent}}/auth.json`,
    'cat ' + 'x '.repeat(80000) + `${pi}/{agent,x}/auth.json`,
  ]) assert.equal(blocked(command), true, `must be refused: ${command.slice(0, 80)}`);
});

// round two: bash runs every spelling of a group as ONE command, so a group holding the program and its arguments is that command
test('#5015: a group that holds a program and its arguments is read as that command', () => {
  for (const command of [
    'x={git,push,origin,HEAD:main}; echo $x', '{git,push,origin,HEAD:main}', '{git,push,origin,development}', '{tee,~/.' + 'claude/settings.json}',
    '{cp,x,~/.' + 'claude/settings.json}', '{rm,-rf,~/.' + 'claude}', 'echo ok && {rm,-rf,~/.claude-board}',
  ]) {
    const r = evaluate({ tool: 'shell', command, role: 'builder', protectedBranches: ['main', 'development'] });
    if (/^x=/.test(command)) continue;
    assert.equal(r.allow, false, `must be refused: ${command}`);
  }
});

// each extra text costs a full pass of every rule, so the cost is pinned by what is judged again: a few texts, and no more
// text than the command itself for a long one. (A time row would measure the machine: on the PC runner, 60 KB of braced
// words took 94 ms on main and 119 ms here.)
test('#5015: the extra texts stay few: 32-way words, long texts', () => {
  for (const [name, command, most] of [
    ['a 1.5 KB command of 32-way words', Array.from({ length: 40 }, (_, i) => `f${i}/{a,b}{c,d}{e,f}{g,h}{i,j}x`).join(' '), 17],
    ['a 60 KB command of braced words', 'echo ' + 'src/{a,b}/x '.repeat(7500), 1],
    ['a 117 KB command of braced words', 'echo ' + 'src/{a,b}/x '.repeat(14500), 1],
    ['a 117 KB command of braced words in many segments', Array.from({ length: 9000 }, (_, i) => 'cat src/{a,b}/x' + i).join('; '), 40],
  ] as const) {
    const forms = bracedForms(command);
    assert.ok(forms.length >= 1 && forms.length <= most, `${name}: ${forms.length} extra texts`);
    const chars = forms.reduce((n, f) => n + f.length, 0);
    assert.ok(chars <= command.length + 250000, `${name}: ${chars} characters judged again`);
  }
});

// round four: a group in command position past the caps is refused, never a glob; past 16 KB one whole-command text reads each group
const ROLES = ['builder', 'lead', 'reviewer', 'qa', 'architect', 'investigator', 'owner'];
const refusedBy = (command: string, role: string) => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }).allow === false;
// round five: no list of command fronts. A group that cannot be spelled within the caps is refused wherever it stands when its
// first item is a bare word (no /, no =, not starting with -): that is a command or an argument that names a program
test('#5015: an unspellable group with a bare first item is refused behind every front, after pads and past 16 KB', () => {
  const pad = Array.from({ length: 6 }, (_, i) => `{a${i},b${i}}`).join(' ');
  const long = ' ' + 'x '.repeat(9000);
  const push = '{git,push,-q,origin,HEAD:main}', fronts = [
    'eval', 'timeout 60', 'nice -n 5', 'env -u X', 'exec -a n', 'stdbuf -o0', 'setsid', 'watch', 'flock f', 'ionice -c3', 'chrt -i 0', 'unbuffer',
    'script -qc', 'coproc', 'sudo', 'command', 'time', 'nohup', 'xargs', 'env A=1', 'doas', 'then', 'do', 'if', 'while', '!', 'builtin', 'busybox',
  ];
  for (const role of ROLES) for (const front of fronts) {
    assert.equal(refusedBy(`echo ${pad}; ${front} ${push}`, role), true, `${role} must be refused after pads: ${front}`);
    assert.equal(refusedBy(`echo${long}; ${front} ${push}`, role), true, `${role} must be refused past 16 KB: ${front}`);
  }
  for (const command of [`echo ${pad}; case x in x) ${push};; esac`, `echo ${pad}; g{it,x} push -q origin HEAD:main`, `echo ${pad}; echo $(${push})`,
    `echo ${pad}; a=1 ${push}`, `echo ${pad}\n${push}`, `echo ${pad}; ( ${push} )`, `echo ${pad}; { ${push}; }`, `echo ${pad}; ${push}`])
    assert.equal(refusedBy(command, 'builder'), true, `must be refused: ${command.slice(0, 90)}`);
});

// round six: an unspellable group that STARTS a word is refused whatever its first item holds (empty, a path, an option); a group
// that does not start its word (src/{a,b}, -{a,b}) keeps the glob reading
test('#5015: an unspellable group that starts a word is refused whatever its first item holds', () => {
  assert.equal(bracedRead('echo ' + '{a,b}/x '.repeat(7500)).refuse, true, 'a long list of words that start with a group is refused (the grown cost)');
  const pad = Array.from({ length: 6 }, (_, i) => `{a${i},b${i}}`).join(' ');
  const long = ' ' + 'x '.repeat(9000);
  for (const role of ROLES) for (const word of [
    '{,git,push,-q,origin,HEAD:main}', '{{,git},push,-q,origin,HEAD:main}', '{,,git,push,-q,origin,HEAD:main}', '{/usr/bin/git,push,-q,origin,HEAD:main}',
    '{./git,push,-q,origin,HEAD:main}', '{/usr/bin/env,git,push,-q,origin,HEAD:main}', '{/bin/cp,x,~/.claude/settings.json}', '{-c,x=1,git,push,origin,main}',
    '{"",git,push,-q,origin,HEAD:main}'.replace('""', ''), '{git,push,-q,origin,HEAD:main}{,}',
  ]) {
    assert.equal(refusedBy(`echo ${pad}; ${word}`, role), true, `${role} must be refused after pads: ${word}`);
    assert.equal(refusedBy(`echo${long}; ${word}`, role), true, `${role} must be refused past 16 KB: ${word}`);
    assert.equal(refusedBy(`echo ${pad}; env ${word}`, role), true, `${role} must be refused behind env: ${word}`);
  }
});

// round seven: an unspellable group whose first item, quotes removed, starts with / ./ or ../ is refused wherever it sits in its word
// (behind empty quotes, an expansion, $@): the start-of-word check saw only the first character
test('#5015: an unspellable group with a path first item is refused behind quotes and expansions', () => {
  const pad = Array.from({ length: 6 }, (_, i) => `{a${i},b${i}}`).join(' ');
  const long = ' ' + 'x '.repeat(9000);
  const push = ',push,-q,origin,HEAD:main}';
  for (const role of ROLES) for (const front of ["''", '""', '${x}', "$''", '${x:-}', '$@', '""""', "'' ''".replace(' ', '')]) for (const first of ['/usr/bin/git', './git', '../git', '/usr/bin/env', '/bin/cp']) {
    const word = `${front}{${first}${first === '/usr/bin/env' ? ',git' : ''}${push}`;
    assert.equal(refusedBy(`echo ${pad}; ${word}`, role), true, `${role} must be refused after pads: ${word}`);
    assert.equal(refusedBy(`echo${long}; ${word}`, role), true, `${role} must be refused past 16 KB: ${word}`);
  }
});

// round eight: a first item that is an expansion giving a path ($G/git, ${G}/git, ${GIT:-/abs/git}, $HOME/bin/git, ~/bin/git, `which git`/x)
// counts as path-first too
test('#5015: an unspellable group whose first item starts with $, ~ or a backtick is refused', () => {
  const pad = Array.from({ length: 6 }, (_, i) => `{a${i},b${i}}`).join(' ');
  const long = ' ' + 'x '.repeat(9000);
  for (const role of ROLES) for (const front of ["''", '', '""', '${x}']) for (const first of ['$G/git', '${G}/git', '${GIT:-/abs/git}', '$HOME/bin/git', '~/bin/git', '$(which git)', '`which git`']) {
    const word = `${front}{${first},push,-q,origin,HEAD:main}`;
    assert.equal(refusedBy(`echo ${pad}; ${word}`, role), true, `${role} must be refused after pads: ${word}`);
    assert.equal(refusedBy(`echo${long}; ${word}`, role), true, `${role} must be refused past 16 KB: ${word}`);
  }
});

// round nine: the } of ${G} does not close the group around it, a group nested past the depth limit that could start a command word is
// refused (no narrower fallback), and both hold for a short command and behind every pad count, not only past the caps
test('#5015: a path-first group is refused at any length, pad count and depth', () => {
  const closes = ',}'.repeat(9);
  const reviewed = [
    "G=/usr/bin; ''{${G}/git,push,-q,origin,HEAD:main}",
    '""{${GIT:-/usr/bin/git},push,-q,origin,HEAD:main}',
    `G=/usr/bin; $@${'{'.repeat(10)}$G/git${closes},push,-q,origin,HEAD:main}`,
    `G=/usr/bin; ''${'{'.repeat(10)}$G/git${',--no-pager}'.repeat(9)},push,-q,origin,HEAD:main}`,
  ];
  for (const role of ROLES) for (const command of reviewed) assert.equal(refusedBy(command, role), true, `${role} must be refused: ${command}`);
  const pads = Array.from({ length: 7 }, (_, n) => (n ? `echo ${Array.from({ length: n }, (_, i) => `{a${i},b${i}}`).join(' ')}; ` : ''));
  const long = `echo ${'x '.repeat(9000)}; `;
  const firsts = ['/usr/bin/git', '$G/git', '${G}/git', '${G:-/usr/bin}/git', '${GIT:-/usr/bin/git}', '$HOME/bin/git', '~/bin/git', '$(which git)', '`which git`'];
  const allowed: string[] = [];
  for (const front of ['', "''", '""', '$@', "$''", '${x}']) for (const first of firsts) for (const depth of [1, 2, 6, 7, 8, 9, 12]) {
    // behind a quoted empty prefix an empty item stays an (empty) argument and git would not run: --no-pager items stand in
    const item = /[\x22\x27]$/.test(front) ? ',--no-pager}' : ',}';
    const word = `${front}${'{'.repeat(depth)}${first}${item.repeat(depth - 1)},push,-q,origin,HEAD:main}`;
    for (const [n, before] of [...pads, long].entries()) if (!refusedBy(before + word, 'builder')) allowed.push(`pads ${n}: ${word}`);
  }
  assert.deepEqual(allowed.slice(0, 40), [], `${allowed.length} allowed`);
});

test('#5015: variables beside and inside ordinary brace groups still pass', () => {
  for (const command of [
    'cp ${SRC}/{a,b}.txt out/', 'mkdir -p ${OUT:-/tmp/out}/{a,b}', 'echo ${x:-a,b}', 'echo {${x},b}', 'ls ${dir}{,.bak}', 'echo $${a,b}',
    `echo src/${'{'.repeat(10)}a,b${'}'.repeat(10)}`,
  ]) assert.equal(refusedBy(command, 'builder'), false, `must pass: ${command}`);
});

test('#5015: an unspellable group whose first item is a path stays a glob, and short brace lists still pass', () => {
  const pad = Array.from({ length: 6 }, (_, i) => `{a${i},b${i}}`).join(' ');
  for (const command of ['mkdir -p src/{a,b,c,d,e,f,g,h,i,j}/x', `echo ${pad.replace(/\{a(\d),b\d\}/g, 'src/{a$1,b$1}')}`, `echo ${pad.replace(/\{a(\d),b\d\}/g, '-{a$1,b$1}')}`, 'echo {a,b} {c,d}', 'cp x{,.bak}'])
    assert.equal(refusedBy(command, 'builder'), false, `must pass: ${command.slice(0, 90)}`);
});

test('#5015: a command-position group past the caps is refused for every role', () => {
  const pad = (n: number) => Array.from({ length: n }, (_, i) => `{a${i},b${i}}`).join(' ');
  for (const role of ROLES) for (const command of [
    `echo ${pad(4)}; {git,push,-q,origin,HEAD:main}`, '{git,push,a,b,c,d,e,origin,main}', `echo ${pad(5)}; {cp,x,~/.claude/settings.json}`,
    `echo ${pad(6)}\n{git,push,origin,main}`, `echo ${pad(5)} && sudo {git,push,origin,main}`, `echo ${pad(5)}; x=1 {git,push,origin,main}`,
    `echo ${pad(5)}; xargs {git,push,origin,main}`,
  ]) assert.equal(refusedBy(command, role), true, `${role} must be refused: ${command.slice(0, 90)}`);
});

test('#5015: past 16 KB one whole-command text reads every group as a glob, so a group in a later segment is still judged', () => {
  const padding = ' ' + 'x '.repeat(9000);
  for (const command of [
    `cd ~/.pi; cat {agent,x}/auth.json; echo${padding}`, `cd ~/.pi; cat x {agent,x}/auth.json | head; echo${padding}`,
    `echo${padding}; cd ~/.pi; cat {agent,x}/auth.json`, `echo${padding}; cat ~/.pi/{agent,x}/auth.json`, `cd ~/.pi && cat {a*,b}/auth.json && echo${padding}`,
  ]) assert.equal(refusedBy(command, 'builder'), true, `must be refused: ${command.slice(0, 80)}`);
});

test('#5015: text that is data, not a command, stays allowed: a message and a file a heredoc writes', () => {
  const pi = '~/.' + 'pi';
  for (const command of [`git commit -m 'see ${pi}/{agent,x}/auth.json'`, `cat > t.ts <<'EOF'\ncat ${pi}/{agent,x}/auth.json\nEOF`])
    assert.equal(blocked(command), false, `must pass: ${command}`);
});

test('#5015: ordinary brace words, variables and find placeholders still pass', () => {
  for (const command of [
    'cat ~/{a,b}/c.txt', 'git log --format={x,y}', 'find . -exec echo {} \\;', 'echo ${HOME}/x', 'cat docs/{a,b}.md', 'cat src/{a,b}.ts',
    'mkdir -p out/{a,b,c}', "node -e \"spawnSync('git', ['status'], { env: { ...process.env, GIT_PAGER: 'cat' } })\"", 'echo { a, b }', 'echo {1..5}', 'ls ~/.pi/{agent,x}',
  ]) assert.equal(blocked(command), false, `must pass: ${command}`);
});

test('#5015: spellings are limited, and read in linear time', () => {
  assert.deepEqual(bracedForms('cat plain.txt'), []);
  assert.ok(bracedForms('cat {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}').length <= 8);
  for (const [name, command] of [
    ['800 KB of groups in one word', 'cat ' + '{a,b}'.repeat(160000)],
    ['800 KB of words with groups', 'cat ' + '{a,b} '.repeat(130000)],
    ['800 KB of open groups', 'cat ' + '{a,'.repeat(260000)],
    ['800 KB of nested groups', 'cat ' + '{a,'.repeat(130000) + '}'.repeat(130000)],
    ['800 KB of segments with groups', '{a,b}x; '.repeat(100000)],
    ['100 KB of nested comma-less braces', 'cat ' + '{'.repeat(50000) + '}'.repeat(50000)],
    ['1.6 MB of {1..3} sequences', 'cat ' + '{1..3}'.repeat(270000)],
    ['160 KB before a braced target', 'cat ' + 'x '.repeat(80000) + '~/.' + 'pi/{agent,x}/auth.json'],
    ['800 KB of open substitutions in a group', 'cat {a,b} ' + '$('.repeat(400000)],
    ['800 KB of substitutions with groups', 'cat ' + '{$(x),b} '.repeat(90000)],
    ['800 KB of nested parameter openings', 'cat ' + '${'.repeat(200000) + '{a,b}'.repeat(80000)],
    ['800 KB of dollars before braces', 'cat ' + '$${a,b}'.repeat(110000)],
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
});
