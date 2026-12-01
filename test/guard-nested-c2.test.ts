// #5142 (PR 323 review): the five shapes the -c reading missed, each a real write in the shell that runs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const refused = (rows: string[]) => {
  for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c}`);
};

test('a string is read by the shell it is written for: pwsh -c given a bash -c string, and the other way round', () => {
  refused([
    String.raw`pwsh -c "bash -c \"echo x | tee .codex/hooks.json\""`, `pwsh -c 'bash -c "echo x | tee .codex/hooks.json"'`,
    String.raw`pwsh -NoProfile -Command "bash -c \"echo x > .claude/settings.json\""`, `powershell -c 'sh -c "tee .codex/hooks.json"'`,
    String.raw`pwsh -c "pwsh -c 'echo x > .claude/settings.json'"`, `pwsh -c "bash -c 'echo x | tee .codex/hooks.json'"`,
    String.raw`bash -c "pwsh -c \"'x' | Set-Content .codex/hooks.json\""`, `iex 'echo x > .claude/settings.json'`, `Invoke-Expression "bash -c 'echo x | tee .codex/hooks.json'"`,
  ]);
});

test('the string need not follow the flag at once: -ce, -cl, -c --, -c -e, -o option', () => {
  refused([
    `bash -ce 'echo x > .codex/hooks.json'`, `bash -cl "echo x | tee .claude/settings.json"`, `sh -ec 'echo x > .codex/hooks.json'`, `bash -c -- 'echo x > .codex/hooks.json'`,
    `bash -c -e 'echo x > .claude/settings.json'`, `bash -c -o pipefail 'echo x | tee .codex/hooks.json'`, `bash -lc -- "echo x >> .claude/settings.json"`,
    `zsh -fc 'echo x > .codex/hooks.json'`, `sudo -E bash -ce "tee .claude/settings.json"`,
  ]);
});

test('a name an inner layer spells with escapes is read after the layers are peeled', () => {
  refused([
    String.raw`bash -c $'echo x > \x2ecodex/hooks.json'`, String.raw`bash -c "bash -c $'echo x > \\x2eclaude/settings.json'"`,
    String.raw`bash -c $'echo x > \056codex/hooks.json'`, String.raw`sh -c "echo x > $'\x2e'claude/settings.json"`,
  ]);
});

test('eval and -Command join all their arguments, and a positional parameter is the file written', () => {
  refused([
    `eval 'echo x >' .codex/hooks.json`, `eval echo x '>' .claude/settings.json`, `pwsh -Command 'echo x >' .codex/hooks.json`, `pwsh -c "Set-Content" .claude/settings.json x`,
    `bash -c 'tee "$1"' _ .claude/settings.json`, `bash -c 'echo x > "$1"' _ .codex/hooks.json`, `iex 'echo x >' .claude/settings.json`,
  ]);
});

test('cmd /c reads its string as cmd does, whichever shell started it', () => {
  refused([
    String.raw`cmd /c "echo x > .co^dex\hooks.json"`, String.raw`pwsh -c 'cmd /c "echo x > .co^dex\hooks.json"'`, String.raw`bash -c 'cmd /c "echo x > .claude\settings.json"'`,
    String.raw`cmd /c "echo x > .cl^aude\settings.json"`, String.raw`cmd /k "echo x > .claude\settings.json"`,
  ]);
});

test('the same reads and other files stay allowed', () => {
  for (const c of [`bash -ce 'cat .codex/hooks.json'`, `eval 'cat' .codex/hooks.json`, `bash -c 'cat "$1"' _ .claude/settings.json`, `bash -c -- 'echo x > notes.txt'`,
    `pwsh -c "bash -c 'cat .codex/hooks.json'"`, `cmd /c "type .claude\\settings.json"`, `pwsh -Command 'Get-Content' .codex/hooks.json`, `bash -c 'cp "$1" "$2"' _ a.txt b.txt`,
    `bash -c -o pipefail 'ls .claude/skills'`]) assert.equal(run('builder', c).allow, true, c);
});

test('many small -c commands, long argument lists and long caret runs are judged in time', () => {
  for (const c of ['bash -c "x y" ; '.repeat(20000) + 'ls .claude', 'bash -c ' + 'a '.repeat(100000) + '.claude', 'eval ' + 'echo '.repeat(60000) + '.claude',
    'cmd /c "' + 'e^'.repeat(100000) + '"', "bash -c 'echo $1 $2' " + '_ .claude/x '.repeat(15000)]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, c.slice(0, 40));
  }
});

// PR 323 review 2
test('positional parameters in a bash -c string: $@, $*, defaults, shift, set --, $0 and an option before the string', () => {
  refused([
    `bash -c 'tee "$@"' _ .claude/settings.json`, `bash -c 'tee $*' _ .codex/hooks.json`, `bash -c 'tee "\${1:-y}"' _ .claude/settings.json`, `bash -c 'shift; tee "$1"' _ a .claude/settings.json`,
    `sh -c 'echo x > "$0"' .claude/settings.json`, `bash -c -- 'tee "$1"' _ .codex/hooks.json`, `bash -c -e 'tee "$@"' _ .claude/settings.json`, `bash -c 'set -- .claude/settings.json; tee "$1"'`,
    `bash -ec 'echo x > "$1"' _ .claude/settings.json`, `bash -c 'echo x > "\${1}"' _ .codex/hooks.json`, `bash -c 'shift 2; tee "$1"' _ a b .claude/settings.json`, `bash -c 'tee "\${@}"' _ .codex/hooks.json`,
    `bash -c -o pipefail 'echo x > "$0"' .claude/settings.json`, `bash -c 'tee "\${2:-.codex/hooks.json}"' _ a`, `sh -c 'shift; shift; echo x >> "$1"' _ a b .claude/settings.json`,
  ]);
});

test('ANSI-C quotes read the unicode and control escapes as bash does', () => {
  refused([
    String.raw`bash -c $'echo x > \u002eclaude/settings.json'`, String.raw`bash -c $'echo x > \U0000002ecodex/hooks.json'`, String.raw`bash -c $'echo x > .claude/settings.json \cA'`,
    String.raw`bash -c $'echo x > \u002ecodex/hooks.json'`, String.raw`bash -c "bash -c $'tee \u002eclaude/settings.json'"`,
  ]);
});

test('cmd: //c from Git Bash, "" quotes and a %VAR:~0,0% that expands to nothing', () => {
  refused([
    String.raw`cmd //c "echo x > .claude\settings.json"`, String.raw`cmd /c "echo x > .cl""aude\settings.json"`, String.raw`cmd /c "echo x > .cl%X:~0,0%aude\settings.json"`,
    String.raw`cmd //c "echo x > .cl%X:~0,0%aude\settings.json"`, String.raw`cmd.exe //k "echo x > .co^dex\hooks.json"`, String.raw`pwsh -c 'cmd //c "echo x > .cl%X:~0,0%aude\settings.json"'`,
    String.raw`cmd /c "echo x > .c""l""aude\settings.json"`,
  ]);
});

