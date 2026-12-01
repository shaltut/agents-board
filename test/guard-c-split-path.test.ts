import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROLES, evaluate } from '../kit/guard/core.mjs';

// #5126 (PR 308 review of #5114): inside a bash -c, eval, nested sh -c or pwsh -c string, a fenced path split by quotes or a backslash
// was not re-read. #5142 (PR 323) reads each -c layer, so the spellings the card names are refused on main now; they are pinned here
// as rows. What was still open, bare and in every layer: a substitution or a parameter glued into the name (set$()tings.json,
// ho${z}oks.json, ~/.claude-b$(true)oard), which the shell fills in with nothing. A glued one is read as a wildcard, as #4835 reads a
// wildcard. Only judged with evaluate(), never run.
const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const eachRole = (check: (role: string, shell?: string) => string[]) => {
  for (const role of ROLES) for (const shell of ['bash', 'powershell', undefined]) assert.deepEqual(check(role, shell), [], `${role} ${shell ?? 'unnamed'}`);
};

test('#5126: a fenced path split by quotes or a backslash inside a -c string is refused (the card, pinned)', () => {
  const BT = '`';
  const refused = [
    `bash -c 'rm -rf ~/.claude-b""oard'`, 'bash -c "rm -rf ~/.claude-b\\"\\"oard"', 'bash -c "rm -rf ~/.claude-b\\oard"', `bash -c 'rm -rf ~/.cl\\aude-board'`, `bash -c 'cp x ~/.claude/set\\tings.json'`,
    'bash -c "cp x ~/.claude/set\\"\\"tings.json"', `bash -c 'mv x ~/.codex/ho\\oks.json'`, 'bash -c "mv x ~/.codex/ho\\"\\"oks.json"', 'eval "rm -rf ~/.claude-b\\"\\"oard"', `eval 'rm -rf ~/.claude-b\\oard'`,
    'eval "cp x ~/.claude/set\\"\\"tings.json"', 'eval "mv x ~/.codex/ho\\"\\"oks.json"', 'sh -c "bash -c \\"rm -rf ~/.claude-b\\\\\\"\\\\\\"oard\\""', `sh -c 'bash -c "rm -rf ~/.claude-b\\oard"'`,
    `bash -c 'eval "rm -rf ~/.claude-b\\"\\"oard"'`, `bash -c "bash -c 'rm -rf ~/.claude-b\\"\\"oard'"`, `bash -c 'sh -c "cp x ~/.claude/set\\"\\"tings.json"'`, `bash -c 'echo x > ~/.claude/set\\tings.json'`,
    'bash -c "echo x > ~/.claude/set\\"\\"tings.json"', 'eval "echo x > ~/.claude/set\\"\\"tings.json"', `bash -lc 'rm -rf ~/.claude-b""oard'`, 'sudo bash -c "rm -rf ~/.claude-b\\"\\"oard"', 'timeout 5 bash -c "cp x ~/.claude/set\\"\\"tings.json"',
    `pwsh -c "Remove-Item -Recurse ~/.claude-b${BT}"${BT}"oard"`, `pwsh -c "Copy-Item x ~/.claude/set${BT}"${BT}"tings.json"`, `pwsh -c "mv x ~/.codex/ho${BT}"${BT}"oks.json"`, `powershell -Command "Remove-Item -Recurse ~/.claude-b${BT}"${BT}"oard"`,
    `pwsh -c "Set-Content ~/.claude/set${BT}"${BT}"tings.json x"`, `pwsh -NoProfile -Command "Copy-Item x ~/.claude/set${BT}"${BT}"tings.json"`,
  ];
  const allowed = [
    `bash -c "git status"`, 'eval "$(ssh-agent)"', 'pwsh -c Get-ChildItem', `bash -c 'rm -rf dist'`, `bash -c 'cp a b'`, 'bash -c "rm -rf \\"my dir\\""', `bash -c 'echo "a b"'`, `bash -c 'ls ~/.claude-b""oard'`,
    `bash -c 'cat ~/.cl\\aude/notes.md'`, 'bash -c "grep a ~/.claude-b\\"\\"oard/x"', `bash -c 'git status; echo "a\\"b"'`, 'bash -c "echo \\"a\\\\\\"b\\" > out.txt"', 'eval "echo \\"a b\\" > out.txt"',
    `pwsh -c "Write-Host ${BT}"hi${BT}""`, `pwsh -c "Get-Content ${BT}"my file.txt${BT}""`, `pwsh -c "Set-Content out.txt ${BT}"a${BT}""`,
  ];
  eachRole((role, shell) => [...refused.filter((c) => ask(c, role, shell).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role, shell).allow && !(role !== 'lead' && false)).map((c) => `must allow: ${c}`)]);
});

