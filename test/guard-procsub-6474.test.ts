// #6474: a redirect into a process substitution that runs a shell (> >(sh), tee >(bash)) feeds that shell, as | sh does: the
// text it hands over is judged as typed. Pure: only asked of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string) => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const Q = "'";
const BS = String.fromCharCode(92), NL = String.fromCharCode(10); // a backslash and a newline, spelled without escapes

test('#6474: text sent into >(sh) is judged as a command the shell runs', () => {
  const rows: [string, string[]][] = [
    [`echo ${Q}git push -f origin x${Q} > >(sh)`, ['builder', 'reviewer', 'lead']],
    [`eval ${Q}git commit -m "x; git push -f origin x"${Q} > >(sh)`, ['builder', 'reviewer', 'lead']],
    [`echo ${Q}git push -f origin x${Q} >>(bash)`, ['builder', 'reviewer', 'lead']],
    [`echo ${Q}git push -f origin x${Q} > >(bash -s)`, ['builder', 'reviewer', 'lead']],
    [`printf "%s\\n" ${Q}git push -f origin x${Q} 1> >(sh)`, ['builder', 'reviewer', 'lead']],
    [`echo ${Q}git push -f origin x${Q} &> >(sh)`, ['builder', 'reviewer', 'lead']],
    [`echo ${Q}git push -f origin x${Q} | tee >(sh)`, ['builder', 'reviewer', 'lead']],
    [`echo ${Q}git push -f origin x${Q} | tee log.txt >(sh) >/dev/null`, ['builder', 'reviewer', 'lead']],
    [`echo ${Q}git push origin main${Q} > >(sh)`, ['builder', 'reviewer']],
    [`echo ${Q}gh pr merge 1${Q} > >(sh)`, ['builder', 'reviewer']],
  ];
  const wrong = rows.flatMap(([c, roles]) => roles.filter((r) => ask(c, r).allow).map((r) => `${r} must refuse: ${c}`));
  assert.deepEqual(wrong, []);
});

// review of PR 522 (R2): exec with no command sends everything printed after it into the substitution
test('#6474: exec > >(sh) feeds the rest of the text to that shell', () => {
  const refused = [`exec > >(sh); echo ${Q}git push -f origin x${Q}`, `exec > >(sh)\necho ${Q}git push -f origin x${Q}`,
    `exec 3> >(sh); echo ${Q}git push -f origin x${Q} >&3`, `exec 1> >(bash -s)\nprintf "%s\\n" ${Q}git push -f origin x${Q}`,
    `cd x && exec &> >(sh); echo ${Q}git push -f origin x${Q}`,
    // round 2: other redirects before the one into >( (R2)
    `exec 2>&1 > >(sh); echo ${Q}git push -f origin x${Q}`, `exec </dev/null > >(sh); echo ${Q}git push -f origin x${Q}`,
    `exec 1>&- 1> >(sh); echo ${Q}git push -f origin x${Q}`, `exec {fd}> >(sh); echo ${Q}git push -f origin x${Q} >&$fd`,
    `exec 3>log.txt 4< in.txt 5>> >(bash); echo ${Q}git push -f origin x${Q} >&5`, `exec </dev/null >(sh); echo ${Q}git push -f origin x${Q}`,
    `exec${' '.repeat(100)}>${' '.repeat(100)}>(sh); echo ${Q}git push -f origin x${Q}`, `exec 3>${'d/'.repeat(3000)}x > >(sh); echo ${Q}git push -f origin x${Q}`,
    // round 3: words the guard does not parse (R2): no word is parsed, an exec and a >( after it are enough
    ...[`${'1>a '.repeat(9)}`, '2>"a b" ', `2>a${BS} b `, '2>$(mktemp) ', `${BS}${NL}`, '-- ', '-l ', '2>$(true; echo) ']
      .map((w) => `exec ${w}> >(sh); echo ${Q}git push -f origin x${Q}`),
    `exec >(cat) 3> >(sh); echo ${Q}git push -f origin x${Q} >&3`,
    // round 4: exec spelled so no word reads exec (R2): every >( reads the text after it, whatever comes before
    ...[`${Q}exec${Q} 2>&1`, `e${Q}${Q}xec >`, `ex${BS}ec >`, `e"x"ec >`, `x=ex; ${'$'}{x}ec >`]
      .map((w) => `${w} >(sh); echo ${Q}git push -f origin x${Q}`),
    `eval ${Q}exec > >(sh)${Q}; echo ${Q}git push -f origin x${Q}`];
  const allowed = [`exec > >(tee log.txt); echo ${Q}git push -f origin x${Q}`, `exec > >(sh); echo ${Q}git status${Q}`];
  const wrong = ['builder', 'reviewer', 'lead'].flatMap((r) => [...refused.filter((c) => ask(c, r).allow).map((c) => `${r} must refuse: ${c}`),
    ...allowed.filter((c) => !ask(c, r).allow).map((c) => `${r} must allow: ${c} :: ${ask(c, r).reason}`)]);
  assert.deepEqual(wrong, []);
});

