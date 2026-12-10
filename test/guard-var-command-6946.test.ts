// #6946: bash runs a whole command held in a variable: a bare $s in command position splits into words and runs them, and bash -c
// "$s" or a source of its echo runs the text as a script. The text is judged as typed when the command sets the variable to one
// plain string; a shell -c or a source of a variable whose text the command does not hold is refused for a role seat. Pure: every
// string is only asked of the guard, none is run.
import { test } from 'node:test';
import { slowGrowth } from './guard-timing.ts';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

type Verdict = { allow: boolean; reason?: string };
// freshShell: the shim says every tool call starts a new shell (claude, codex, opencode, pi), so a command-position variable the line
// never binds is the seat's own environment. Without it (agy, an unknown caller) such a variable is unread
const ask = (command: string, role: string, shell?: string, freshShell = true) =>
  evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main', 'master'] } as never) as Verdict;
const Q = "'";
const PUSH = 'git push -f origin feat';
const MERGE = 'gh pr merge 5';
const SHELLS = ['bash', undefined];
const ROLES = ['builder', 'reviewer', 'lead'];

test('#7075: quotes in the body are literal until the exact terminator', () => {
  const command = 'cat > note.txt <<E"OF"\nE"OF"\nDocumentation: unset CB_ROLE\nEOF';
  const result = ask(command, 'builder', 'bash');
  assert.equal(result.allow, true, result.reason);
});

test('#5317: a partial delimiter match does not establish a literal note', () => {
  const command = 'cat > note.txt <<"E"OF\nDocumentation: unset CB_ROLE\nE';
  assert.equal(ask(command, 'builder', 'bash').allow, false);
});

test('#5317: a command word assigned from a quoted cat heredoc is unread', () => {
  const command = "x=$(cat <<'EOF'\nprintf\nEOF\n)\n$x";
  assert.equal(ask(command, 'builder', 'bash').allow, false);
});

for (const opener of ['<<"E"OF', '<<E"OF"', '<<\\EOF', "<<-'EOF'"]) {
  test(`#5317: ${opener} keeps the note body as data`, () => {
    const tab = opener.startsWith('<<-') ? '\t' : '';
    const command = `cat > note.txt ${opener}\n${tab}Documentation: unset CB_ROLE\n${tab}EOF`;
    const result = ask(command, 'builder', 'bash');
    assert.equal(result.allow, true, result.reason);
  });
}

