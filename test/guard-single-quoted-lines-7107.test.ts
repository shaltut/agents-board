import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7107: a single-quoted value is one word where it sits on one line, and a line end inside it made the next line a statement of its
// own: M=' $X<newline>read'; gh pr comment 1 --body "$M" was refused as changing CB_ROLE (the second line read as `read` taking "$M").
// The taker walk now reads a multi-line single-quoted value of a plain command like its one-line twin. A command with anything the
// scan could mispair (a comment, a backslash, a backtick, a $( ), a heredoc, $'...', an unbalanced quote) or a code runner keeps its old reading.
type V = { allow: boolean; reason?: string };
const sh = (command: string, role: string): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const BT = '`';
const SEAT = /changing CB_ROLE or CB_AGENT/;

test('#7107: a single-quoted two-line text is data, read or not', () => {
  const rows = [
    `M=' $X\nread'; gh pr comment 648 --body "$M"`,
    `M=' $X\nread'; echo "$M" | tail -1`,
    `M='a $X b\nread x'; echo "$M"`,
    `M='$X\nread'; echo "$M"`,
    `M='plain\nread'; echo "$M"`,
    `M='line one\nread $n\nline three'; gh pr comment 1 --body "$M"`,
    `M='a\nmapfile $n'; echo "$M"`,
    `M='a\nprintf -v $n x'; echo "$M"`,
    `M='a\ngetopts ab $n'; echo "$M"`,
    `M='a\nread CB_ROLE'; echo "$M"`,
    `M='first\nsecond\nread\nfourth'; cb log 7107 "$M"`,
    `M='a\nread'; N='b\nread'; echo "$M" "$N"`,
    `echo 'a\nread $n'`,
    `gh pr comment 1 --body 'a $X\nread $n'`,
    `cb log 1 'a\nread $n' | tail -1`,
    `M='a\r\nread'; echo "$M"`,
  ];
  const bad: string[] = [];
  for (const role of ROLES) for (const c of rows) { const v = sh(c, role); if (!v.allow) bad.push(`${role}: ${JSON.stringify(c)} :: ${v.reason?.slice(0, 60)}`); }
  assert.deepEqual(bad, []);
});

// the property that keeps this narrow: a multi-line value gets the verdict of the same command with its line ends turned to spaces
test('#7107: a multi-line single-quoted value is judged as its one-line twin', () => {
  const values = [' $X\nread', 'plain\nread $n', 'a\nb', 'x\nread CB_ROLE\ny', '$X\nread x', 'one\nmapfile $n'];
  // commands the collapse applies to (plain words only); a runner, a comment or a stray quote keeps the old reading and is in the refused rows below
  const tails = [`; echo "$M"`, `; gh pr comment 1 --body "$M"`, `; read $n`, `; read CB_ROLE`, `\nread $n`, `; echo "$M" | tail -1`, `; cb log 1 "$M" | tail -1`, `; printf '%s' "$M"`];
  const heads = ['M=', 'export M=', 'FOO=1 M='];
  const bad: string[] = [];
  for (const role of ROLES) for (const h of heads) for (const v of values) for (const t of tails) {
    const multi = `${h}'${v}'${t}`, one = `${h}'${v.replace(/\n/g, ' ')}'${t}`;
    const a = sh(multi, role).allow, b = sh(one, role).allow;
    if (a !== b) bad.push(`${role}: ${JSON.stringify(multi)} -> ${a}, one-line twin -> ${b}`);
  }
  assert.deepEqual(bad, []);
});

test('#7107: what really takes a seat name stays refused, in every role', () => {
  const rows = [
    `M='a\nb'; read $n`,
    `M='a\nb'; read CB_ROLE`,
    `M='a'\nread $n`,
    `M='a\nb'\nread CB_AGENT`,
    `echo 'a\nb'; mapfile $n`,
    `echo 'a\nb'; printf -v $n x`,
    `echo 'a\nb'; getopts ab $n`,
    // a lone quote in a comment or a bare word must not hide the line that follows (#4777)
    `# 'x\nread $CB_ROLE\n# y'`,
    `echo hi # 'x\nread $n\necho 'y'`,
    `echo it's\nread $n\necho 'y'`,
    `echo ${BT}a${BT} 'x\nread $n\ny'`,
    `echo "$(true)" 'x\nread $n\ny'`,
    `cat <<E\nit's\nE\nread $n\necho 'y'`,
    `echo \\'\nread $n\necho 'y'`,
    `echo $'a\\'b\nread $n'`,
    // a value that is run as code is judged as before
    `M='a\nread $n'; eval "$M"`,
    `M='a\nread $n'; sh -c "$M"`,
    `bash -c 'a\nread $n'`,
    `M='a\nread $n'; echo "$M" | sh`,
    `M='a\nread $n'; bash <<< "$M"`,
    `M='a\nread $n'; $M`,
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const c of rows) { const v = sh(c, role); if (v.allow || !SEAT.test(v.reason ?? '')) open.push(`${role}: ${JSON.stringify(c)} :: ${v.allow ? 'allowed' : v.reason?.slice(0, 50)}`); }
  assert.deepEqual(open, []);
});

test('#7107: a long command of quoted values and line ends is judged in linear time', () => {
  const at = (k: number) => `${"M='a\nb c d'; ".repeat(k)}echo "$M"\nread $n`;
  const time = (k: number) => { const t0 = performance.now(); sh(at(k), 'builder'); return performance.now() - t0; };
  time(100);
  const [a, b, c] = [1000, 2000, 4000].map((k) => Math.min(time(k), time(k)));
  assert.ok(c / b < 3.2 || c < 50, `grows: ${a.toFixed(0)} ${b.toFixed(0)} ${c.toFixed(0)} ms`);
});
