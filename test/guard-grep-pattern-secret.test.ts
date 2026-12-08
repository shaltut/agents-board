// #6861: a quoted search pattern is text to look for, not a file: grep -n "substr(s.key, 8)" db/schema.sql reads db/schema.sql only, yet the
// secret-file rule read s.key in the pattern as a private-key file. Only a plain quoted pattern right after the search command and its
// value-less flags is let off; a name anywhere else (a file, a -f or -e value, a substitution) is still judged. Pure: every string is only
// asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell = 'bash') => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];

test('#6861: a quoted pattern that holds a column reference like s.key is not a secret-file read', () => {
  const ok = ['grep -n "jsonb_build_object(\'repo\', substr(s.key, 8))" -B4 -A2 db/schema.sql', 'cd /c/w/x && grep -n "jsonb_build_object(\'repo\', substr(s.key, 8))" -B4 -A2 db/schema.sql',
    'grep -rn "s.key" db', "grep -n 's.key' db/schema.sql", 'egrep -n "(a.pem, b.key)" docs/ops/README.md', 'fgrep -i "x.pfx" README.md', 'rg -n "s.key" db', 'rg "cfg.tfvars" docs',
    'grep -n "s.key" db/schema.sql | head -5', 'grep -c "t.key" db/schema.sql; grep -c "u.key" db/schema.sql', '/usr/bin/grep -n "s.key" db/schema.sql'];
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role).allow, true, `${role}: ${c}: ${ask(c, role).reason}`);
});

test('#6861: a name anywhere but the plain pattern is still a secret-file read', () => {
  const refused = ['grep -n "x" server.key', 'grep -n "s.key" server.key', 'grep -n "x" "s.key"', 'grep -f "s.key" db/schema.sql', 'grep -nf s.key db/schema.sql', 'grep -e "p" .env',
    'grep -n "x" id_rsa', 'grep -rn "x" .env', 'grep -n "$(cat s.key)" db/schema.sql', 'grep -n "`cat s.key`" db/schema.sql', 'grep -n "x" db/schema.sql s.key', 'rg -f s.key db', 'rg "x" s.key',
    'grep "a.key" "b.key"', 'cat "s.key"', 'sed -n "1p" s.key', 'grep -n "s.key" --file=s.key db/schema.sql', 'grep --file s.key "x" db/schema.sql', 'grep -n "x" < s.key', 'cat s.key | grep -n "s.key"',
    'grep -n "s.key" db/schema.sql > s.key', 'grep -e "s.key" s.key', 'grep -n "x" db/schema.sql s.pem'];
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

// PR 495 review (R2): an option after the pattern can turn the quoted word into a file, and the pattern may itself be an option
test('#6861 (PR 495 review): an option after the quoted word makes it a file or leaves it unread', () => {
  const refused = ['grep "s.key" -e x', 'grep "s.key" -f x', 'grep "s.key" --regexp=x', 'grep "s.key" --regexp x', 'grep "s.key" --file=x', 'grep "s.key" --file x', 'grep "s.key" --reg=x',
    'grep "s.key" --fil=x', 'grep "s.key" -ie x', 'grep "s.key" -nf x', 'grep "s.key" -e. x', 'grep -n "s.key" db -e x', 'grep "s.key" db -f x', "grep 's.key' -e x db", 'rg "s.key" -e x', 'rg "s.key" -f x',
    'rg "s.key" --regexp x', 'grep "--file=s.key" db', "grep '--file=s.key' db", 'grep "-fs.key" db', 'grep -n "s.key" db --exclude=x -f y', 'grep "s.key" -n -e x db', 'grep "s.key" -A2 -e x db',
    'grep "s.key" -m1 --file=y db', 'grep "s.key" -x -e y db'];
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6861 (PR 495 review): a quote inside the pattern, or a curly quote, ends the let-off (PowerShell and Windows PowerShell 5.1 read them as more words)', () => {
  const refused = ["grep 's.key\" x' db", "grep 'a\" s.key' db", 'grep "s.key\u201d x" db', "grep 's.key\u2019 x' db", "grep 's.key\u201e x' db", 'grep "\u2018s.key" db', "rg 's.key\" -f x' db"];
  const open: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', 'bash']) for (const c of refused) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

// PR 495 review round 2 (R2): PowerShell splats @word into separate arguments (an array holding -e and . reaches the program as two words), and
// a comma makes an array; neither is a plain path word
test('#6861 (PR 495 review round 2): a splat or a comma list after the quoted word ends the let-off', () => {
  const refused = ['grep "s.key" @a', 'grep "s.key" @args db', 'grep -n "s.key" db @a', 'rg "s.key" @a', 'grep "s.key" a,b', 'grep "s.key" db,-e', 'grep "s.key" @a,b', 'grep "s.key\\" db'];
  const open: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', 'bash']) for (const c of refused) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6861 (PR 495 review): the allowed shapes stay allowed under PowerShell, with counts attached to the context flags and a plain path list', () => {
  const ok = ['grep -n "s.key" -B4 -A2 db/schema.sql', 'grep -rn "s.key" db docs', 'grep -c "s.key" db/schema.sql 2>/dev/null', 'grep -n "s.key" -m5 db/schema.sql', 'rg -n "s.key" -g x db'.replace(' -g x', ''), 'grep -n -- "s.key" db'];
  const open: string[] = [];
  for (const role of ROLES) for (const shell of ['powershell', 'bash']) for (const c of ok) if (!ask(c, role, shell).allow) open.push(`${role}/${shell}: ${c}`);
  assert.deepEqual(open, [], 'these are refused');
});

test('#6861: a long run of patterns and flags is judged in time', () => {
  const t = cpuNow();
  ask(`grep ${'-n '.repeat(20000)}"s.key" db`, 'builder');
  ask(`grep -n ${'"s.key" '.repeat(5000)}db`, 'builder');
  assert.ok(cpuNow() - t < 8000, `took ${cpuNow() - t} ms`);
});
