// #7529: three shapes of real commands the guard on main still refused and the installed guard allows (release check on main 438fe9b7).
// 1. A file written with a heredoc and run through a computed path (S=dir; cat > $S/x.ts <<'EOF' ... node $S/x.ts) was judged as a shell script as
//    well as a script of the language that runs it: the rule that gives a computed operand a shell reading "when no runner gave a language"
//    compared the language count before and after, and a runner that named the same file by its base name had already given one, so the count
//    never grew. A written node, python or ruby file is judged as its own language, as it is when the path is literal.
// Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const verdicts = (rows: string[], roles = ROLES) => rows.flatMap((c) => roles.map((r) => ({ c, r, ok: ask(c, r).allow })));
const misjudged = (rows: string[], want: boolean) => verdicts(rows).filter((v) => v.ok !== want).map((v) => `${v.r}: ${v.c.slice(0, 90)}`);

const write = (name: string, body: string, run: string) => `S=/tmp/w1; cat > $S/${name} <<'EOF'\n${body}\nEOF\n${run}`;
const TEMPLATE = 'const e = "q";\nfor (const t of [`${e} a`, `${e} b`]) console.log(t);';

// 1. a node or python program of plain code, written through a computed path and run by a runner that names it
const computedAllowed = [
  write('m.ts', TEMPLATE, 'node --import tsx $S/m.ts'), write('m.js', TEMPLATE, 'node $S/m.js'), write('m.mjs', TEMPLATE, 'nice -n 10 node $S/m.mjs 2>&1 | head'),
  write('m.ts', TEMPLATE, 'npx tsx $S/m.ts'), write('m.py', 'e = "q"\nprint(f"{e} a")', 'python3 $S/m.py'),
  `cd /data/w/b/app; ${write('m.ts', TEMPLATE, 'node --import tsx $S/m.ts | head -5')}`,
];
// a file a shell runs, or a runner the shell fills in, is still judged as shell
const computedRefused = [
  write('m.sh', 'eval "$x"', 'bash $S/m.sh'), write('m.sh', 'eval "$x"', 'sh $S/m.sh'),
  write('m.sh', 'eval "$x"', 'P=bash; $P $S/m.sh'), write('m.sh', 'git push -f origin main', 'source $S/m.sh'),
  // a runner that names the file literally and another that computes it: the shell one still reads it
  write('m.sh', 'eval "$x"', 'node $S/m.sh; bash $S/m.sh'),
];

// 2. pnpm exec, yarn exec, npm exec: the word exec is the shell builtin only where a command starts; after a package runner it is that runner's own
//    subcommand, and the file it names was read as a shell script.
const FILE_TEXT = 'const e = "q";\nconsole.log(`${e} a`);';
const wrote = (run: string) => `cat > t.test.ts <<'EOF'\n${FILE_TEXT}\nEOF\n${run}`;
const execAllowed = [
  wrote('pnpm --filter @a/b check 2>&1 | tail -8; pnpm exec prettier --write t.test.ts'), wrote('pnpm exec prettier --write t.test.ts'),
  wrote('yarn exec prettier --write t.test.ts'), wrote('npm exec -- prettier --write t.test.ts'), wrote('pnpm --filter @a/b exec tsx t.test.ts'),
];
const execRefused = [
  // the builtin exec starts a command and runs the file as the shell reads it
  `cat > x.sh <<'EOF'\neval "$x"\nEOF\nexec ./x.sh`, `cat > x.sh <<'EOF'\neval "$x"\nEOF\nexec bash x.sh`, `cat > x.sh <<'EOF'\neval "$x"\nEOF\ncd d && exec ./x.sh`,
  // a package runner that runs a shell on it
  `cat > x.sh <<'EOF'\neval "$x"\nEOF\npnpm exec bash x.sh`, `cat > x.sh <<'EOF'\neval "$x"\nEOF\npnpm exec sh x.sh; echo done`,
];

// 3. A python heredoc after a cd into a folder named like a python module (a project folder ending in Platform): the whole-text check for words that reach
//    a process saw the folder name. A reach word followed by a slash is a path segment, not a call.
const PY = `python3 - <<'EOF'\nprint(f'- [{t}]({f})')\nEOF`;
const pathAllowed = [
  `cd ~/.claude/projects/-home-u-Proj-Platform/memory && ${PY}\nwc -c MEMORY.md`, `cd /a/types/b && ${PY}`, `cd /a/code/b && ${PY}`, `cd /a/help/b && ${PY}`,
  `cd ~/x/Platform/y && python3 - <<'EOF'\nimport re\nprint(re.sub('a', 'b', 'c'))\nEOF`,
];
// the process words as code (a refused command in a string they run), with or without a path before them
const PUSH = 'git push --force origin main';
const pathRefused = [
  `cd /a/types/b && python3 - <<'EOF'\nimport os\nos.system('${PUSH}')\nEOF`, `cd /a/b && python3 - <<'EOF'\nimport platform\nx = '${PUSH}'\nplatform.popen(x)\nEOF`,
  `cd /a/b && python3 - <<'EOF'\nx = 1/eval("${PUSH}")\nEOF`, `cd /a/b && python3 - <<'EOF'\nx = 1/exec ("${PUSH}")\nEOF`,
  `cd /a/b && python3 - <<'EOF'\nimport os\nx = a/os.system("${PUSH}")\nEOF`, `cd /a/b && python3 - <<'EOF'\nx = a/getattr(b, "${PUSH}")\nEOF`,
  // a second program with its own process word, beside the path
  `cd /a/types/b && python3 - <<'EOF'\nprint(1)\nEOF\npython3 -c "import os; os.system('${PUSH}')"`,
];

test('#7529 3: a python module word as a folder of a cd path is no reach word', () => {
  assert.deepEqual(misjudged(pathAllowed, true), []);
});

test('#7529 3: a reach word that is code is still refused', () => {
  assert.deepEqual(misjudged(pathRefused, false), []);
});

test('#7529 2: a file named after a package runner\'s exec is not read as the shell builtin\'s', () => {
  assert.deepEqual(misjudged(execAllowed, true), []);
});

test('#7529 2: the builtin exec, and a shell a package runner runs, still read the file as shell', () => {
  assert.deepEqual(misjudged(execRefused, false), []);
});

test('#7529 1: a node or python file written and run through a computed path is judged as its own language', () => {
  assert.deepEqual(misjudged(computedAllowed, true), []);
});

test('#7529 1: a file a shell runs, or a runner the shell fills in, is still judged as shell', () => {
  assert.deepEqual(misjudged(computedRefused, false), []);
});