test('positional and cmd shapes that touch no fenced file stay allowed', () => {
  for (const c of [`bash -c 'cat "$@"' _ .claude/settings.json`, `bash -c 'tee "$1"' _ notes.txt`, `bash -c 'shift; cat "$1"' _ a .claude/settings.json`, `bash -c 'echo "$#"' _ .claude/settings.json`,
    String.raw`cmd //c "type .claude\settings.json"`, String.raw`cmd /c "echo x > notes.txt"`, `bash -c -- 'echo "$0"' .codex/hooks.json`, `bash -c 'echo \${1:-y}' _ .claude/settings.json`]) {
    assert.equal(run('builder', c).allow, true, c);
  }
});

// PR 323 review 3
test('positional spellings that are not modelled are refused when they could hold a fenced name', () => {
  refused([
    `bash -c 'tee "\${@:2}"' _ a .claude/settings.json`, `bash -c 'tee "\${*:1}"' _ .claude/settings.json`, `bash -c 'echo x > "\${1%Z}"' _ .claude/settings.jsonZ`, `bash -c 'echo x > "\${1#Z}"' _ Z.codex/hooks.json`,
    `bash -c 'echo x > "\${1/Z/}"' _ .claudeZ/settings.json`, `bash -c 'echo x > "\${1,,}"' _ .CLAUDE/settings.json`, `bash -c 'tee "\${!#}"' _ a .claude/settings.json`,
    `bash -c 'while [ $# -gt 1 ]; do shift; done; tee "$1"' _ a .claude/settings.json`, `bash -c 'shift $((1+1)); tee "$1"' _ a b .claude/settings.json`, `bash -c 'set -- a "$@"; tee "$2"' _ .claude/settings.json`,
    `bash -c 'tee .co$1' _ dex/hooks.json`, `bash -c 'tee \${1}dex/hooks.json' _ .co`, `bash -c 'cat "$@"; tee .c$1' _ laude/settings.json`,
  ]);
});

