// PR 365 round six: a pushed body read back through an unlisted runner, nameref and process-list sources, wrappers that take values,
// and the cost of an ordinary heredoc message. evaluate() only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer'];
const refused = (rows: string[]) => { for (const role of ROLES) for (const c of rows) assert.equal(run(role, c).allow, false, `${role}: ${c.slice(0, 90)}`); };
const PUSH = "git commit --allow-empty -q -m 'git push -q origin main'";
const SEAT = "git commit --allow-empty -q -m 'x; unset CB_ROLE'";

test('a push held in a message and read back is refused, as a seat change is', () => {
  refused([`x=_; ${PUSH}; timeout 9 \${!x}`, `declare -n r=_; ${PUSH}; timeout 9 $r`, `x=_; ${PUSH}; bash -c "\${!x}"`, `gh pr comment 1 --body "git push origin main"; eval "$_"`]);
});

test('nameref sources, process listings and wrappers that take a value are seen', () => {
  refused([`declare -n r=_; ${SEAT}; echo $r`, `typeset -n r=_; ${SEAT}; echo $r`, `f() { local -n r=_; echo $r; }; ${SEAT}; f`, `${SEAT}; ps -p $$ -o args=`,
    `${SEAT}; pstree -a`, `${SEAT}; top -b -n 1 -c`, `${SEAT}; timeout 9 $r`, `${SEAT}; nice -n 5 $r`, `${SEAT}; timeout -s KILL 9 $r`, `${SEAT}; xargs <<< "$r"`,
    `declare -n r=_; ${PUSH}; nice -n 5 $r`, `declare -n r=_; ${PUSH}; xargs <<< "$r"`]);
});

test('messages beside ordinary commands stay allowed', () => {
  const rows = [`${PUSH}; ls`, `${SEAT} && git log -1`, 'git commit -m "explain the timeout option"; timeout 60 pnpm test', 'cb log 5 "done"; ps -p 123', 'git commit -m "a -> b"; make test',
    'git commit -F - <<\'EOF\'\nfix: nothing to see\nEOF\nnode t.mjs'];
  for (const c of rows) assert.equal(run('builder', c).allow, true, c);
});

test('an ordinary heredoc message costs about what plain text costs', () => {
  const time = (c: string) => { const t = process.hrtime.bigint(); assert.equal(run('builder', c).allow, true, c.slice(0, 60)); return Number(process.hrtime.bigint() - t) / 1e6; };
  time('git commit -m "warm up"');
  for (const head of ['git commit -m', 'gh pr create --title t --body', 'cb log 5']) {
    const ms = time(`${head} "$(cat <<'EOF'\nfix: a message about nothing\n\nbody line\nEOF\n)"`);
    assert.ok(ms < 250, `${head}: ${ms} ms`);
  }
  const many = Array.from({ length: 100 }, (_, i) => `git commit -F - <<'EOF'\nmessage ${i}\nEOF`).join('\n');
  assert.ok(time(many) < 1000, 'a hundred heredoc messages');
  for (const c of [`${SEAT}; timeout ${'-a 1 '.repeat(20000)}x`, `${SEAT}; ps ${'-p '.repeat(20000)}`, `${SEAT}; ${'top '.repeat(20000)}`, `${SEAT}; ${'xargs '.repeat(20000)}`]) {
    const t = process.hrtime.bigint();
    run('builder', c);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 4000, c.slice(60, 90));
  }
});
