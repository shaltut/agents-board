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

test('#7529 1: a node or python file written and run through a computed path is judged as its own language', () => {
  assert.deepEqual(misjudged(computedAllowed, true), []);
});

test('#7529 1: a file a shell runs, or a runner the shell fills in, is still judged as shell', () => {
  assert.deepEqual(misjudged(computedRefused, false), []);
});