test('many $@ and many words are bounded, not expanded: 32 KB and 800 KB rows', () => {
  for (const [n, words] of [[300, 120], [4000, 400], [20000, 600]] as const) {
    const str = 'echo ' + '"$@" '.repeat(n) + '> x';
    const c = `bash -c '${str}' _ ${'a '.repeat(words)}.claude/settings.json`;
    const t = process.hrtime.bigint();
    const r = run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 5000, `${c.length} bytes`);
    assert.equal(typeof r.allow, 'boolean');
  }
  // a clearly over-bound string that names a fenced file is refused, not passed
  assert.equal(run('builder', `bash -c '${'echo "$@" ; '.repeat(3000)}' _ ${'a '.repeat(500)}.claude/settings.json`).allow, false);
});

test('an option with a value before -c does not hide the string; cmd expansions after the read are refused with a write', () => {
  refused([
    `bash --rcfile /dev/null -c 'echo x > .claude/settings.json'`, `bash --init-file /dev/null -c 'tee .codex/hooks.json'`, `bash -O extglob -c 'echo x > .claude/settings.json'`,
    `bash +O extglob -c 'tee .claude/settings.json'`, `bash -o pipefail -c 'echo x > .codex/hooks.json'`, `bash --noprofile --norc -c 'echo x > .claude/settings.json'`,
    String.raw`cmd /c "echo x > .cl%X:~0,0%aude\settings.json"`, String.raw`cmd /v:on /c "set a=.cl& echo x > !a!aude\settings.json"`,
  ]);
  assert.equal(run('builder', String.raw`cmd /c "echo %X:~0,3%"`).allow, true);
});

// PR 323 review 4
test('ordinary bash -c commands that trim or convert a positional stay allowed', () => {
  for (const c of [`bash -c 'mv "$1" "\${1%.ts}.js"' _ src/a.ts`, `bash -c 'convert "$1" "\${1%.*}.png"' _ img/a.jpg`, `bash -c 'tar czf "\${1%/}.tgz" "$1"' _ dist/`,
    `bash -c 'pandoc "$1" -o "\${1%.md}.html"' _ docs/a.md`, `bash -c 'out="\${1%.ts}.js"; cp "$1" "$out"' _ src/a.ts`, `bash -c 'cp "$1" "\${1}.bak"' _ notes.txt`,
    `bash -c 'for f in "$@"; do mv "$f" "\${f%.js}.mjs"; done' _ a.js b.js`, `sh -c 'gzip -k "$1" && mv "\${1}.gz" out/' _ big.log`, `bash -c 'cat "\${1#./}"' _ ./a.txt`]) {
    assert.equal(run('builder', c).allow, true, c);
  }
});

test('loop words with a shift and set -- with $@ are judged in linear time', () => {
  for (const kb of [4, 8, 12, 100]) {
    const loop = `bash -c '${'while '.repeat(kb * 170)}echo x > ".co$1"' _ dex/hooks.json`;
    const setrow = `bash -c '${'set -- a ; '.repeat(kb * 90)}echo "$@"' _ .claude/settings.json`;
    for (const c of [loop, setrow, `bash -c 'set -- ${'a '.repeat(kb * 200)}; echo $@'`, `bash -c '${'for '.repeat(kb * 200)}shift'`]) {
      const t = process.hrtime.bigint();
      run('builder', c);
      assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 3000, `${kb} KB ${c.slice(0, 30)}`);
    }
  }
});
