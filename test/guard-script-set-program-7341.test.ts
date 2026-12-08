// #7341: since #7149 a script's text is held to the lead-only rules, and in that reading a line whose program is a variable was a
// possible cb merge-green --go even when the script sets that variable once, to a literal, before it runs it (T="node --test", then
// nice $T "$1" in a function), and so was a package runner's option value the shell fills in (pnpm --filter "$1" "$2"). Both
// stopped another squad's pre-PR script. A variable the script sets once, at its top level, to a literal, before any use, is now read
// as that literal for those rules, and a runner's value option takes its value. Pure: every script is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';
import { machineBudget, sized, withinBudgetOrGrowth } from './guard-timing.ts';

const ask = (script: string, role = 'builder') => (evaluate({ tool: 'shell', command: 'bash x.sh', role, shell: 'bash', protectedBranches: ['main'],
  readScript: () => `${script}\n` } as never) as { allow: boolean }).allow;
const MG = 'merge-' + 'green';
const M = 'gh pr ' + ['mer', 'ge'].join('') + ' 5';

test('#7341: a program the script sets once to a literal, and a runner option value, are read so', () => {
  const shut: string[] = [];
  for (const s of [
    // the card's rows
    'T="node --test"\n$T a.test.ts', 'T="node --test"\nrun() { $T "$1"; }\nrun a.test.ts', 'T="node --test"\nrun() { nice -n 19 $T "$1"; }\nrun a.test.ts',
    'T=node\n$T a.js', 'T="node --test"\nrun() { local dir=$1 list=$2; (cd "$dir" && nice $T $list > out.log 2>&1); }\nrun apps/x "a.test.ts b.test.ts"',
    // the second line of the pre-PR script: the filter's value and the script name are filled in
    'check() { nice -n 19 pnpm --filter "$1" "$2" > out.log 2>&1; }\ncheck apps/x check', 'pnpm -F "$1" "$2"', 'pnpm --dir "$1" "$2"',
    // a comment with a quote above them (the script's header: # what the lead's kit runs)
    `# what the lead's kit runs\nT="node --test"\nrun() { nice $T "$1" > out.log 2>&1; }\nf() { grep -E '^ok' out.log; }`,
  ]) if (!ask(s)) shut.push(s);
  assert.deepEqual(shut, []);
});

test('#7341: a program the script does not set once, at its top level, to a literal, before its use is refused as before', () => {
  const open: string[] = [];
  for (const s of [
    // the card's must-stay-refused rows (several were allowed on main as script text: refused now)
    `T="gh pr"\n$T merge 5`, 'T=gh\n$T pr merge 5', `T=cb\n$T ${MG} --go`, `T="cb ${MG}"\n$T --go`, `T='cb ${MG}'\n$T --go`, 'T="g""h"\n$T pr merge 5',
    'T=gh\n"$T" pr merge 5', `$T ${MG} --go`, '$T "$1" "$2"',
    // (set twice, T="node --test" then T="gh pr", then $T merge 5, is allowed as script text on main and stays so: the lead's
    // ruling, a separate card)
    // set where it may not hold when the line runs: under if, && or ||, in a subshell, for one command only, in a function, in quotes
    `if false; then T=node; fi\n$T "$1" "$2"`, `false && T=node\n$T "$1" "$2"`, `(T=node)\n$T "$1" "$2"`, `T=node true\n$T "$1" "$2"`,
    `f() {\nT=node\n}\nf\n$T "$1" "$2"`, `X="\nT=node\n"\n$T "$1" "$2"`, `cat > y <<EOF\nT=node\nEOF\n$T "$1" "$2"`,
    // or changed after, or read before
    `T=node\n. ./other.sh\n$T "$1" "$2"`, `T=node\nsource other.sh\n$T "$1" "$2"`, `T=node\neval "$X"\n$T "$1" "$2"`, `T=node\nread T\n$T "$1" "$2"`,
    `T=node\nprintf -v T %s cb\n$T "$1" "$2"`, `T=node\ndeclare -n r=T\n$T "$1" "$2"`, `T=node\nunset T\n$T "$1" "$2"`, `T=node\nT+=x\n$T "$1" "$2"`,
    `T=node\n: \${T:=cb}\n$T "$1" "$2"`, `run() { $T "$1" "$2"; }\nT=node\nrun`, `$T "$1" "$2"\nT=node`, `T=$X\n$T "$1" "$2"`, `T=\`echo cb\`\n$T "$1" "$2"`,
    // a value option before a runner's command does not hide the command
    `pnpm --filter "$1" exec cb ${MG} --go`, `pnpm --filter x "$1" ${MG} --go`, `pnpm --filter "$1" "$2" ${MG} --go`, `nice "$1" "$2" --go`,
    `f() { "$1" "$2" --go; }`, `f() { "$1" "$2" "$3"; }`, `f() { $1 $2; }`,
    // a quote in a comment hides no command, and a # that is no comment blanks nothing
    `# the lead's kit\n${M}`, `echo x # it's\n${M}`, `# it's\nT=gh\n$T pr merge 5`, `x='a # b'; ${M}`, `echo "a # it's"; ${M}`,
  ]) if (ask(s)) open.push(s);
  assert.deepEqual(open, []);
});

