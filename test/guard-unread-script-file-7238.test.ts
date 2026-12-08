// #7238 (split from #7230, the lead's ruling): bash, sh, source and . given a variable as the script file run a script the guard never read.
// For a role that cannot merge it is refused, unless the SAME line binds the variable to a literal path (f=x.sh; bash $f: the file is then
// read as #4852 reads one) or to the words of a for loop over literal words or globs (for f in tests/*.sh; do bash "$f"; done: #4852's pinned
// rows). A variable the line fills at run time (read, $(...), $1, a loop over $FILES or "$@", printf -v) or does not bind at all is unread.
// The lead merges, so the rule does not apply to that role; a hand-started session (no role) keeps the dangerous-command rules only.
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Opts = { role?: string | null; shell?: string; freshShell?: boolean; readScript?: (p: string) => string | null };
const ask = (command: string, { role = 'builder', shell = 'bash', freshShell = false, readScript }: Opts = {}) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, readScript, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const NO_MERGE = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', undefined] as const;
const merge = 'gh pr ' + 'merge 5';

// every spelling that runs a script by a variable the line does not bind to a literal
const UNREAD = [
  'bash "$f"', 'bash $f', 'sh "$f"', 'sh $f', 'zsh "$f"', 'dash $f', 'ksh "$f"', 'bash "${f}"', 'sh ${f}', 'bash -x "$f"', 'bash -e $f arg', 'bash -eu -o pipefail "$f"', 'bash "$f" > out.log', 'bash "$f" 2>&1',
  'source "$f"', 'source $f', '. "$f"', '. $f', 'source "${f}"', 'source "$f" arg', 'builtin source "$f"',
  'exec bash "$f"', 'nohup bash "$f"', 'time bash $f', 'cd x && bash "$f"', 'true; bash "$f"', 'echo hi | bash "$f"', 'X=1 bash "$f"', '{ bash "$f"; }', '(bash "$f")', 'if true; then bash "$f"; fi',
  'bash "$1"', 'bash "$@"', 'bash "$DIR/run.sh"', 'bash "$f.sh"', 'source "$BASE/lib/$f.sh"', 'bash "${DIR}/run.sh"', 'sh "$(pwd)/x.sh"', 'bash "$(cat name)"', 'bash `cat name`',
  // bound at run time
  'read f; bash "$f"', 'read -r f; bash "$f"', 'f=$(ls x*); bash "$f"', 'f=`ls x*`; bash "$f"', 'f=$1; bash "$f"', 'f=$X; bash "$f"', 'f="$X/x.sh"; bash "$f"', 'f=x.sh; f=$y; bash "$f"', 'f=x.sh; read f; bash $f',
  'printf -v f "%s" x.sh; bash "$f"', 'mapfile f < list; bash "${f[0]}"', 'while read f; do bash "$f"; done < list',
  'for f in $(ls); do bash "$f"; done', 'for f in $FILES; do bash "$f"; done', 'for f in "$@"; do bash "$f"; done', 'for f in `ls`; do sh $f; done', 'for f in tests/*.sh $EXTRA; do bash "$f"; done', 'for f in $(ls); do source "$f"; done',
  'f=x.sh; for f in $(ls); do bash $f; done', 'select f in $(ls); do bash "$f"; done',
  // used before it is bound, or a name the line binds is not the one run
  'bash "$f"; f=x.sh', 'f=x.sh; bash "$g"', 'for f in tests/*.sh; do bash "$g"; done', 'g=$f; bash "$g"',
  // a prefix assignment is not set where the command's own words are expanded: $f is still the environment's
  'f=x.sh bash "$f"',
  // a fresh shell has no variable the line did not set: the environment's path is a script the guard never read
  'source "$HOME/.nvm/nvm.sh"', 'source "$VENV/bin/activate"', 'bash "$SCRIPTS/x.sh"', 'bash "$PWD/x.sh"',
];
const ENVIRONMENT = new Set(UNREAD.slice(-4));

test('#7238: a script given by a variable the line does not bind to a literal is refused for a role that cannot merge', () => {
  const open: string[] = [];
  for (const c of UNREAD) for (const role of NO_MERGE) for (const shell of SHELLS) for (const freshShell of [false, true]) {
    if (ENVIRONMENT.has(c) && freshShell) continue; // (its own test below)
    if (ask(c, { role, shell, freshShell })) open.push(`${role}/${shell ?? 'unnamed'}/fresh=${freshShell}: ${c}`);
  }
  assert.deepEqual(open, []);
});