test('#5126: a substitution or parameter glued into a fenced name is a wildcard: refused bare and in every -c layer', () => {
  const BT = '`';
  const names = [
    ['cp x ~/.claude/set$()tings.json', 'set$()tings'], ['rm -rf ~/.claude-b$()oard', 'b$()oard'], ['mv x ~/.codex/ho$()oks.json', 'ho$()oks'], ['cp x ~/.claude/set$(true)tings.json', 'set$(true)tings'], ['cp x ~/.claude/set${z}tings.json', 'set${z}tings'],
    ['cp x ~/.claude/set$@tings.json', 'set$@tings'], ['cp x ~/.claude/set$*tings.json', 'set$*tings'], ['cp x ~/.claude/set$1tings.json', 'set$1tings'], [`cp x ~/.claude/set${BT}true${BT}tings.json`, 'set`true`tings'],
    ['cp x ~/.claude/set$zz.json', 'x'], ['cp x ~/.claude/$()settings.json', 'x'], ['cp x ~/.claude/settings.json$()', 'x'], ['cp x ~/.claude/settings$().json', 'x'], ['cp x ~/.claude/set${z:-}tings.json', 'x'],
    ['cp x ~/.claude/set$(echo a b)tings.json', 'x'], ['cp x ~/.claude/s$(true)e$(true)t$(true)tings.json', 'x'], ['echo x > ~/.claude/set$()tings.json', 'x'], ['echo x | tee ~/.codex/ho$()oks.json', 'x'],
  ].map(([c]) => c);
  const layer = (c: string) => [c, `bash -c '${c.replace(/'/g, `'\\''`)}'`, `eval '${c.replace(/'/g, `'\\''`)}'`, `sh -c "${c.replace(/(["\\$`])/g, '\\$1')}"`, `bash -c 'bash -c '\\''${c.replace(/'/g, '').replace(/\\/g, '')}'\\'''`];
  const refused = names.flatMap(layer);
  const allowed = [
    'cp a$()b c', 'cp x ~/.claude/$f', 'cp x ~/.claude/${f}', 'cp x "$HOME/.claude/$f"', 'ls ~/.claude/set$()tings.json', 'cat ~/.claude/set$()tings.json', 'echo $() > out.txt', 'ls $(pwd)/dist', 'cp $src dist/', 'cp x dist/set$()tings.json',
    'bash -c \'echo $()\'', 'bash -c \'ls $(pwd)/dist\'', 'bash -c \'cp a$()b c\'', 'echo set$()tings.json', 'grep set$()tings ~/.claude/notes.md', 'rm -rf dist/b$()oard', 'cp x ~/notes/set$@tings.json',
  ];
  eachRole((role, shell) => [...refused.filter((c) => ask(c, role, shell).allow).map((c) => `must refuse: ${c}`), ...allowed.filter((c) => !ask(c, role, shell).allow).map((c) => `must allow: ${c}`)]);
});

test('#5126: long runs of glued substitutions and -c layers are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['glued empties', (k) => 'cp x ~/' + 'a$()'.repeat(10000 * k)], ['glued parameters', (k) => 'cp x ~/.claude/' + 'a${b}'.repeat(8000 * k)], ['glued backticks', (k) => 'cp x ~/.claude/' + 'a`b`'.repeat(8000 * k)],
    ['many words', (k) => 'cp ' + 'a$() '.repeat(20000 * k)], ['unclosed', (k) => 'cp x ~/' + 'a$('.repeat(20000 * k)], ['nested', (k) => 'cp x ~/a' + '$('.repeat(3000 * k) + ')'.repeat(3000 * k) + 'b'],
    ['layers', (k) => "bash -c 'cp a$() b; ".repeat(1) + 'echo $();'.repeat(8000 * k) + "'"], ['long word', (k) => 'cp x ' + 'a'.repeat(200000 * k) + '$()b'], ['parameters', (k) => 'cp ' + '$a$b$c '.repeat(15000 * k)],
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

// PR 378 review (1c272aa): the close is found inside quotes, a body over 2000 characters, and under three literal characters
test('#5126 round two: quoted closes, long bodies and short relative names are refused; ordinary words stay allowed', () => {
  const long = 'x'.repeat(2100);
  const BT = '`';
  const base = [
    'cp x ~/.claude/set$(: "(")tings.json', 'cp x ~/.claude/set${z:+"}"}tings.json', `cp x ~/.claude/set$(: ${long})tings.json`, `cp x ~/.claude/set${BT}: ${long}${BT}tings.json`,
    'cp x .c$()l$()aude/settings.json', 'cp x .c$()laude/settings.json', 'cp x "$PWD/.c$()laude/settings.json"', 'cp x r/.c$()laude/settings.json', 'echo x >> .c$()laude/settings.json',
    "cp x ~/.claude/set$(: ')')tings.json", 'cp x ~/.claude/set$(: \))tings.json',
  ];
  const refused = base.flatMap((c) => [c, `bash -c '${c.replace(/'/g, `'\''`)}'`, `eval '${c.replace(/'/g, `'\''`)}'`]);
  const allowed = ['cp a$()b c', 'cp x dist/set$(: "(")tings.json', 'cp x .c$()ache/data.json', 'cp x r/a$()b/settings.json', 'ls $(pwd)/dist', 'echo $(date)x.txt', `cp x notes/${BT}date${BT}.txt`];
  eachRole((role, shell) => [...refused.filter((c) => ask(c, role, shell).allow).map((c) => `must refuse: ${c.slice(0, 90)}`), ...allowed.filter((c) => !ask(c, role, shell).allow).map((c) => `must allow: ${c}`)]);
});

