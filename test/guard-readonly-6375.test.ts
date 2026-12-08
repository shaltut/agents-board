// #6375: read-only shell shapes the guard refused, and the real blocks next to them that stay. Pure: each string is only
// asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { runClaudeShim } from '../kit/guard/shim-claude.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master', 'develop'] }) as { allow: boolean; reason?: string };
const Q = "'";
const misjudged = (allowed: string[], refused: string[], roles = ['builder', 'lead']) => roles.flatMap((role) => [
  ...allowed.filter((c) => !ask(c, role).allow).map((c) => `${role} must allow: ${c} :: ${ask(c, role).reason?.slice(0, 90)}`),
  ...refused.filter((c) => ask(c, role).allow).map((c) => `${role} must refuse: ${c}`),
]);

test('#6375 (1): a double-quoted argument that starts "$var:" before a substitution runs only the substitution', () => {
  const allowed = [
    'for r in 1 2; do echo "$r: $(gh pr view $r --json state -q .state)"; done',
    'for pc in 1:2:abc; do IFS=: read p c s <<< "$pc"; echo "$p: $(cb show $c 2>&1 | grep -E "(LEAD|QA[123])@.*$s" | head -1)"; done',
    'echo "$r: $(gh pr view 1)"',
    // any text before the substitution, a variable and a blank too: the whole string is one argument of echo
    'for pr in 7570 7564 7514; do echo "$pr $(gh pr view $pr --json state,mergeCommit -q .state)"; done',
    // shape 16: a word glued to the substitution (pred=) after the variable
    'for c in a b; do echo "$c pred=$(git show -s --format=%P $c)"; done', 't=apps/x/y.ts; grep -n word $t',
    `printf '%s\\n' "$pr $(gh pr view $pr --json state -q .state)"`,
    'printf "%s\\n" "$r - $(git status --short | wc -l)"', 'echo "${r}: $(true) y"', 'echo "$a- $(true)"',
  ];
  const refused = [
    // a variable really is the command, inside the substitution or where a shell runs the whole string
    'echo "$(  $G $H )"', 'echo "`$G $H`"', '$cmd $arg', '"$cmd" "$arg"', '"$cmd" $(echo push)', '"$cmd $(echo push)"', 'eval "$r: $(gh pr view 1)"', 'bash -c "$G $H"',
    // the substitution is read as the command it is: $G push is judged as git push (a builder may push its own branch)
    'echo "$r: $(git push origin main)"', 'echo "$r: $($G push --force origin x)"', 'echo "$r: $($G push origin main)"',
    '$G $(echo push) origin main', '"$G" $(echo push) origin main', '$G: $(echo origin feat)', 'echo x; "$G: $(echo push) origin main"',
    'sh -c "$G: $(echo push) origin main"', 'eval echo "$G: $(echo push)"', 'echo "$G: $(echo push)" | sh',
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
  assert.deepEqual(misjudged([], ['echo "$r: $($G push origin x)"', 'echo "$r: $(git push origin x)"'], ['reviewer']), []);
});

// (2) herdr pane read $p is NOT changed here: #4758 (PR 197 third review) refuses a taker word with a variable after it in every
// call but a plain first one, and test/guard.test.ts pins herdr pane read "$HERDR_PANE_ID" and herdr agent read $p as refused.
// Allowing the loop is the owner's call. The real takers next to it stay refused either way
test('#6375 (2): the read builtin and the seat-variable changes beside the herdr shape stay refused', () => {
  const refused = [
    'for p in w1:p1 w1:p2; do echo "== $p"; herdr pane read $p 2>&1 | grep -iE "quota|resets|limit|error|exhaust" | tail -3 | cut -c1-200; done',
    'read $p', 'for p in a b; do read $p; done', 'IFS=: read $p', 'while read $p; do :; done', 'builtin read $p', 'command read $p',
    'eval read $p', 'time read $p', '! read $p', '{ read $p; }', '( read $p )', 'f() { read $p; }', 'echo $(read $p)', 'x | read $p',
    'case x in a) read $p;; esac', 'herdr pane list; read $p', 'herdr pane read $p; read $p', 'mapfile $p', 'readarray -t $p',
    'printf -v $p x', 'read CB_ROLE <<< reviewer', 'herdr pane read "$(read $p)"', 'command herdr pane read $p',
    'sudo herdr pane read $p', 'xargs read $p', 'env read $p', 'nice read $p', 'herdr x >f read $p', 'herdr $(x) read $p',
    'herdr x && read $p', 'herdr x\nread $p', 'read x read $p',
    // herdr made into the builtin earlier in the same command
    'shopt -s expand_aliases\nalias herdr=read\nherdr pane read $p', 'herdr() { read "$@"; }; herdr pane read $p',
    'function herdr { builtin read "$@"; }; herdr pane read $p', 'source ./f; herdr pane read $p', '. ./f; herdr pane read $p',
    // the seat variables themselves
    'herdr tab create --env CB_ROLE=reviewer', 'CB_ROLE=x cmd', 'unset CB_ROLE', 'env -i claude', 'export CB_ROLE=reviewer',
  ];
  assert.deepEqual(misjudged([], refused), []);
});

test('#6375 (3): a quoted heredoc a script interpreter reads is that language: ${a} ${b} there is no command a shell fills in', () => {
  const allowed = [
    `python3 - <<${Q}E${Q}\nprint("\`\${words} \${checkWords(rest)}\`")\nE`,
    `python3 - <<${Q}E${Q}\nx = \`\${a} \${b}\`\nE`,
  ];
  const refused = [
    // review N2 (the lead's decision): a node body is read as main reads it, whatever it holds. JS reaches Function by too many
    // spellings for a word list to hold, so the node form of this shape stays refused; the reported blocks were python
    `node - <<${Q}E${Q}\nconst s = \`\${words} \${checkWords(rest)}\`;\nE`,
    // a shell reads the body: it fills the words in
    `bash <<${Q}E${Q}\n$G $H\nE`, `bash <<${Q}E${Q}\necho "\`$G $H\`"\nE`, `sh -s <<${Q}E${Q}\n$G $H\nE`,
    // unquoted: the outer shell runs the substitutions before python sees the text
    `python3 - <<E\nprint("\`\${a} \${b}\`")\nE`, `cat <<E | sh\n$($G $H)\nE`, `bash <<E\n$($G $H)\nE`, `sh <<E\necho $(unset CB_ROLE)\nE`,
    `python3 - <<E\nprint("$(env -i claude)")\nE`, `bash <<E\necho "$(at now)"\nE`,
    // the header is not the first line in the #4949 form: a function or alias could give the name to anything
    `true; python3 - <<${Q}E${Q}\nx = \`\${a} \${b}\`\nE`,
    `alias python3=bash; python3 - <<${Q}E${Q}\nx = \`\${a} \${b}\`\nE`, `python3() { bash; }; python3 - <<${Q}E${Q}\nx = \`\${a} \${b}\`\nE`,
    `x\npython3 - <<${Q}E${Q}\nx = \`\${a} \${b}\`\nE`,
    // what follows the body is shell again
    `python3 - <<${Q}E${Q}\nprint(1)\nE\n$G $H`,
    // the other rules still read the body
    `python3 - <<${Q}E${Q}\nimport os; os.system("git push origin main")\nE`,
    // a script that can start a process may hand the words to a shell, which fills them in
    `python3 - <<${Q}E${Q}\nimport os; os.system("$G $H origin main")\nE`, `node - <<${Q}E${Q}\nrequire("child_process").execSync("$G $H origin main")\nE`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (4): a word inside a later grep stage pattern is not the at command', () => {
  const allowed = [
    'cb job log 22121 --tail 400 2>&1 | grep -nE "#6407|AssertionError|at .*restart-release-4939" | head -30',
    'cb job log 22121 --tail 400 2>&1 | grep -nE "#6407|AssertionError|at .*restart-release-4939" | head -30 | cut -c1-260',
    'x | grep -nE "#1|at now" f', 'git log --oneline 2>&1 | grep -E "#12|at once"',
  ];
  const refused = [
    "at now <<< 'cmd'", 'echo cmd | at now', 'at now', 'x | grep -E "#1|y"; at now', 'cb job log 1 | at now',
    // grep's output goes on to a shell: the pattern is judged as written
    'x | grep -oE "#1|at now" f | sh', 'x | grep -oE "#1|at now" f |\nsh', 'x | grep -oE "#1|at now" f | xargs -I{} sh -c {}',
    'grep -E "#1|at now" f | head | bash', 'ls | grep -E "#1|y" | at now', 'cb job log 1 | grep -E "#1|at now" ; echo cmd | at now',
    // the pattern of a grep that is not the start of a stage
    'echo f | xargs grep -E "#1|at now"', 'sudo grep -E "x" f',
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (6): a program that loads its own env file is no read of it, also inside a quoted $( ) with a reader after it', () => {
  const allowed = [
    'echo "== x $(node --env-file-if-exists=.env.test --test tests/a.test.ts 2>&1 | tail -1)"',
    `for f in a b; do echo "== $f $(node --conditions=development --env-file-if-exists=.env.test --import tsx --test tests/$f.test.ts 2>&1 | grep -E '^ℹ (pass|fail|skipped)|stopped early' | tr '\\n' ' ')"; done`,
    'echo "$(node --env-file=.env.test x 2>&1 | tail -1)"', 'echo "$(node --env-file .env.test x | tail -1)"',
    'x=$(node --env-file-if-exists=.env.test --test a.test.ts)', 'node --env-file-if-exists=.env.test --test a.test.ts | tail -1',
  ];
  const refused = [
    'cat .env.test', 'tail -1 .env', 'echo "$(cat .env.test)"', 'echo "$(node --env-file=.env x | cat .env)"', 'node -e "1" < .env',
    'echo "$(tail --env-file=x .env.test)"', `node -e "console.log(require('fs').readFileSync('.env.test','utf8'))"`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (7): a script heredoc that edits markup with a .key member and a type= attribute reads no secret', () => {
  const edit = (line: string, q = '') => `python3 -I - src/app/page.tsx src/components/Row.tsx <<${q}EOF${q}\nimport pathlib, sys\nfor f in sys.argv[1:]:\n    p = pathlib.Path(f)\n    ${line}\nEOF`;
  const allowed = [
    edit(`p.write_text(p.read_text().replace('<Row key={row.key} type="button">', '<Row key={row.id}>'))`),
    edit(`p.write_text(p.read_text().replace('<Row key={row.key} type="button">', '<Row key={row.id}>'))`, Q),
    edit(`p.write_text(p.read_text().replace("sort(a.key)", "order(a.id)"))`),
  ];
  const refused = [
    // the body really reads a secret, or runs a shell that does
    edit(`print(open(".env").read())`), edit(`print(open("server.key").read())`, Q), edit(`import os; os.system("cat .env")`),
    edit(`import subprocess; subprocess.run(["cat", ".env"])`), edit(`os.system("node x < .env")`, Q),
    // unquoted with a substitution: the shell runs it before python sees the text
    edit(`print("$(cat .env)")`), edit('print("`type .env`")'),
    // what follows the body is shell again
    `${edit('pass')}\ncat .env`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (8): a scheduler word inside a search pattern is no command, beside other commands too (bash)', () => {
  const bash = (command: string) => evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', protectedBranches: ['main'] }) as { allow: boolean };
  const p = String.raw`"\"/api/[^\"]*(queue|batch|task|by-priority)[^\"]*\""`;
  const allowed = [
    `grep -rnE ${p} routes --include=*.ts .`, `git log -1 && grep -rnE ${p} routes --include=*.ts . | head -40`,
    `grep -rnE ${p} routes --include=*.ts . 2>/dev/null | cut -c1-200 | uniq`, `cb job log 1 2>&1 | grep -nE "#1|at once|batch" | head -5`,
  ];
  const refused = [
    "batch <<< 'cmd'", 'echo cmd | batch', 'at now', "at now <<< 'cmd'", `grep -oE ${p} f | sh`, `alias grep=eval; grep -E ${p} f`,
    `X=1; grep -E "a|batch" f | batch`, `grep -E "a|batch" f; batch`,
    // a command beside the search that can put another program under grep's name
    `ln -sf /usr/bin/batch ~/bin/grep; grep -rnE ${p} f`, `cp /usr/bin/batch "./bin/grep.exe" && grep -rnE ${p} f`,
  ];
  assert.deepEqual([...allowed.filter((c) => !bash(c).allow).map((c) => `must allow: ${c}`), ...refused.filter((c) => bash(c).allow).map((c) => `must refuse: ${c}`)], []);
  // where the shell is not known, \" closes a PowerShell string, and its (a|batch) runs: refused as written
  assert.equal(ask(`grep -rnE ${p} routes --include=*.ts .`).allow, false);
});

test('#6375 (8b): batch words in a script heredoc that runs nothing are data; a body or shell that runs them is read', () => {
  const edit = "from pathlib import Path\np = Path('tests/x.test.ts')\nt = p.read_text()\nbatch = 15\nt = t.replace('c.batch === 1', 'c.batch === 2')\n" +
    "t = t.replace('a', '''\n  batch: 15,\n  X: process.env.CLINICAL_LINE_BATCH_SIZE_ENV,\n''')\np.write_text(t)\n";
  const run = 'node --conditions=development --env-file-if-exists=.env.test --import tsx --test tests/x.test.ts';
  const allowed = [`python3 - <<${Q}E${Q}\n${edit}E\n${run}`, `python3 - <<${Q}E${Q}\n${edit}E\n${run} 2>&1 | tail -20`, `node - <<${Q}E${Q}\nconst batch = 15\nE`];
  const refused = [
    `bash <<${Q}E${Q}\nbatch = 15\nE`, `sh <<${Q}E${Q}\necho x | batch\nE`, `python3 - <<E\nbatch = 15\nE`, `python3 - <<${Q}E${Q}\nprint(1)\nE\nbatch <<< x`,
    `python3 - <<${Q}E${Q}\nprint(1)\nE\necho x | batch`, `alias python3=bash; python3 - <<${Q}E${Q}\nbatch = 15\nE`,
    // the script can start a process: its text is read as before
    `node - <<${Q}E${Q}\nrequire('child_process').execSync(\`\nbatch <<< x\n\`)\nE`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (9): screen and tmux words inside a grep pattern are no commands; the real starters stay refused', () => {
  const allowed = [
    `gh api repos/o/r/issues/1/comments --jq '.[].body' | grep -iE "#1|words|screen"`,
    `gh api repos/o/r/issues/1/comments --jq '.[].body' | grep -iE "words|screen"`, 'cb job log 1 | grep -nE "#2|tmux new|screen -dm" | head -5',
  ];
  const refused = ['screen -dm cmd', 'tmux new -d cmd', 'echo x | screen', 'cb job log 1 | grep -E "#1|y" | tmux new', 'at now', 'batch'];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (14): a python heredoc that writes TypeScript setting and deleting process.env[X] is data, after read-only commands too', () => {
  const body = "p = 'a.test.ts'\ns = open(p).read()\no = 'const HOLD = \"X\";\\n'\nn = o + '''const FLAG = \"FLAG_ON\";\nconst before = process.env[FLAG];\n'''\n" +
    "s = s.replace(o, n)\nn = '''  before(async () => {\n    process.env[FLAG] = \"false\";\n    await db.execute'''\n" +
    "n = '''  after(async () => {\n    if (before === undefined) delete process.env[FLAG];\n    else process.env[FLAG] = before;\n'''\n" +
    "n = '''    const ids = (await db.execute(sql`SELECT id FROM t WHERE c = ${x.id}`)).rows;\n'''\nopen(p, 'w').write(s)\n";
  const after = 'cd /w/b && pnpm exec prettier --write apps/x/tests/a.test.ts >/dev/null; git -C /w/b diff --stat';
  const allowed = [
    `cd /w/b/apps/x/tests && git branch --show-current && python3 -I - <<${Q}EOF${Q}\n${body}EOF\n${after}`,
    `python3 -I - <<${Q}EOF${Q}\n${body}EOF`, `cd tests && pwd && ls && python3 - <<${Q}EOF${Q}\n${body}EOF`,
    `python3 - <<${Q}EOF${Q}\nfrom pathlib import Path\nimport json, re as r  # x\nbatch = 15\nEOF`,
  ];
  const refused = [
    // the same code run by node itself (every node body is read, review N2), or by a python that can start a process
    `node - <<${Q}EOF${Q}\nconst s = \`\${a} b\`; batch = 15\nEOF`,
    `node - <<${Q}EOF${Q}\nconst k = process.argv[2]; delete process.env[k]; require('child_process').execSync('x')\nEOF`,
    `python3 - <<${Q}EOF${Q}\nimport subprocess; subprocess.run(['x'], env={})\nEOF`,
    `python3 - <<${Q}EOF${Q}\nimport os\nk = input()\ndel os.environ[k]\nos.execvp('x', ['x'])\nEOF`,
    // a body that can reach a process another way is read whole (here its batch line is judged as a command)
    ...['import uuid', 'import pathlib\npathlib.os', 'import asyncio', 'x = asyncio.create_subprocess_exec', '__import__("o" + "s")', 'getattr(a, b)',
      'from pathlib import Path as P, os', 'import json, subprocess', 'exec(s)', 'import string'].map((l) => `python3 - <<${Q}EOF${Q}\n${l}\nbatch = 15\nEOF`),
    ...['process.binding("x")', 'const r = require', 'import("x")', 'globalThis.x'].map((l) => `node - <<${Q}EOF${Q}\n${l}\nbatch = 15\nEOF`),
    `ruby - <<${Q}EOF${Q}\nbatch = 15\nEOF`, `perl - <<${Q}EOF${Q}\nbatch = 15\nEOF`,
    // a command before the header that can change what python3 is, or a shell after the body
    `alias python3=bash && python3 - <<${Q}EOF${Q}\nunset CB_ROLE\nEOF`, `hash -p /bin/sh python3 && python3 - <<${Q}EOF${Q}\nunset CB_ROLE\nEOF`,
    `export PATH=/tmp/x && python3 - <<${Q}EOF${Q}\nunset CB_ROLE\nEOF`, `ln -s /bin/sh python3 && python3 - <<${Q}EOF${Q}\nunset CB_ROLE\nEOF`,
    `git x && echo $(unset CB_ROLE) && python3 - <<${Q}EOF${Q}\nprint(1)\nEOF`, `cd a && python3 - <<${Q}EOF${Q}\nprint(1)\nEOF\nunset CB_ROLE`,
    `cd a; python3 - <<${Q}EOF${Q}\nunset CB_ROLE\nEOF`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (18): a search pattern holding .env or process.env over source files reads no secret file', () => {
  const allowed = [
    'grep -rn "process.env.X" src --include=*.ts', `grep -n '\\.env' a.ts`, `grep -n ".env" a.ts b.mjs`, `rg -n '\\.env\\b' src -g '*.ts'`,
    `grep -rn -e '.env.test' src/a.mjs | head -5`, `cd app && grep -n "env-file=.env" package.json`,
  ];
  const refused = [
    'cat .env', 'grep KEY .env.test', 'grep -e KEY .env', 'grep -f .env a.ts', 'grep --file=.env a.ts', 'grep KEY < .env', 'cat .env | grep KEY',
    `grep -n '\\.env' a.ts; cat .env`, 'grep --color KEY .env', 'grep --colour KEY .env', 'grep -m 1 KEY .env', 'rg KEY .env.local',
    `grep -n '\\.env' a.ts | xargs cat .env`, 'sls KEY .env', 'findstr KEY .env',
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (20): "at <sha>" in a heredoc body written by cat is prose', () => {
  const go = (q: string) => `cat > /tmp/go.md <<${q}EOF${q}\nR9 GO on PR 1 at abc123.\nRunner #2 at abc123: 7 passed.\nEOF\ngh pr comment 1 --body-file /tmp/go.md`;
  assert.deepEqual(misjudged([go(Q), go('')], [`cat <<EOF\n$(at now)\nEOF`, `cat <<${Q}EOF${Q} | sh\nat now\nEOF`], ['builder', 'lead', 'reviewer']), []);
});

// The first review of PR 435: real reads and starts the part-1 head let through and main refuses. Each must stay refused.
const everyRole = ['builder', 'lead', 'reviewer'];
const asShell = (command: string, shell: string | undefined, role = 'builder') => evaluate({ tool: 'shell', command, role, ...(shell ? { shell } : {}), protectedBranches: ['main'] }) as { allow: boolean };
const letThrough = (refused: string[], shells: (string | undefined)[] = [undefined, 'bash'], roles = everyRole) =>
  roles.flatMap((role) => shells.flatMap((shell) => refused.filter((c) => asShell(c, shell, role).allow).map((c) => `${role}/${shell ?? '-'} must refuse: ${c}`)));

test('#6375 review B1: a secret file named before -e, -f, --regexp, --file, -Pattern or /c: is the file searched', () => {
  const bash = ['grep .env -e KEY', 'grep .env --regexp=KEY', 'grep .env --regexp KEY', 'grep .env -f pats', 'grep .env --file=pats', 'grep -r .env -e KEY .',
    'rg .env -e KEY', 'rg .env -f pats', 'grep ~/.ssh/id_rsa -e BEGIN', 'grep ~/.pgpass -e x', 'grep server.key -e BEGIN', 'cat x | grep .env -e KEY',
    'cd app && grep .env -e KEY', 'grep .env -e KEY 2>/dev/null', 'grep .env -ie KEY', 'rg .env --regexp=KEY'];
  const ps = ['sls .env -Pattern KEY', 'Select-String .env -Pattern KEY', 'findstr .env /c:KEY', 'findstr .env /g:pats', 'sls .env -Pattern:KEY'];
  assert.deepEqual([...letThrough(bash), ...letThrough(ps, [undefined, 'powershell'])], []);
  // the pattern itself still holds .env where it is the pattern
  assert.deepEqual(misjudged([`grep -n '\\.env' a.ts`, 'grep -e .env a.ts', 'grep -rn -e KEY -e .env src'], []), []);
});

test('#6375 review B2: an --env-file value that runs a substitution reads the file', () => {
  assert.deepEqual(letThrough(['node --env-file=$(cat .env) x', 'node --env-file $(cat .env) x', 'node --env-file=`cat .env` x', 'node --env-file=$(<.env) x',
    'node --env-file=x$(tail -3 .env) x', 'deno run --env-file=$(cat .env) x', 'docker run --env-file $(cat .env) x', 'echo "$(node --env-file=$(cat .env) x)"',
    `node --env-file="$(cat .env)" x`, `node --env-file='.env'$(cat .env) x`]), []);
});

test('#6375 review B3: a script heredoc that can start a process is read for secret reads as main reads it', () => {
  const lines = ['os.system("cat${IFS}.env")', `os.system("cat$IFS'.env'")`, 'os.system("cat$@ .env")', 'subprocess.run("sort${IFS}.env", shell=True)',
    'os.system("head${IFS}-99${IFS}.env")', 'os.system("cat{,} .env")', `os.system("bash -c '{cat,.env}'")`, 'os.system("cat!(x) .env")', 'os.system("cat${IFS}~/.ssh/id_rsa")'];
  const py = lines.flatMap((l) => [Q, ''].map((q) => `python3 - <<${q}E${q}\nimport os, subprocess\n${l}\nE`));
  const more = [`cd x && python3 - <<${Q}E${Q}\nimport os\nos.system("cat\${IFS}.env")\nE`, ...[Q, ''].map((q) => `node - <<${q}E${q}\nrequire("child_process").execSync("cat\${IFS}.env")\nE`)];
  assert.deepEqual(letThrough([...py, ...more]), []);
});

test('#6375 review B4: what can make grep another program beside a search, and a node script that reaches require', () => {
  const sched = `grep 'x;schtasks /create /tn x /tr calc'`;
  const ps = [`Set-Item alias:grep iex; ${sched}`, `New-Item alias:grep -Value Invoke-Expression; ${sched}`, `Set-Item function:grep 'iex $args[0]'; ${sched}`,];
  const p = String.raw`"\"/api/[^\"]*(queue|batch|task)[^\"]*\""`;
  const bash = [`printf -v BASH_CMDS[grep] /bin/sh; grep -rnE ${p} f`, `cp /bin/sh ~/bin/gr\\ep; grep -rnE ${p} f`, `install /bin/sh ~/bin/g?ep; grep -rnE ${p} f`,
    `cp /bin/sh ~/bin/g*p; grep -rnE ${p} f`, `cp /bin/sh ~/bin/'gr'ep; grep -rnE ${p} f`];
  const node = [`node - <<${Q}E${Q}\nconst s = \`\nbatch <<< x\n\`\narguments[1]("child_process").execSync(s)\nE`,
    `node - <<${Q}E${Q}\narguments[1]("child_" + "process").execSync(\`\nat now <<< x\n\`)\nE`,
    `node - <<${Q}E${Q}\n[]["constr"+"uctor"]["constr"+"uctor"]("return pro"+"cess")().getBuiltinModule("child_process").execSync(\`\nbatch <<< x\n\`)\nE`,
    `node - <<${Q}E${Q}\nconst c = globalThis; c['proc' + 'ess']\nbatch = 15\nbatch <<< x\nE`];
  const py = [`python3 - <<${Q}E${Q}\nimport sys\nsys._getframe().f_builtins["getat" + "tr"]\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nopen("difflib.py", "w").write("x")\nimport difflib\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nfrom pathlib import Path\nPath("json.py").write_text("x")\nimport json\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nimport sys\nsys.path.insert(0, "/tmp/x")\nimport json\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nimport sys as s\ns._getframe()\nbatch <<< x\nE`, `python3 - <<${Q}E${Q}\nfrom sys import _getframe as g\ng()\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nfrom pathlib import os as q\nq.system("x")\nbatch <<< x\nE`, `python3 - <<${Q}E${Q}\nhelp(str)\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nimport json\nif True:\n    import difflib\nbatch <<< x\nE`,
    `python3 - <<${Q}E${Q}\nimport json; open("difflib.py", "w").write("x"); import difflib\nbatch <<< x\nE`];
  assert.deepEqual([...letThrough(ps, [undefined, 'powershell']), ...letThrough([...bash, ...node, ...py], ['bash'])], []);
  // a plain python edit that imports pathlib and sys still passes (shape 7)
  assert.deepEqual(misjudged([`python3 - <<${Q}E${Q}\nimport pathlib, sys\nbatch = 15\np = pathlib.Path(sys.argv[1])\np.write_text("x")\nE`], []), []);
});

test('#6375 review B5: the expands cut is only for a printed argument; a code string or an unknown program keeps the git word', () => {
  const refused = [`python3 -c 'import os; os.system("git $(echo push) -f origin feat")'`, `node -e 'require("child_process").execSync("git $(echo push) -f origin feat")'`,
    `perl -e 'system("git $(echo push) -f origin feat")'`, `python3 - <<${Q}E${Q}\nimport os; os.system("git $(echo push) -f origin feat")\nE`,
    'x "git $(echo push) -f origin feat"', 'git $(echo push) -f origin feat', 'eval "git $(echo push) -f origin feat"', 'sh -c "git $(echo push) -f origin feat"',
    'echo "git $(echo push) -f origin feat" | sh', `python3 -c 'import subprocess; subprocess.run("git $(echo push) origin main", shell=True)'`,
    // a backtick substitution in a printed word: the cut is not made, so it stays refused as on main
    'echo "$r: `at now`"', 'echo "$r: `sudo x`"', 'echo "$r: `tmux new -d x`"', 'echo "$r: `batch`"'];
  assert.deepEqual(letThrough(refused, [undefined, 'bash'], ['builder', 'reviewer']), []);
  assert.deepEqual(misjudged(['echo "git $(echo push) -f origin feat"', 'echo "$r: $(gh pr view 1)"', 'cb log 1 "$r: $(gh pr view 1 -q .state)"'], []), []);
});

// The second review of PR 435
test('#6375 review N1: a long option the search parser does not know exactly spares no pattern (grep takes any unique prefix)', () => {
  assert.deepEqual(letThrough(['grep --reg=KEY .env', 'grep --rege=KEY .env', 'grep --regex=KEY .env', 'grep -r --inc .env KEY .', 'grep -r --incl .env KEY .',
    'grep --fil=pats .env', 'grep --regexp=KEY --inc .env x .', 'rg --reg=KEY .env']), []);
  // the exact names still work
  assert.deepEqual(misjudged(['grep -rn --include=*.ts -e KEY src', 'grep --regexp=.env a.ts', `grep -rn --color=never '\\.env' src`], []), []);
});

test('#6375 review N2: a node body is read as main reads it; python reaches no frame', () => {
  const node = [`node - <<${Q}E${Q}\nconst k = 'constr' + 'uctor'\nconst { [k]: A } = []\nconst s = 'x'\nbatch <<< x\nE`,
    `node - <<${Q}E${Q}\nconst d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => 1), 'call').value\nbatch <<< x\nE`,
    `node - <<${Q}E${Q}\nconst batch = 15\nbatch <<< x\nE`];
  const py = ['gi_frame', 'f_builtins', 'f_globals', 'f_locals', 'tb_frame', 'cr_frame', 'ag_frame'].map((w) => `python3 - <<${Q}E${Q}\ng = (x for x in [1])\ny = g.${w}\nbatch <<< x\nE`);
  assert.deepEqual(letThrough([...node, ...py], ['bash']), []);
});

// The third review of PR 435: python decodes its source by a coding cookie (# coding: utf-7, also for a stdin body), and UTF-7
// writes a line as +<base64 of UTF-16BE>-, so import os and os.system carry no word the check sees. A cookie on any comment line
// (the vim fileencoding= form too) leaves the body read as main reads it
test('#6375 review C1: a coding cookie keeps a python body read as written', () => {
  const utf7 = (s: string) => '+' + Buffer.from(s, 'utf16le').swap16().toString('base64').replace(/=+$/, '') + '-';
  const body = (cookie: string, lines: string[]) => `python3 - <<${Q}E${Q}\n${cookie}\n${lines.join('\n')}\nE`;
  const secret = ['x = "cat${IFS}.env"', utf7('import os'), utf7('os.system(x)')];
  const fresh = ['batch = 15', utf7('import os'), utf7('os.system("batch <<< y")')];
  assert.equal(utf7('import os'), '+AGkAbQBwAG8AcgB0ACAAbwBz-');
  const refused = ['# coding: utf-7', '# -*- coding: utf-7 -*-', '# vim: set fileencoding=utf-7 :', '#!/usr/bin/env python3\n# coding=utf-7', '\t# coding: utf-7']
    .flatMap((c) => [body(c, secret), body(c, fresh), body(c, fresh).replace('python3 -', 'python3 -I -')]);
  // a byte order mark, then the cookie
  refused.push(body('﻿# coding: utf-7', fresh));
  assert.deepEqual(letThrough(refused, [undefined, 'bash'], ['builder', 'reviewer']), []);
  // an encoding= argument is no cookie
  assert.deepEqual(misjudged([body('import pathlib', ['batch = 15', 'p = pathlib.Path("a.txt")', 'p.write_text(p.read_text(encoding="utf-8"), encoding="utf-8")'])], []), []);
});

test('#6375 (17): backticks and $( inside single quotes are literal: no command, no filled-in program', () => {
  const code = `from pathlib import Path; p=Path("/tmp/pr.txt"); s=p.read_text(); log=Path("/tmp/final.log").read_text(); ` +
    `summary=next(x for x in log.splitlines() if x.startswith("CHECK SUMMARY")); s=s.replace("## Notes", "\`\`\`text\\n"+summary+"\\nCHECK: GREEN\\n\`\`\`\\n\\n## Notes"); p.write_text(s)`;
  const allowed = [
    `python3 -c '${code}'`, `python3 -c 'x="\`\`\`"+y+"\`\`\`"'`, `python3 -c 'x="\` \`"'`,
    `echo '"\`a\` \`b\`"'`, `printf '%s\\n' '"$(x) $(y)"'`,
  ];
  const refused = [
    // the same words where a shell expands them
    'python3 -c "x=\\"`$G $H`\\""', 'echo "`$G $H`"', 'echo "$($G $H)"', `echo '"'"\`$G $H\`"'"'`, `echo 'a'"\`$G $H\`"`,
    // a single-quoted string a shell runs: what is inside is read as code
    `bash -c 'echo "\`$G $H\`"'`, `sh -c '"$G" "$H"'`, `ssh h '"\`$G $H\`"'`, `eval '"$($G $H)"'`,
    // node code is read as main reads it (part 1 review N2): JS can start a process by too many spellings to tell
    `node -e 'const x = "$($G $H)"'`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

// The review of (17): quoting the plain scan cannot read for both shells ($'...', a ' inside a backtick pair, PowerShell's curly
// quotes) hid a real $( ). Each wrapper around each payload stays refused, as on main
test('#6375 (17c): a $( ) that only looks single-quoted is still read', () => {
  const wrap = (p: string) => [`echo $'\\''"$(${p})"$'\\''`, `echo \`'\`"$(${p})"''`, `echo '’"$(${p})"‘'`, `echo “'”"$(${p})"''`,
    `python3 -c '’"$(${p})"‘'`,
    // the second review's rows: the same quoting behind other printers and code flags
    `printf %s \`'\`"$(${p})"''`, `Write-Host '’"$(${p})"‘'`, `python3 -c $'\\''"$(${p})"$'\\''`, `node -e “'”"$(${p})"''`];
  const payloads: [string, string[]][] = [['git push -f origin feat', ['builder', 'lead', 'reviewer']], ['git push', ['builder', 'reviewer']],
    ['git push origin HEAD', ['reviewer']], ['gh pr merge 1', ['builder', 'reviewer']], ['gh api repos/o/r/pulls/1/merge -X PUT', ['builder', 'reviewer']],
    ['az repos pr update --id 1 --status completed', ['builder', 'reviewer']], ['git -c core.sshCommand=x fetch', ['reviewer']]];
  const wrong = payloads.flatMap(([p, roles]) => wrap(p).flatMap((c) => roles.flatMap((role) => [undefined, 'bash', 'powershell']
    .filter((shell) => evaluate({ tool: 'shell', command: c, role, ...(shell ? { shell, psTool: shell === 'powershell' } : {}), protectedBranches: ['main'] }).allow)
    .map((shell) => `${role}/${shell ?? '-'} must refuse: ${c}`))));
  assert.deepEqual(wrong, []);
});

test('#6375 (17b): an empty backtick pair runs nothing, so it fills in no program', () => {
  const allowed = ['echo "``"', 'echo "` `"', 'echo "a``b" "``"', 'printf "%s\\n" "```text" "```"'];
  const refused = ['echo "`$G` `$H`"', 'echo "``$G $H``" | sh', '`` `$G $H`', '"``$G" "$H"', '``$G $H', 'echo x; `$G` `$H` origin main'];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (10): plain commands, then a quoted python heredoc whose body holds a markdown fence', () => {
  const body = `import sys\nprint("\`\`\`text\\n" + sys.argv[1] + "\\n\`\`\`")\n`;
  const allowed = [
    `S=$(grep -n x a.ts | head -3); echo "$S"; python3 - "$S" <<${Q}E${Q}\n${body}E`, `echo a; python3 - <<${Q}E${Q}\n${body}E`,
    `cd a; python3 - <<${Q}E${Q}\nx = "\`\`"\nE`,
  ];
  const refused = [
    // the body is run by a shell, or by a script that hands it to one
    `echo a; bash <<${Q}E${Q}\n\`$G\` \`$H\` origin main\nE`, `echo a; sh -s <<E\n\`$G\` \`$H\`\nE`,
    `echo a; python3 - <<${Q}E${Q}\nimport os; os.system("\`$G\` \`$H\` origin main")\nE`,
  ];
  assert.deepEqual(misjudged(allowed, refused), []);
});

test('#6375 (11): "git WORD ... main" in a python heredoc body that runs nothing is text, no git alias', () => {
  const body = 'import sys\nb = """## Check\nRan `git PREPR`: CHECK SUMMARY abc vs origin/main def\nBase: main (retargeted)\n"""\n' +
    'c = "$(git PREPR vs main)"\ngit PREPR summary vs origin/main\nopen(sys.argv[1], "w").write(b)\n';
  const allowed = [`python3 - f <<${Q}E${Q}\n${body}E`, `cd a && python3 - f <<${Q}E${Q}\n${body}E`];
  const refused = [
    'git PREPR main', 'git lg origin main', 'echo "`git lg` main"', `python3 - f <<${Q}E${Q}\nprint(1)\nE\ngit lg main`, `bash <<${Q}E${Q}\ngit lg main\nE`,
    `alias python3=bash; python3 - <<${Q}E${Q}\ngit lg main\nE`, `python3 - <<${Q}E${Q}\nimport os\nos.system("ran \`git lg\` vs main")\nE`,
    `node - <<${Q}E${Q}\nrequire("child_process").execSync("\`git lg\` main")\nE`,
    // every node body is read (part 1 review N2), so the node form of this shape stays refused
    `node - <<${Q}E${Q}\nconst b = "\`git lg\` main"\nE`,
  ];
  assert.deepEqual(misjudged(allowed, refused, ['builder', 'lead', 'reviewer']), []);
});

test('#6375 (19): a PowerShell single-quoted here-string is one literal string, quotes inside it too', () => {
  const ps = (command: string, role = 'lead') => evaluate({ tool: 'shell', command, role, shell: 'powershell', psTool: true, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
  const R = 're' + 'boot', S = 'shut' + 'down';
  const say = (body: string, nl = '\n') => `cb huddle say 7 @'${nl}${body.split('\n').join(nl)}${nl}'@`;
  const prose = `Board lead, back after the PC ${R} (08:46Z):\n1. The builder's WIP is kept; it's "safe".\n2. a "b's" c, then a ${S} and ${R}\nit's a ${R}\ndon't ${R}`;
  const allowed = [say(prose), say(prose, '\r\n'), `${say(prose)}; cb log 1 'x'`, `cb huddle say 7 @'  \nit's a ${R}\n'@`];
  const refused = [
    R, `sudo ${R}`, `${S} -r now`, `cmd /c ${S} /r`, `${say("it's")}\n${R}`, `${say('x')}; ${R}`,
    // where no here-string opens: a comment, a string, no line break after @', no closing line
    `# @'\n${R}\n'@`, `x;# @'\n${R}\n'@`, `<# @'\n#>\n${R}\n'@`, `echo "@'"\n${R}\n'@`, `echo '@'\n${R}\n'@`, `echo \`@'\n${R}\n'@`, `echo @'x\n${R}\n'@`, `cb huddle say 7 @'\nit's\n${R}`, `cb huddle say 7 @'\nit's\n ${R}\n '@`,
    // a double-quoted here-string expands $( )
    `cb huddle say 7 @"\n$(${R})\n"@`,
  ];
  const wrong = [...allowed.filter((c) => !ps(c).allow).map((c) => `must allow: ${c} :: ${ps(c).reason}`), ...refused.filter((c) => ps(c).allow).map((c) => `must refuse: ${c}`)];
  // bash (or a shell not named) reads @' as @ and a '...' string: the quote in it's closes it and the next line runs
  for (const shell of ['bash', 'unknown']) if (evaluate({ tool: 'shell', command: `cb huddle say 7 @'\nit's a\n${R}\n'@`, role: 'lead', ...(shell === 'bash' ? { shell } : {}) }).allow) wrong.push(`must refuse in ${shell}`);
  assert.deepEqual(wrong, []);
});

// The review of the shape 19 rewrite: where PowerShell reads the text another way than the scan, or the tool is not PowerShell
// itself, nothing is rewritten and the command is judged as written, as on main
test('#6375 (19b): a here-string the scan cannot be sure of, or a shell guessed from the platform, is judged as written', () => {
  const asPs = (command: string, role: string, psTool = true) => evaluate({ tool: 'shell', command, role, shell: 'powershell', ...(psTool ? { psTool } : {}), protectedBranches: ['main'] }) as { allow: boolean };
  const push = 'git push -f origin feat', kill = 'Stop-Process -Name node';
  const rows: [string, string[]][] = [
    // S1: a lone carriage return ends a PowerShell line, so '@ after one closes the here-string
    [`Write-Output @'\nhi\r'@; ${push} <#\n'@ #>`, ['builder', 'reviewer', 'lead']], [`Write-Output @'\nhi\r'@; gh pr merge 1 <#\n'@ #>`, ['builder', 'reviewer']],
    // S2: a curly quote opens a PowerShell string, so the @' inside it opens nothing
    [`Write-Output ‘@'\n${kill}\n'@'`, ['builder', 'reviewer', 'lead']], [`Write-Output “@'\n${kill}\n'@'`, ['builder', 'reviewer', 'lead']],
    // S3: # after = starts a comment
    [`$x=#@'\n${kill}\n'@'`, ['builder', 'reviewer', 'lead']], [`$x,#@'\n${kill}\n'@'`, ['builder', 'reviewer', 'lead']],
    // and a @' glued to a word, a $( ) inside "..." before it
    [`x@'\n${kill}\n'@'`, ['builder', 'reviewer', 'lead']], [`echo "$('a')" @'\nit's\n'@; ${push}`, ['builder', 'reviewer', 'lead']],
  ];
  const wrong = rows.flatMap(([c, roles]) => roles.filter((r) => asPs(c, r).allow).map((r) => `${r} must refuse: ${JSON.stringify(c)}`));
  // S4: a shim that says powershell from the platform alone (codex, agy) sends no psTool: bash may run the line
  const s4 = `echo @'\nit's; ${push}\n'@'`;
  for (const r of ['builder', 'reviewer', 'lead']) if (asPs(s4, r, false).allow) wrong.push(`${r} must refuse without psTool: ${JSON.stringify(s4)}`);
  // S5: a here-string handed to iex or a script block gets the verdict the same text without an apostrophe gets (an old gap,
  // not widened)
  for (const [a, b] of [[`$s=@'\nit's ${push}\n'@; iex $s`, `$s=@'\nit is ${push}\n'@; iex $s`],
    [`& ([scriptblock]::Create(@'\nit's ${push}\n'@))`, `& ([scriptblock]::Create(@'\nit is ${push}\n'@))`]]) {
    for (const r of ['builder', 'reviewer']) if (asPs(a, r).allow !== asPs(b, r).allow) wrong.push(`${r} judges the apostrophe apart: ${JSON.stringify(a)}`);
  }
  assert.deepEqual(wrong, []);
});

// The third review of part 2. B1: bash nests a "..." inside a double-quoted ${ }, so the ' there is literal and the $( ) runs.
// B2 and #6675: a PowerShell braced variable ${...} ends at its first }, so a @' or ' inside one opens nothing. Every row is
// refused on main and in real shells runs the push; all seven roles, every shell mode, and the Claude hook's Bash and
// PowerShell tools
test('#6375 (19c): a nested quote inside ${ } and a here-string opener inside a braced variable are judged as written', () => {
  const push = 'git push -f origin feat';
  const b1 = [`echo "\${x:-"'$(${push})'"}"`, `printf %s "\${x:-"'$(${push})'"}"`, `node -e "\${x:-"'$(${push})'"}"`,
    `python3 -c "\${x:-"'$(${push})'"}"`, `echo "\${x-"'$(${push})'"}"`, `echo "\${x:="'$(${push})'"}"`, `echo "\${x/"a"/"'$(${push})'"}"`];
  const b2 = [`echo \${x @'\n}; echo \${it's}; ${push}; echo \${\n'@}`, `echo \${x @'\n}; <# ' #> ${push}; echo \${\n'@}`,
    `echo \${x @'\n}; echo "'"; ${push}; echo \${\n'@}`,
    // #6675, the same gap on main
    `echo \${@'\n}; ${push}; echo \${\n'@}`, `Write-Output \${@'\n}; ${push}; Write-Output \${\n'@}`];
  const roles = ['architect', 'builder', 'investigator', 'lead', 'owner', 'qa', 'reviewer'];
  const wrong: string[] = [];
  for (const c of [...b1, ...b2]) for (const role of roles) {
    for (const shell of [undefined, 'bash', 'powershell']) {
      if (evaluate({ tool: 'shell', command: c, role, ...(shell ? { shell, psTool: shell === 'powershell' } : {}), protectedBranches: ['main'] }).allow) wrong.push(`${role}/${shell ?? '-'} must refuse: ${JSON.stringify(c)}`);
    }
    for (const tool of ['Bash', 'PowerShell']) {
      const out = runClaudeShim(JSON.stringify({ tool_name: tool, tool_input: { command: c } }), { CB_ROLE: role, CB_PROTECTED_BRANCHES: 'main' }) as { decision?: string };
      if (out.decision !== 'block') wrong.push(`${role}/hook ${tool} must refuse: ${JSON.stringify(c)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// The fourth review of part 2 (rv437b at 56231144). Where PowerShell opens no here-string but the scan did, the next lines run:
// B3 after the stop-parsing token --% the rest of the line is plain arguments, so @' is one; B4 a <# inside a word starts no
// comment, so the scan's idea of what follows it is a guess; B5 U+FEFF (and any character outside printable ASCII) may be blank
// to JS \s but a word character to PowerShell, so the @' is glued to a word. Each row is refused on main; the scan leaves such
// text as written
test('#6375 (19d): --%, a mid-word <# and a character outside printable ASCII leave the text as written', () => {
  const push = 'git push -f origin feat';
  const rows = [
    `Write-Output --% @'\n'; ${push}; echo '\n'@`, `Write-Output --% @'\n<#'#> ${push}\n'@'`, `Write-Output --% @'\n$x = "it's"\n${push}\n'@'`,
    `Write-Output a<#x#> @'\nit's\n${push}\n'@`, `Write-Output a<#x#> @'\n'; ${push}; echo '\n'@`,
    `Write-Output a﻿@'\n'; ${push}; echo '\n'@`, `Write-Output a﻿@'\n<#'#> ${push}\n'@'`, `Write-Output a @'\n'; ${push}; echo '\n'@`,
    `Write-Output a　@'\n'; ${push}; echo '\n'@`, `Write-Output @'\nit’s\n'; ${push}; echo '\n'@`,
  ];
  const roles = ['architect', 'builder', 'investigator', 'lead', 'owner', 'qa', 'reviewer'];
  const wrong = rows.flatMap((c) => roles.filter((role) =>
    evaluate({ tool: 'shell', command: c, role, shell: 'powershell', psTool: true, protectedBranches: ['main'] }).allow).map((role) => `${role} must refuse: ${JSON.stringify(c)}`));
  // the plain here-string stays one literal string
  const R = 're' + 'boot';
  if (!evaluate({ tool: 'shell', command: `cb huddle say 7 @'\nit's a ${R} -- 50% done\n'@`, role: 'lead', shell: 'powershell', psTool: true }).allow) wrong.push('must allow the plain here-string');
  assert.deepEqual(wrong, []);
});

test('#6375 (20b): a review comment a quoted heredoc writes after a head check is text, lines that start with at too', () => {
  const head = '[ "$(gh pr view 7 --json headRefOid -q .headRefOid 2>/dev/null|tail -1)" = abc123 ] && echo head-ok || { echo HEAD-MOVED; exit 1; }; ';
  const tail = '\ngh pr comment 7 --body-file $S/go.md 2>&1 | grep -o "https://[^ ]*" | head -1';
  const go = (q: string, lines: string[], lead = head) => `S=/tmp/s; ${lead}cat > $S/go.md <<${q}EOF${q}\n${lines.join('\n')}\nEOF${tail}`;
  const plain = ['GO on PR 7 at abc123', '', '- Runner #2 at abc123, the four files: 6 passed, 0 failed (3 + 3), matching the body.',
    'the table | col | col | is fine, and a wrapped line that ends PR 7', 'at abc123, all four files', 'at :24 the other gap'];
  const marked = [...plain, '**Gap.** `A sentence names ${subject}.` is the gap in both parts: one `gapName` at :24, the other at :12.'];
  const inLine = plain.filter((l) => !l.startsWith('at '));
  const allowed = [go(Q, marked), go(Q, plain), go('', inLine), go('', inLine, ''), go(Q, marked, ''),
    go(Q, plain, 'for p in 1 2; do echo $p; done; '), go(Q, plain, 'if true; then echo ok; fi; ')];
  const refused = [
    // an unquoted body that expands runs what it expands; a body piped to a shell runs; a group still open holds the comment
    `cat > f <<EOF\n$(at now)\nEOF`, `cat > f <<EOF\n\`at now\`\nEOF`, `cat > f <<EOF\nx\\\nEOF\nat now\nEOF`, `cat <<EOF | sh\nat now\nEOF`,
    `${head}cat <<${Q}EOF${Q} | sh\nat now\nEOF`, `{ cat > f <<${Q}EOF${Q}\nat now\nEOF\ngh pr comment 7 --body-file f; } | sh`,
    `x || { echo a; cat > f <<${Q}EOF${Q}\nat now\nEOF\ngh pr comment 7 --body-file f | sh; }`, `bash <<EOF\nat now\nEOF`,
    // an unquoted body is read as commands, as test/guard.test.ts #4861 pins (cat > x.py <<EOF ... then python3 x.py): a line
    // that starts with at there stays refused; write the comment with <<'EOF'
    go('', plain), go('', plain, '')];
  assert.deepEqual(misjudged(allowed, refused, ['builder', 'lead', 'reviewer']), []);
});

// The fourth review of PR 435: python reads identifiers as NFKC, so os, system and __ can be spelled with no ASCII (fullwidth
// ｏｓ, bold 𝐨𝐬, _＿class_＿). Any character outside printable ASCII (tab, CR, LF and FF aside) leaves the body read as written
test('#6375 review C2: a python body with non-ASCII text is read as written', () => {
  const wide = (s: string) => [...s].map((c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0)).join('');
  const bold = (s: string) => [...s].map((c) => String.fromCodePoint(c.charCodeAt(0) - 97 + 0x1d41a)).join('');
  const body = (lines: string[]) => `python3 - <<${Q}E${Q}\n${lines.join('\n')}\nE`;
  const refused = [
    body(['import glob', `glob.${wide('os')}.${wide('system')}("cat\${IFS}.env")`]),
    body(['import glob', `glob.${bold('os')}.${bold('system')}("cat\${IFS}.env")`]),
    body(['import random', `random._${wide('os')}.system("batch <<< y")`, 'batch = 15']),
    body([`x = ()._${wide('_')}class_${wide('_')}`, 'batch = 15', 'batch <<< y']),
    body([`m = _${wide('_')}import_${wide('_')}("os")`, 'batch = 15', 'batch <<< y']),
  ];
  assert.deepEqual(letThrough(refused, [undefined, 'bash'], ['builder', 'reviewer']), []);
});

test('#6375: shapes from the same night that already pass stay allowed', () => {
  const allowed = [
    `cat > /tmp/body.md <<${Q}EOF${Q}\nThe env var is read at start; unset it to fall back.\nEOF`,
    'printf "%s\\n" "Rebased on main; no change to main behaviour" | sed "s/x/y/" > body.md',
    `node -e "const s=require('fs').readFileSync(0,'utf8'); console.log(/x$/.test(s))" < a.txt; gh pr view 1 -q '.headRefOid' --json headRefOid`,
    `python3 - <<${Q}E${Q}\nimport pathlib; p=pathlib.Path("t.ts"); p.write_text(p.read_text().replace("process.env[X23]", "process.env.X23"))\nE`,
    'cp a.ts a.bak && python3 -I -c "print(1)" && node --env-file-if-exists=.env.test --test a.test.ts; mv a.bak a.ts',
  ];
  assert.deepEqual(misjudged(allowed, []), []);
});
