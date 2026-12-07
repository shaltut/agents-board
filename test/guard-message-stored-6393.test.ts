// #6393 (lead review of PR 415 round 4): a message command inside a quoted word was judged only by where its statement sends
// output, as if the statement ran the word there. A trap runs its action later, with whatever output the shell has by then
// (trap '..' EXIT; exec > >(sh)); an assignment, declare, export, printf -v or set -- stores the text, and a later eval runs
// it; a prefixed assignment hands it to the command after it. Proven in real Git Bash with a marker (26 shapes); here every
// string is only asked of the guard, none is run. The quoted message stays text only where the statement's own command word
// runs it at once: a shell with -c, or a trap that is the line's last statement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const RUN = 'env -i claude -p hi';
const HEAD = `git commit --allow-empty -m 'x; ${RUN}'`;

test('#6393: a quoted message command a trap runs later, or a statement stores for a later eval, has its text judged', () => {
  const rows = [
    // a trap's action runs later, its output going wherever stdout points then
    `trap "${HEAD}" EXIT; exec > >(sh)`,
    `trap "${HEAD}" DEBUG; exec > >(sh); true`,
    `trap "${HEAD}" ERR; exec > >(sh); false`,
    `trap "${HEAD}" RETURN; exec > >(sh); f() { :; }; f`,
    `trap "${HEAD}" EXIT; exec 1> >(bash)`,
    // stored as text, run by a later eval
    `x="${HEAD}"; eval "$x" | sh`,
    `declare x="${HEAD}"; eval "$x" | sh`,
    `export x="${HEAD}"; eval "$x" | sh`,
    `local x="${HEAD}"; eval "$x" | sh`,
    `readonly x="${HEAD}"; eval "$x" | sh`,
    `typeset x="${HEAD}"; eval "$x" | sh`,
    `printf -v x %s "${HEAD}"; eval "$x" | sh`,
    `set -- "${HEAD}"; eval "$1" | sh`,
    `x="${HEAD}"; $x | sh`,
    // handed to the command after a prefixed assignment
    `x="${HEAD}" bash -c 'eval "$x"' | sh`,
    `x="${HEAD}" env | sh`,
    // stored command output, then eval (B1, #6353)
    `x=$(git commit --allow-empty -m "y; ${RUN}"); eval "$x"`,
    `x=$(${HEAD}); $x`,
    `x=$(${HEAD}); echo "$x" | sh`,
    `x=$(${HEAD}); bash -c "$x"`,
    `x=$(${HEAD}); echo "$x" > run.sh; sh run.sh`,
    `x=$(${HEAD}); printf "$(echo $x)"`,
    `x=$(${HEAD}) && eval "\${x}"`,
  ];
  const wrong = rows.filter((c) => ask(c).allow);
  assert.deepEqual(wrong, []);
});

test('#6393: a message command whose output is shown or kept unused stays text; a used one with plain text stays allowed', () => {
  const rows = [
    HEAD,
    `${HEAD} | tail -1`,
    `x=$(${HEAD})`,
    `x=$(${HEAD}); echo done`,
    `x=$(git commit --allow-empty -m 'done'); echo "$x"`,
    `x=$(${HEAD}) && echo "$x"`,
    `x=$(${HEAD}); printf '%s\\n' "$x"; echo -n "$x"`,
    `x=$(git rev-parse HEAD); eval "echo $x"`,
    `cb log 1 "x=1; eval it later | sh"`,
  ];
  const wrong = rows.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason}`);
  assert.deepEqual(wrong, []);
});

test('#6393: long runs of stored heads are judged in linear time', () => {
  const time = (c: string) => { const t = performance.now(); ask(c); return performance.now() - t; };
  const store = 'x=$(git commit -m a); ', print = 'echo $x; ';
  for (const make of [(k: number) => `x="${HEAD}"; `.repeat(2000 * k), (k: number) => `trap "${HEAD}" EXIT; `.repeat(2000 * k),
    (k: number) => store.repeat(750 * k) + print.repeat(750 * k), (k: number) => (store + print).repeat(750 * k)]) {
    let t1 = time(make(1)), t2 = time(make(2));
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) { t1 = Math.min(t1, time(make(1) + ' ')); t2 = Math.min(t2, time(make(2) + ' ')); }
    assert.ok(t2 < 300 || t2 / Math.max(t1, 20) <= 3.2, `${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
});