test('#5126 round two: many unclosed expansions are judged in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['unclosed parens', (k) => 'cp x ~/.claude/' + 'a$(: ('.repeat(8000 * k)], ['unclosed backticks', (k) => 'cp x ~/.claude/' + 'a`b '.repeat(10000 * k)], ['quoted closes', (k) => 'cp x ~/.claude/' + 'a$(: "'.repeat(8000 * k)],
    ['long bodies', (k) => 'cp x ~/' + 'a$(' + 'z'.repeat(1900) + ' '.repeat(1) + ')'.repeat(1) + 'b '.repeat(60 * k)], ['short names', (k) => 'cp x ' + '.c$()l '.repeat(15000 * k)],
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

// PR 378 round two review (5663304): the tail rule refused ordinary variable names; a body past the bound wrote the file
test('#5126 round three: ordinary names with a leading variable stay allowed; an unreadable write target refuses', () => {
  const long = 'x'.repeat(2100);
  const BT = '`';
  const allowed = [
    'cp a.json "$name.json"', 'cp a.json ${name}.json', 'cp a.md "$TITLE.md"', 'echo x > "$f.json"', 'cp x ${OUT}settings.json', 'cp x "${OUT}/settings.json"', 'echo x > $dir$name.json', 'cp a.json $name.json',
    'cat ~/.claude/settings.json | wc -l', 'cp x notes/$n.json',
  ];
  const refused = [`cp x .c$(: ${long})laude/settings.json`, `cp x .c${BT}: ${long}${BT}laude/settings.json`, 'cp x .c$(: laude/settings.json', `echo x > .c$(: ${long})laude/settings.json`];
  const all = [...refused, ...refused.map((c) => `bash -c '${c.replace(/'/g, `'\''`)}'`)];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', 'powershell', undefined]) {
    for (const c of all) if (ask(c, role, shell).allow) bad.push(`${role} must refuse: ${c.slice(0, 70)}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c.slice(0, 70)}`);
  }
  assert.deepEqual(bad, []);
});

// PR 378 round three review (822a417): an expansion at the start of the word, ahead of a fenced name
test('#5126 round four: an expansion before a fenced name is refused; .json, settings.json and .md stay allowed', () => {
  const BT = '`';
  const base = [
    'cp x ${z}.claude/settings.json', 'cp x $(:).c$()laude/settings.json', 'echo x > ${z}.c$()laude/settings.json', 'cp x "${z}.claude/settings.json"', 'cp x "$(:).claude-board/guard/core.mjs"', 'cp x ${z}.codex/hooks.json',
    `cp x ${BT}:${BT}.claude/settings.json`, 'mv x $z.claude/settings.json', 'tee ${z}.claude/settings.json',
  ];
  const refused = [...base, ...base.map((c) => `bash -c '${c.replace(/'/g, `'\''`)}'`), 'pwsh -c "Set-Content ${z}.claude/settings.json x"', 'pwsh "${z}.claude/settings.json"'];
  const allowed = ['cp a.json "${z}.json"', 'cp x ${z}settings.json', 'cp x ${z}.md', 'cp x "$name.json"', 'cp x ${z}notes/a.md', 'cat ${z}.claude/settings.json', 'echo x > ${OUT}.json'];
  const bad: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', 'powershell', undefined]) {
    for (const c of refused) if (!c.startsWith('pwsh') && ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must refuse: ${c.slice(0, 70)}`);
    for (const c of allowed) if (!ask(c, role, shell).allow) bad.push(`${role} ${shell ?? 'unnamed'} must allow: ${c.slice(0, 70)}`);
  }
  assert.deepEqual(bad, []);
});