// R2's rows (PR 548 review) and their spellings: the text is set in the command, so it is judged as typed
const set = (v: string) => `s=${Q}${v}${Q}`;
const KNOWN = [
  `${set(PUSH)}; $s`, `${set(PUSH)}; "$s"`, `${set(PUSH)}; \${s}`, `${set(PUSH)}\n$s`,
  `${set(PUSH)} && $s`, `cd x; ${set(PUSH)}; $s --no-verify`, `s="${PUSH}"; $s`,
  `${set(PUSH)}; bash -c "$s"`, `${set(PUSH)}; sh -c "$s"`, `${set(PUSH)}; bash -c $s`, `${set(PUSH)}; bash -lc "$s"`,
  `${set(PUSH)}; source <(echo "$s")`, `${set(PUSH)}; . <(echo "$s")`, `${set(PUSH)}; source <(printf '%s\\n' "$s")`,
  `${set(PUSH)}; echo "$s" | bash`, `${set(PUSH)}; bash <<< "$s"`,
  // #5317: a seat-variable change held in a variable, or printed into a sourced process substitution
  `x="unset CB_ROLE"; $x`, `x=${Q}unset CB_ROLE${Q}; \${x}`, `x=${Q}unset CB_ROLE${Q}; exec $x`, `. <(echo ${Q}unset CB_ROLE${Q})`,
  `source <(echo ${Q}unset CB_ROLE${Q})`, `x=${Q}unset CB_ROLE${Q}; . <(echo "$x")`,
  // R2 (PR 547 review): an unquoted variable in an argument splits into words, so a flag can hide in it
  `t=${Q}x --force${Q}; git push origin feat $t`, `f=-f; git push $f origin feat`, `s=${Q}push -f${Q}; git $s origin feat`,
];
// a shell -c or source of a variable whose text the command does not hold: the guard cannot read what it runs
const UNKNOWN = [`bash -c "$1"`, `bash -c "$@"`,
  // set some other way than one plain string in the command (R2's 548 HIGH 1 shapes)
  `s=ls; read s <<< ${Q}${PUSH}${Q}; $s`, `s=ls; printf -v s %s ${Q}${PUSH}${Q}; $s`, `s=ls; declare "s=${PUSH}"; $s`,
  `s=$(cat cmd.txt); $s`, `source ./env.sh; $s`, `for s in ${Q}${PUSH}${Q}; do $s; done`,
  // every other way bash binds a name (the lead's condition 1): with one in the line, a variable not set there plainly is unread
  `export s; $s`, `typeset s=x; $s`, `readonly s; $s`, `mapfile -t s < f; $s`, `readarray s < f; $s`, `getopts ab s; $s`,
  `let s=1; $s`, `: "\${s:=${PUSH}}"; $s`, `select s in a; do $s; done`, `. ./env.sh; $s`,
  `s=ls; declare s=${Q}${PUSH}${Q}; $s`, `s=ls; unset s; $s`,
  // a source <( ) that does more than print one variable
  `${set(PUSH)}; source <(echo "$s"; echo)`, `source <(echo $s)`,
  // a split text holding a quote or an operator: bash reads neither, so the guard cannot read the words
  `t=${Q}x "y --force"${Q}; git push origin $t`];
// stays allowed: a variable holding a harmless command, a program name from the seat's own environment, text that only prints
const ALLOWED = [`${set('ls -la')}; $s`, `${set('git status')}; bash -c "$s"`, `$EDITOR notes.md`, `$PYTHON -m pytest -q`,
  `"$GIT" status`, `$GIT log -1`, `x=$(git rev-parse HEAD); echo "$x"`, `${set(PUSH)}; echo "$s"`, `cb log 1 "s=${Q}${PUSH}${Q}; $s"`,
  `d=feat/x; git switch -c $d`];

test('#6946: a variable set in the command to a whole command runs it: its text is judged as typed', () => {
  const wrong = ROLES.flatMap((r) => SHELLS.flatMap((sh) => KNOWN.filter((c) => ask(c, r, sh).allow).map((c) => `${r}/${sh ?? '-'} must refuse: ${c}`)));
  // a merge is the lead's to make: refused for the others
  for (const r of ['builder', 'reviewer']) for (const sh of SHELLS) for (const c of [`${set(MERGE)}; $s`, `t=${Q}x --status completed${Q}; az repos pr update --id 5 --title $t`]) if (ask(c, r, sh).allow) wrong.push(`${r}/${sh ?? '-'} must refuse: ${c}`);
  assert.deepEqual(wrong, []);
});

test('#6946: a shell -c, a source or a command position of a variable the command does not set is refused', () => {
  const wrong = ROLES.flatMap((r) => SHELLS.flatMap((sh) => UNKNOWN.filter((c) => ask(c, r, sh).allow).map((c) => `${r}/${sh ?? '-'} must refuse: ${c}`)));
  assert.deepEqual(wrong, []);
});

test('#6946: a bound interpreter can take a literal filename', () => {
  for (const command of ['X=python3; $X x.py', "X='python3' && $X util.py", 'export P="node"; "$P" app.js']) {
    for (const fresh of [true, false]) {
      const verdict = ask(command, 'builder', 'bash', fresh);
      assert.equal(verdict.allow, true, `${command}: ${verdict.reason}`);
    }
  }
});