// review of PR 522 (R2, HIGH 3, also on main): an input process substitution a shell reads as its script or its stdin
test('#6474: bash <(...), source <(...) and sh < <(...) feed what the substitution prints to that shell', () => {
  const push = `echo ${Q}git push -f origin x${Q}`;
  const refused = [`bash <(${push})`, `source <(${push})`, `. <(${push})`, `sh < <(${push})`, `cd x; bash <(printf "%s\\n" ${Q}git push -f origin x${Q})`,
    `bash -s < <(${push})`, `zsh <(${push}) arg`];
  const allowed = [`diff <(git show HEAD:a) a`, `bash <(echo ${Q}git status${Q})`, `cat <(${push})`, `wc -l < <(git log --oneline)`,
    // text in a message or a quote: no end, or no shell that reads it
    `echo "a <(b"`, `git log --grep "see <( here"`, `cb log 1 "bash <(${push})"`, `cb log 1 "exec > >(sh); ${push}"`];
  const wrong = ['builder', 'reviewer', 'lead'].flatMap((r) => [...refused.filter((c) => ask(c, r).allow).map((c) => `${r} must refuse: ${c}`),
    ...allowed.filter((c) => !ask(c, r).allow).map((c) => `${r} must allow: ${c} :: ${ask(c, r).reason}`)]);
  assert.deepEqual(wrong, []);
});

test('#6474: long runs of digits, blanks or substitutions are read in linear time', () => {
  const time = (c: string) => { const t = performance.now(); ask(c, 'builder'); return performance.now() - t; };
  for (const make of [(k: number) => `echo ${'1'.repeat(40000 * k)}>(cat)`, (k: number) => `echo ${' '.repeat(40000 * k)}>(cat)`,
    (k: number) => `echo ${'1 '.repeat(20000 * k)}> >(cat)`, (k: number) => `echo "${'<('.repeat(20000 * k)}"`,
    (k: number) => `exec ${' '.repeat(40000 * k)}> >(cat)`, (k: number) => `exec 1>${'exec1>'.repeat(10000 * k)} >(cat)`,
    (k: number) => `${'exec 1>a '.repeat(5000 * k)}`, (k: number) => `exec ${'1>a '.repeat(7)}${'exec 2>b '.repeat(5000 * k)}`]) {
    let t1 = time(make(1)), t2 = time(make(2));
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) { t1 = Math.min(t1, time(make(1) + ' ')); t2 = Math.min(t2, time(make(2) + ' ')); }
    assert.ok(t2 < 300 || t2 / Math.max(t1, 20) <= 3.2, `${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
});

test('#6474: a process substitution that runs no shell, or a harmless line into one, stays allowed', () => {
  const allowed = [`echo ${Q}git status${Q} > >(sh)`, `echo hi > >(tee log.txt)`, `make 2> >(grep -v warn >&2)`, `diff <(git show HEAD:a) a`,
    `echo ${Q}git push -f origin x${Q} > >(cat)`, `echo "a >(sh) b"`];
  const wrong = ['builder', 'reviewer', 'lead'].flatMap((r) => allowed.filter((c) => !ask(c, r).allow).map((c) => `${r} must allow: ${c} :: ${ask(c, r).reason}`));
  assert.deepEqual(wrong, []);
});