test('#7238: ... and an environment variable as the path is unread in a fresh shell too (the ruling: refuse unless the line binds it)', () => {
  const open: string[] = [];
  for (const c of ENVIRONMENT) for (const role of NO_MERGE) for (const shell of SHELLS) if (ask(c, { role, shell, freshShell: true })) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

// a variable the line binds to a literal, or a loop over literal words or globs: #4852's pinned rows stay allowed
const BOUND = [
  'for f in tests/*.sh; do bash "$f" > "$f.out"; done', 'for f in tests/*.sh; do sh $f; done', 'for f in *.sh; do source "$f"; done', 'for f in a.sh b.sh; do bash "$f"; done', 'for f in ./a.sh "b c.sh"; do bash "$f"; done',
  'for f in tests/*.sh; do bash "$f" > "$f.out"; done; echo done', 'for f in tests/*/run.sh; do . "$f"; done', "for f in 'a b.sh'; do bash \"$f\"; done",
  'f=x.sh; bash $f', 'f=x.sh; bash $f > out.log', 'f=./x.sh; source "$f"', 'f="x.sh"; bash "$f"', "f='x.sh'; sh $f", 'f=x.sh; . $f', 'f=x.sh\nbash "$f"', 'export f=x.sh; bash "$f"',
  'd=tests; f=$d/x.sh; bash "$f"', 'd=tests; bash "$d/x.sh"', 'f=x.sh; bash "$f" "$f"', 'f=a.sh; g=b.sh; bash $f; sh $g',
];
// not a script run: the variable is an argument, the text is a message, or the shell only checks
const NOT_A_RUN = [
  'bash ./build.sh "$TARGET"', 'bash x.sh $f', 'bash script.sh "$1"', 'source .venv/bin/activate', '. ./env.sh', 'source ~/.bashrc', 'bash -c "echo hi"', 'sh -c "echo $f"', 'bash --version', 'echo "bash $f"', 'echo bash "$f"',
  'bash -n "$f"', 'sh -n $f', 'cat "$f"', 'ls "$f" > bash', 'git commit -m "run bash $f"', 'grep -r "source $f" .', "cat > f.md <<'EOF'\nbash \"$f\"\nsource $f\nEOF", "gh pr comment 5 --body-file - <<'EOF'\nrun bash \"$f\"\nEOF",
  'bashful "$f"', 'xbash "$f"', 'mybash $f', 'ssh h bash', 'echo $f | wc -c', 'cd "$f" && ls', 'test -f "$f" && echo ok',
];

test('#7238: a variable the line binds to a literal, or a loop over literals, stays allowed (#4852 rows)', () => {
  const shut: string[] = [];
  for (const c of BOUND) for (const role of NO_MERGE) for (const shell of SHELLS) for (const freshShell of [false, true]) {
    if (!ask(c, { role, shell, freshShell })) shut.push(`${role}/${shell ?? 'unnamed'}/fresh=${freshShell}: ${c}`);
  }
  assert.deepEqual(shut, []);
});

test('#7238: text that names the shape and a variable that is only an argument stay allowed', () => {
  const shut: string[] = [];
  for (const c of NOT_A_RUN) for (const role of NO_MERGE) for (const shell of SHELLS) if (!ask(c, { role, shell })) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});

test('#7238: the lead, who merges, and a hand-started session keep the shapes the others lose', () => {
  const shut: string[] = [];
  for (const c of UNREAD.slice(0, 40)) {
    if (!ask(c, { role: 'lead' })) shut.push(`lead: ${c}`);
    if (!ask(c, { role: null })) shut.push(`no role: ${c}`);
  }
  assert.deepEqual(shut, []);
});

test('#7238: where the literal is known the file is read as #4852 reads one: a missing file, or text that merges, is refused', () => {
  const readScript = (p: string) => (p.endsWith('ok.sh') ? 'echo hi\n' : p.endsWith('bad.sh') ? `${merge}\n` : null);
  const open: string[] = [];
  for (const c of ['f=nonexist.sh; bash $f', 'f=./nonexist.sh; source "$f"', 'f=bad.sh; bash "$f"', 'f=bad.sh; . "$f"', 'd=lib; f=$d/bad.sh; sh "$f"', "f='bad.sh'; bash $f"]) {
    for (const role of NO_MERGE) if (ask(c, { role, readScript })) open.push(`${role}: ${c}`);
  }
  for (const c of ['f=ok.sh; bash $f', 'f=./ok.sh; source "$f"', 'f=ok.sh; sh "$f" > out.log', 'f=nonexist.sh; bash -n $f']) {
    for (const role of NO_MERGE) if (!ask(c, { role, readScript })) open.push(`must allow ${role}: ${c}`);
  }
  assert.deepEqual(open, []);
});

test('#7238: a long line of loops and assignments is judged in linear time', () => {
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(`${'f=x.sh; '.repeat(n)}${'for g in a b; do bash "$g"; done; '.repeat(n)}bash "$f"`);
    ask(`${'bash "$f"; '.repeat(n)}`);
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(50); // (warm)
  const base = Math.min(time(400), time(400)), double = Math.min(time(800), time(800));
  assert.ok(double < Math.max(base * 4, 300), `400 -> ${base.toFixed(0)} ms, 800 -> ${double.toFixed(0)} ms`);
});
