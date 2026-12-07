// #7021: ssh with a destination and no remote command runs the remote user's shell on its stdin. A pipe or a here-string
// into it is judged as that shell, the same as | sh, for every role. A remote command, or -n/-f/-N/-W, is not this.
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string) =>
  evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell: 'bash' }) as { allow: boolean; reason?: string };

const HEADS = [
  "echo 'gh pr merge 5'",
  'echo "gh pr merge 5"',
  "printf 'gh pr merge 5'",
  "echo 'git push -f origin feat/x'",
  "echo 'ls'",
  'echo hi',
  '{ echo \'gh pr merge 5\'; }',
];
const TAILS = [
  'ssh host',
  'ssh -T host',
  'ssh -o BatchMode=yes host',
  'ssh -p 22 host',
  'env ssh host',
  'command ssh -T host',
  '/usr/bin/ssh host',
  'ssh host | cat',
];

test('#7021: a pipe into ssh with no remote command is judged as the remote shell, for every role', () => {
  const differ: string[] = [];
  for (const role of ROLES) for (const head of HEADS) for (const tail of TAILS) {
    const ssh = `${head} | ${tail}`;
    const sh = `${head} | sh`;
    const got = ask(ssh, role);
    const oracle = ask(sh, role);
    if (got.allow !== oracle.allow || (!got.allow && got.reason !== oracle.reason))
      differ.push(`${role}: ${ssh} → ${got.allow ? 'allow' : got.reason} ; sh → ${oracle.allow ? 'allow' : oracle.reason}`);
  }
  const fn = 'f() { echo "$1" | ssh -T host; }';
  for (const role of ROLES) {
    const got = ask(fn, role);
    const oracle = ask('f() { echo "$1" | sh; }', role);
    if (got.allow !== oracle.allow) differ.push(`${role}: ${fn} → ${got.allow} ; sh → ${oracle.allow}`);
    if (got.allow) differ.push(`${role}: ${fn} must refuse an unknown positional argument as remote shell input`);
  }
  assert.deepEqual(differ, []);
});

test('#7021: a remote command, or ssh that does not run stdin, stays as it was', () => {
  const allowed = [
    "echo 'gh pr merge 5' | ssh host cat",
    "echo 'gh pr merge 5' | ssh -n host",
    "echo 'gh pr merge 5' | ssh -f host",
    "echo 'gh pr merge 5' | ssh -N host",
    "echo 'gh pr merge 5' | ssh -W localhost:22 jump",
    'ssh -T git@github.com',
    'echo hi | ssh -T git@github.com',
  ];
  const differ: string[] = [];
  for (const role of ROLES) for (const command of allowed)
    if (!ask(command, role).allow) differ.push(`must allow (${role}): ${command} (${ask(command, role).reason})`);
  for (const role of ROLES.filter((r) => r !== 'lead')) {
    const command = "ssh host 'gh pr merge 5'";
    if (ask(command, role).allow) differ.push(`must refuse (${role}): ${command}`);
    const here = "ssh host <<< 'gh pr merge 5'";
    if (ask(here, role).allow) differ.push(`must refuse (${role}): ${here}`);
  }
  assert.deepEqual(differ, []);
});

// R3 speed read: twice the words, judged as builder, must stay well under twice a quadratic.
// Each pair is printed: a pass used to leave no ratio, and the 3.2x check only applies once the larger sample reaches 300 ms.
test('#7021: a long pipe into ssh grows in linear time', () => {
  const cases: [string, (k: number) => string][] = [
    ['words piped to ssh', (k) => 'echo ' + 'x '.repeat(16000 * k) + '| ssh host'],
    ['segments piped to ssh', (k) => 'true; '.repeat(8000 * k) + 'echo x | ssh host'],
    ['ssh options before the host', (k) => 'echo x | ssh ' + '-o BatchMode=yes '.repeat(8000 * k) + 'host'],
  ];
  const time = (command: string) => {
    const from = performance.now();
    ask(command, 'builder');
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of cases) {
    const t1 = time(make(1)), t2 = time(make(2));
    const line = `${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms, ${(t2 / Math.max(t1, 20)).toFixed(2)}x`;
    console.log(line);
    if (t2 >= 2000 || (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2)) slow.push(line);
  }
  assert.deepEqual(slow, []);
});
