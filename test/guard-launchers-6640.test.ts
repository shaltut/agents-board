import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #6640: caffeinate, firejail, rlwrap, torsocks, unshare, chroot, nsenter, valgrind and proxychains run their argument as a
// command, so every command-position rule reads what they start. Only judged with evaluate(), never run.
const ROLES = ['architect', 'builder', 'investigator', 'lead', 'qa', 'reviewer'];
const ask = (command: string, role: string) => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };

// each wrapper as written: bare, then with its options (and a root, a target or a value where it takes one)
const WRAPPERS = [
  'caffeinate', 'caffeinate -i', 'caffeinate -dimsu', 'caffeinate -s -w 123', 'caffeinate -t 600',
  'firejail', 'firejail --noprofile', 'firejail --net=none --quiet', 'firejail --private',
  'rlwrap', 'rlwrap -a', 'rlwrap -c -f words.txt',
  'torsocks', 'torsocks -i', 'torsocks -a 127.0.0.1 -P 9050',
  'unshare', 'unshare -r', 'unshare --mount --net', 'unshare -U --map-root-user',
  'chroot /', 'chroot /mnt/root', 'chroot --userspec=u:g /', 'chroot --skip-chdir /',
  'nsenter -t 1 -m', 'nsenter --target 1 --mount --net', 'nsenter -t1 -a',
  'valgrind', 'valgrind --tool=memcheck', 'valgrind -q --leak-check=full',
  'proxychains', 'proxychains4', 'proxychains -q', 'proxychains4 -f proxy.conf',
  // an option the guard does not know: the word after it may be its value or the command, so it is read as the command too
  'caffeinate -z 5', 'firejail -x', 'rlwrap -Y y', 'unshare --newopt v', 'chroot --newopt v /', 'nsenter -Q 1', 'proxychains -z',
  // and behind other launchers
  'nohup caffeinate -i', 'caffeinate -i nice', 'sudo -n chroot /',
  // review of PR 518 (R2): an optional value is only ever attached; in a cluster the first value letter takes the rest;
  // unshare -l takes a value; proxychains reads the second character of at most two dash words
  'rlwrap -p', 'rlwrap --prompt-colour', 'rlwrap -a', 'rlwrap -m', 'rlwrap -ee', 'rlwrap -ap', 'unshare -ww', 'unshare -wS',
  'unshare -l x', 'proxychains4 -qf', 'proxychains4 -q -q', 'nsenter -t 1 -mfile', 'torsocks -iq',
  // round 2: --only-cook takes a value (required_argument in rlwrap's main.c)
  'rlwrap --only-cook x',
];
// each refused where typed, by the roles it is refused for
const PAYLOADS = ['git push -f origin feat', 'git push origin main', 'git push', 'gh pr merge 1', 'cat .env', 'env -i claude', 'at now', 'sudo -i',
  'schtasks /create /tn x /tr y'];

test('#6640: a command behind each wrapper gets the verdict it gets typed, for every role', () => {
  const wrong: string[] = [];
  for (const p of PAYLOADS) for (const role of ROLES) {
    if (ask(p, role).allow) continue; // not refused typed: nothing to compare
    for (const w of WRAPPERS) if (ask(`${w} ${p}`, role).allow) wrong.push(`${role} must refuse: ${w} ${p}`);
  }
  assert.deepEqual(wrong, []);
});

test('#6640: harmless uses of the wrappers stay allowed', () => {
  const allowed = ['caffeinate -i npm test', 'caffeinate -i pnpm -s build', 'firejail --noprofile ls', 'rlwrap node', 'torsocks curl -s https://example.com',
    'unshare -r id', 'chroot /mnt ls', 'nsenter -t 1 -m ls /', 'valgrind ./a.out', 'valgrind --tool=memcheck ./a.out', 'proxychains4 -q git fetch',
    'caffeinate -i git status', 'firejail git log --oneline -3'];
  const wrong = ROLES.flatMap((role) => allowed.filter((c) => !ask(c, role).allow).map((c) => `${role} must allow: ${c} :: ${ask(c, role).reason}`));
  assert.deepEqual(wrong, []);
});

test('#6640: many unknown launcher options are refused, not read without end, and long runs of wrappers stay linear', () => {
  assert.equal(ask('caffeinate -z a -z b -z c -z d -z e at now', 'builder').allow, false);
  const time = (c: string) => { const t = performance.now(); ask(c, 'builder'); return performance.now() - t; };
  for (const make of [(k: number) => 'caffeinate -i '.repeat(20000 * k) + 'ls', (k: number) => 'chroot / '.repeat(20000 * k) + 'ls',
    (k: number) => 'unshare -r nsenter -t 1 -m '.repeat(8000 * k) + 'ls',
    // review of PR 518 (R2): unknown options over a run of launchers (41 s at 4,000 before one count for the whole command)
    (k: number) => 'caffeinate -x a '.repeat(2000 * k) + 'echo at', (k: number) => 'rlwrap -Z a '.repeat(2000 * k) + 'ls',
    (k: number) => 'unshare -x a -y b -z c -v d '.repeat(500 * k) + 'ls']) {
    let t1 = time(make(1)), t2 = time(make(2));
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) { t1 = Math.min(t1, time(make(1) + ' ')); t2 = Math.min(t2, time(make(2) + ' ')); }
    assert.ok(t2 < 300 || t2 / Math.max(t1, 20) <= 3.2, `${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
});