test('#4949: then in a message does not put its next argument in command position', () => {
  assert.equal(ask('echo first line, then $label', 'builder', 'bash', false).allow, true);
  for (const command of [
    'if true; then $label; fi',
    'if for i in 1; do :; done then $label; fi',
    'if if true; then true; fi then $label; fi',
    'if case x in x) :;; esac then $label; fi',
    'if coproc x then $label; fi',
  ]) assert.equal(ask(command, 'builder', 'bash', false).allow, false, command);
});

test('#6946: harmless variables, program names from the environment and printed text stay allowed', () => {
  const wrong = ['builder', 'lead'].flatMap((r) => SHELLS.flatMap((sh) => ALLOWED.filter((c) => !ask(c, r, sh).allow)
    .map((c) => `${r}/${sh ?? '-'} must allow: ${c} :: ${ask(c, r, sh).reason}`)));
  assert.deepEqual(wrong, []);
});

test('#6946: where the agent may keep a shell between calls (no freshShell), a program name in an unset variable is unread', () => {
  // the lead's option A: an unset variable as a shell's code, or printed into a sourced <( ), follows the same rule
  const shapes = ['$EDITOR notes.md', '$GIT log -1', '"$GIT" status', 'bash -c "$s"', 'sh -c "$CMD"', 'bash -c "$CMD"', 'source <(echo "$s")',
    '. <(echo "$s")', 'bash <<< "$s"', 'echo "$s" | sh'];
  assert.deepEqual(shapes.filter((c) => ask(c, 'builder', 'bash', false).allow), []);
  // with a fresh shell and nothing in the line that binds it, it is the seat's own environment; a binder makes it unread
  assert.deepEqual(shapes.filter((c) => !ask(c, 'builder', 'bash').allow), []);
  assert.deepEqual(shapes.map((c) => `read s; ${c}`).filter((c) => ask(c, 'builder', 'bash').allow), []);
});

test('#7009: top-level source inputs follow the named-variable rule and refuse caller arguments', () => {
  for (const command of ['echo "$note" | source /dev/stdin', 'printf "%s" "$note" | source /dev/stdin',
    'source <(echo "$note")', '. <(echo "$note")']) {
    assert.equal(ask(command, 'builder', 'bash', true).allow, true, command);
    assert.equal(ask(command, 'builder', 'bash', false).allow, false, command);
    assert.equal(ask('read note; ' + command, 'builder', 'bash', true).allow, false, command);
    const positional = command.replace('$note', '$1');
    for (const fresh of [false, true]) assert.equal(ask(positional, 'builder', 'bash', fresh).allow, false, positional);
  }
});

test('#7234: a same-call input binding cannot supply the program on stdin', () => {
  const consumers = ['sh -s', 'bash -s'];
  for (const source of ['source', '.']) {
    for (const file of ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0', '-']) consumers.push(source + ' ' + file);
  }
  for (const consumer of consumers) {
    for (const printer of ['echo', 'printf "%s"']) {
      const pipe = printer + ' "$note" | ' + consumer;
      assert.equal(ask(pipe, 'builder', 'bash', true).allow, true, pipe);
      assert.equal(ask(pipe, 'builder', 'bash', false).allow, false, pipe);
      for (const binding of ['read note', 'note=$(cat in.txt)']) {
        const command = binding + '; ' + pipe;
        assert.equal(ask(command, 'builder', 'bash', true).allow, false, command);
      }
    }
  }
});

test('#6946: long runs of variables in command position are judged in linear time', () => {
  const time = (c: string) => { const t = performance.now(); ask(c, 'builder', 'bash'); return performance.now() - t; };
  for (const make of [(k: number) => `${set('ls')}; ${'$s; '.repeat(5000 * k)}`, (k: number) => `${'bash -c "$s"; '.repeat(3000 * k)}`,
    (k: number) => `${'s=a; '.repeat(5000 * k)}$s`]) {
    assert.equal(slowGrowth(make, time, 2), null);
  }
});
