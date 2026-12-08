// #7250 (found by R2 on PR 662): trap runs its action as shell code. A double-quoted (or bare) action the shell fills in is code the guard cannot read
// unless the same line sets the variable to one quoted string: M='<merge>'; trap "$M" EXIT passed, while eval "$M" and sh -c "$M" were refused. The action
// word is now judged like eval's argument: a variable set to a literal on the line is that text (and the text is judged as the literal action is, #7108);
// an unset, unread or built variable ($1, $(..), read, a loop, a name set after the trap) is refused, in a fresh shell too (as eval is). A single-quoted
// action is text the trap runs later with the variable read then: judged as code as before, so trap 'rm -f "$tmp"' EXIT stays allowed.
// Stricter only. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const MERGE = 'gh pr ' + 'merge 5';
const PUSH = 'git push origin main';
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string | null, shell: string | undefined, freshShell: boolean) =>
  (evaluate({ tool: 'shell', command, role, shell, freshShell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

// a variable the line sets to a command that merges or pushes, handed to trap in double quotes
const SET_RISKY = [
  `M='${MERGE}'; trap "$M" EXIT`, `M='${MERGE}'; trap "$M" EXIT INT`, `M='${MERGE}'; trap -- "$M" EXIT`, `M='${MERGE}'; trap "\${M}" EXIT`, `M="${MERGE}"; trap "$M" EXIT`, `M="${MERGE}"; trap "$M" 0`,
  `M='${PUSH}'; trap "$M" EXIT`, `M='${MERGE}'; trap "$M; true" EXIT`, `M='${MERGE}'; trap "echo hi; $M" EXIT`, `M='${MERGE}'; trap "true && $M" ERR`, `M='${MERGE}'
trap "$M" EXIT`, `export M='${MERGE}'; trap "$M" EXIT`, `M='${MERGE}'; N="$M"; trap "$N" EXIT`, `A=gh; B='pr merge 5'; trap "$A $B" EXIT`, `M=x; M='${MERGE}'; trap "$M" EXIT`,
  `M='${MERGE}'; trap "$M" EXIT && echo ok`, `M='${MERGE}'; (trap "$M" EXIT)`, `M='${MERGE}'; { trap "$M" EXIT; }`, `M='${MERGE}'; if true; then trap "$M" EXIT; fi`,
  `M='${MERGE}'; trap 'true' INT; trap "$M" EXIT`,
];
// a name the guard cannot read: unset, set from input or a substitution, set after, a positional, a default
const UNREAD = [
  'trap "$M" EXIT', 'trap "${M}" EXIT', 'trap "$1" EXIT', 'trap "$@" EXIT', 'trap "$(cat x)" EXIT', 'read M; trap "$M" EXIT', 'M=$(cat x); trap "$M" EXIT', 'M=`cat x`; trap "$M" EXIT',
  'for M in a b; do trap "$M" EXIT; done', 'M=x; M=$(cat y); trap "$M" EXIT', 'trap "${M:-true}" EXIT', 'trap "$HOME/x" EXIT', 'trap "rm -f $TMP" EXIT', 'tmp=$(mktemp); trap "rm -f $tmp" EXIT',
  'trap "cleanup $x" EXIT', 'trap "echo $(date)" EXIT', 'trap "`cat x`" EXIT', 'trap "rm -f $(mktemp)" EXIT', 'trap -- "$(cat x)" EXIT', 'trap -- "$M" EXIT', 'M=$X; trap "$M" EXIT', 'mapfile M < f; trap "${M[0]}" EXIT', 'printf -v M x; trap "$M" EXIT', 'M+=x; trap "$M" EXIT', 'declare M; trap "$M" EXIT',
  // R2 on PR 728: a single-quoted piece glued to something the shell fills in is no single-quoted word
  "trap 'x;'$M EXIT", "trap 'x;'\"$M\" EXIT", "trap $'x;'$M EXIT", "trap $'x;'\"$M\" EXIT", "trap 'a'$(cat b) EXIT", "trap 'a'\"$(cat b)\" EXIT", "trap 'a'`cat b` EXIT", "trap $M'x' EXIT", "trap \"$M\"'x' EXIT",
  "M='" + MERGE + "'; trap 'x;'$M EXIT", "M='" + MERGE + "'; trap 'x;'\"$M\" EXIT", "M='" + MERGE + "'; trap ';'\"$M\" EXIT", "trap 'rm -f \"$tmp\"'\"$M\" EXIT",
];
// text, a literal action, an action read when the trap runs, and a set variable that holds harmless text
const ALLOWED = [
  "trap 'rm -f x' EXIT", 'trap "rm -f x" EXIT', 'trap "" INT', 'trap - EXIT', 'trap -p', 'trap -l', 'trap -p EXIT', 'trap cleanup EXIT', 'trap "echo done" EXIT', 'trap "cd /tmp; ls" EXIT', "trap 'exit 1' INT TERM",
  "trap 'rm -f \"$tmp\"' EXIT", "trap 'rm -f $tmp' EXIT", "tmp=$(mktemp); trap 'rm -f \"$tmp\"' EXIT", "trap 'kill $pid' EXIT", 'trap "rm -f /tmp/x" EXIT', 'trap -- "rm -f x" EXIT',
  `M='true'; trap "$M" EXIT`, `f=x; trap "rm -f $f" EXIT`, `d=/tmp/x; trap "rm -rf $d" EXIT`, `M='echo hi'; trap "$M" EXIT`, `M='${MERGE}'; trap 'echo done' EXIT`, `M='${MERGE}'; echo "$M"`, `M='${MERGE}'; trap - EXIT`,
  'echo "trap \\"$M\\" EXIT"', 'grep -r "trap" .', 'cat > f.md <<\'EOF\'\ntrap "$M" EXIT\nEOF', 'set -e; trap : INT', 'trapper "$M" EXIT',
];

test('#7250: a variable the line sets to a merge or push, handed to trap in double quotes, is refused like eval "$M"', () => {
  const open: string[] = [];
  for (const c of SET_RISKY) for (const role of ROLES) for (const shell of SHELLS) for (const fresh of [false, true]) {
    if (ask(c, role, shell, fresh)) open.push(`${role}/${shell ?? 'unnamed'}/fresh=${fresh}: ${c}`);
  }
  assert.deepEqual(open, []);
});

test('#7250: the refusal names the fix: the action in single quotes, so the variable is read when the trap fires (the lead)', () => {
  for (const c of ['tmp=$(mktemp); trap "rm -f $tmp" EXIT', 'trap "$M" EXIT']) {
    const r = evaluate({ tool: 'shell', command: c, role: 'builder', shell: 'bash', protectedBranches: ['main'] } as never) as { allow: boolean; reason?: string };
    assert.equal(r.allow, false, c);
    assert.match(String(r.reason), /trap action goes in single quotes/, c);
    assert.match(String(r.reason), /trap 'rm -f "\$tmp"' EXIT/, c);
  }
});

test('#7250: a variable the guard cannot read as a trap action is refused, in a fresh shell too (as eval "$M" is)', () => {
  const open: string[] = [];
  for (const c of UNREAD) for (const role of ROLES) for (const shell of SHELLS) for (const fresh of [false, true]) {
    if (ask(c, role, shell, fresh)) open.push(`${role}/${shell ?? 'unnamed'}/fresh=${fresh}: ${c}`);
  }
  assert.deepEqual(open, []);
});

test('#7250: literal and single-quoted actions, a variable set to harmless text, and text that names the shape stay allowed', () => {
  const shut: string[] = [];
  for (const c of ALLOWED) for (const role of ROLES) for (const shell of SHELLS) for (const fresh of [false, true]) {
    if (!ask(c, role, shell, fresh)) shut.push(`${role}/${shell ?? 'unnamed'}/fresh=${fresh}: ${c}`);
  }
  assert.deepEqual(shut, []);
});

test('#7250: the lead, who merges, is judged by the same unread rule; no role leaves it to the seat', () => {
  assert.equal(ask('trap "$M" EXIT', 'lead', 'bash', false), false);
  assert.equal(ask(`M='${MERGE}'; trap "$M" EXIT`, 'lead', 'bash', false), true);
  assert.equal(ask('trap "$M" EXIT', null, 'bash', false), true);
});

test('#7250: PowerShell\'s trap { } block is no bash trap', () => {
  for (const c of ['trap { Write-Host $_ }', 'trap [Exception] { continue }', '$M = "x"; trap { $M }']) {
    for (const role of ROLES) assert.equal(ask(c, role, 'powershell', false), true, `${role}: ${c}`);
  }
});

test('#7250: many trap lines and variables are judged in linear time', () => {
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(`${Array.from({ length: n }, (_, i) => `M${i}='true'; trap "$M${i}" EXIT`).join('; ')}`, 'builder', 'bash', false);
    ask(`${Array.from({ length: n }, () => 'trap "$M" EXIT').join('; ')}`, 'builder', 'bash', false);
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(100); // (warm)
  const base = Math.min(time(400), time(400)), double = Math.min(time(800), time(800));
  assert.ok(double < Math.max(base * 4, 500), `400 -> ${base.toFixed(0)} ms, 800 -> ${double.toFixed(0)} ms`);
});
