// #5135: a secret file's name in backslash-escaped quotes inside a shell -c string is the same file as written plainly.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const BS = String.fromCharCode(92);
const run = (role: string, command: string) => evaluate({ tool: 'shell', role, command } as never);
const ROLES = ['builder', 'lead', 'architect', 'reviewer', 'qa', 'investigator'];
const NAMES = ['.env', '.env.local', 'deploy/.env', 'secrets/tls.key', '.pgpass', '.netrc', 'cert.pem', 'id_ed25519', '/home/u/.ssh/id_rsa', 'terraform.tfvars', '.aws/credentials', 'store.p12'];
const esc = (n: string) => `${BS}"${n}${BS}"`;
const escSingle = (n: string) => `${BS}'${n}${BS}'`;

test('a secret file read through escaped quotes in a -c string is refused, as written plainly', () => {
  const wrong: string[] = [];
  for (const n of NAMES) {
    for (const w of [(f: string) => `bash -c "cat ${f}"`, (f: string) => `sh -c "head -3 ${f}"`, (f: string) => `bash -c "grep x ${f}"`, (f: string) => `bash -lc "less ${f}"`, (f: string) => `bash -c "tail ${f} | wc"`,
      (f: string) => `bash -c "cat ${f} ${f}"`, (f: string) => `bash -c "cat < ${f}"`, (f: string) => `bash -c "echo $(cat ${f})"`]) {
      for (const f of [esc(n), escSingle(n)]) {
        const plain = w(n);
        if (!run('builder', plain).allow) for (const role of ROLES) if (run(role, w(f)).allow) wrong.push(`${role}: ${w(f)}`);
      }
    }
  }
  assert.deepEqual(wrong.slice(0, 6), []);
});

test('the same names plain stay refused, templates and look-alikes in escaped quotes stay allowed', () => {
  for (const c of ['bash -c "cat .env"', `bash -c "cat ${esc('.env')}"`]) assert.equal(run('builder', c).allow, false, c);
  for (const n of ['.env.example', 'src/env.ts', 'docs/.env.md', 'key.txt', 'id_ed25519.pub', '.env.sample', 'deploy/.env.template']) {
    assert.equal(run('builder', `bash -c "cat ${esc(n)}"`).allow, true, n);
  }
});

test('a long run of escaped quotes is judged in time', () => {
  for (const c of [`bash -c "cat ${(BS + '"').repeat(100000)}"`, `bash -c "cat ${(BS + '"' + '.env' + BS + '"').repeat(20000)}"`, `echo ${(BS + BS + '"').repeat(80000)}.env`]) {
    const t = cpuNow();
    run('builder', c);
    assert.ok(cpuNow() - t < 5000, c.slice(0, 40));
  }
});

// PR 337 review: whatever follows the closing escaped quote after a blank
test('the card form with any whitespace-led suffix is refused', () => {
  const sfx = ['2>/dev/null', '|| true', '; echo done', '| head', '&& x', '> f', '>> f', '2>&1', '< /dev/null', '& wait'];
  const wrong: string[] = [];
  for (const n of ['.env', '.pgpass', 'id_ed25519', 'secrets/tls.key']) for (const s of sfx) for (const q of ['"', "'"]) {
    const c = `bash -c "cat ${BS}${q}${n}${BS}${q}" ${s}`;
    if (run('builder', c).allow) wrong.push(c);
  }
  assert.deepEqual(wrong.slice(0, 5), []);
  assert.equal(run('builder', `bash -c "cat ${BS}".env.example${BS}"" 2>/dev/null`).allow, true);
});