test('#7341: a script named from the home folder after a cd is read from the home folder', () => {
  // the reader answers only for the home path, as the hook's reader finds no file at the cd folder joined with ~/
  const run = (command: string, body: string) => (evaluate({ tool: 'shell', command, role: 'builder', shell: 'bash', protectedBranches: ['main'],
    readScript: (p: string) => (p === '~/w/x.sh' ? `${body}\n` : null) } as never) as { allow: boolean }).allow;
  assert.equal(run('cd /tmp && bash ~/w/x.sh', 'echo hi'), true);
  assert.equal(run('cd sub; bash ~/w/x.sh', 'echo hi'), true);
  assert.equal(run('cd /tmp && bash ~/w/x.sh', M), false);
  assert.equal(run('cd /tmp && bash ./x.sh', 'echo hi'), false); // a relative path after a cd is still read from the cd folder
});

test('#7341: a literal that holds a merge is refused, and the lead still may', () => {
  assert.equal(ask(`T="${M.slice(0, 5)}"\n$T ${M.slice(6)}`), false);
  assert.equal(ask(`T="node --test"\n$T a.test.ts`, 'lead'), true);
});

test('#7341: a script of many sets, uses and blocks is read in linear time', () => {
  // each unit: a set, a function that runs it, a case with a pattern, a comment with a quote (200 KB against 50 KB)
  const unit = (k: number) => `V${k}="node --test"\nf${k}() { nice $V${k} "$1" > out.log 2>&1; }\ncase "$x" in a) f${k} t;; esac\n# the lead's ${k}\n`;
  const script = (kb: number) => { let s = ''; for (let k = 0; s.length < kb * 1000; k++) s += unit(k); return s; };
  const run = (text: string) => sized((again: number) => evaluate({ tool: 'shell', command: 'bash x.sh' + ' '.repeat(again), role: 'builder', shell: 'bash',
    protectedBranches: ['main'], readScript: () => text } as never), text);
  withinBudgetOrGrowth('#7341 script sets and uses', run(script(200)), run(script(50)), machineBudget());
});

test('#7341: a long run of option and value pairs is read in linear time', () => {
  // the walk back to a package runner over -x value pairs: guard-codex's #4865 row has none to find; a runner's own option repeated
  // has its value filled in at every step
  for (const [name, pair] of [['-and', ' -and $_'], ['--filter', ' --filter "$1"']]) {
    const run = (n: number) => { const c = 'x' + pair.repeat(n);
      return sized((again: number) => evaluate({ tool: 'shell', command: c + ' '.repeat(again), role: 'builder', shell: 'bash', protectedBranches: ['main'] } as never), c); };
    withinBudgetOrGrowth(`#7341 ${name} pairs`, run(24000), run(6000), machineBudget());
  }
});
