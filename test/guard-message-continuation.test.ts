// #6859: a message command (cb ask, cb tell, cb log, gh pr create ...) whose arguments go on over a backslash line end is one command in bash.
// The text of its quoted arguments is then data like any other message text, so the words CB_ROLE, CB_AGENT or env in it are no seat-variable change.
// Read so only where the hook says the shell is bash: PowerShell, or no shell named, has no such continuation and keeps the refusal. What follows
// the arguments is still read as code. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const BS = '\\';
const cont = (...lines: string[]) => lines.join(` ${BS}\n `);

const TELL = '\ncb tell x "start it: node F:\\\\Work\\\\x\\\\relay.ts --pane wY:pB --agent claude. Until then I poll"';
const ALLOWED = [
  cont('cb ask p "how the guard (reads only the pane env) learns a role"', '-c "the launcher already sets CB_ROLE and CB_AGENT; it would also set CB_CAPS"', '-o "Env (Recommended)=same path as CB_ROLE"', '-o "File=x" 2>&1 | tail -2') + TELL,
  cont('cb ask p "q env)"', '-c "x CB_AGENT;"') + '\necho node',
  cont('cb log 6854 "unset CB_ROLE is refused"', '"and env -i too"') + '\ncb tell x "node"',
  cont('cb ask p "q env"', '-c "x CB_AGENT;"') + '\r\n' + 'cb tell x "a: node b"',
  'cd /c/w/x\n' + cont('cb ask p "q env)"', '-c "sets CB_ROLE and CB_AGENT"', '-o "a=b"') + '\n' + cont('cb tell x "node it"', '"env"'),
];

test('#6859: a message command continued over backslash line ends is text, under bash', () => {
  for (const role of ROLES) for (const c of ALLOWED) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${JSON.stringify(c).slice(0, 100)}: ${ask(c, role, 'bash').reason}`);
});

test('#6859: PowerShell, or no shell named on Windows, reads the continuation as before', () => {
  const open: string[] = [];
  for (const c of ALLOWED.slice(0, 2)) for (const shell of process.platform === 'win32' ? ['powershell', undefined] : ['powershell']) if (ask(c, 'builder', shell).allow) open.push(`${shell}: ${JSON.stringify(c).slice(0, 60)}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6859: what follows the continued arguments is still code under bash', () => {
  const code = ['env -i claude', 'unset CB_ROLE', 'export CB_AGENT=x', 'git push origin main', 'sudo ls'];
  const open: string[] = [];
  for (const role of ROLES) for (const tail of code) {
    for (const c of [cont('cb ask p "q env)"', '-c "x"') + `\n\n${tail}`, cont('cb ask p "q"', '-c "x"') + `\n${tail}`, cont('cb log 1 "x"', '"y"') + ` ; ${tail}`, `cb log 1 "x" ${BS}\n ${tail}`,
      cont('cb log 1 "x"', '$(' + tail + ')'), cont('cb log 1 "x"', '"$(' + tail + ')"')]) if (ask(c, role, 'bash').allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 90)}`);
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6859: a long run of continued lines is judged in time', () => {
  const t = cpuNow();
  ask('cb log 1 "x"' + ` ${BS}\n "a"`.repeat(20000), 'builder', 'bash');
  ask('cb log 1 "x"' + ` ${BS}\n`.repeat(40000), 'builder', 'bash');
  assert.ok(cpuNow() - t < 8000, `took ${cpuNow() - t} ms`);
});

// PR 503 review (R2): GNU bash on Linux reads a backslash then CR as an escaped CR, not a line join, so the next line runs
test('#6859 (PR 503 review): a backslash before CR LF joins nothing; only backslash LF does', () => {
  const rows = [`cb log 1 "a" ${BS}\r\ngit push origin main`, `cb log 1 "a" ${BS}\r\n"git" "push" "origin" "main"`, `cb tell x "a" ${BS}\r\n git push origin main`, `gh pr comment 5 --body "a" ${BS}\r\ngit push origin main`];
  const open: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of ['bash', undefined]) for (const c of rows) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});
