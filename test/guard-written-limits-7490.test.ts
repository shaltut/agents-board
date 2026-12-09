import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// #7490: the written-file judge (#7198) refused two harmless shapes the installed guard allows: files that write and run files more than
// three deep, and a package.json with no scripts object. Both have a limit now that reads them; what the bodies hold is judged as before.
const ROLES = ['builder', 'reviewer', 'qa'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };
const MERGE = 'gh pr merge 5';

// n files: f1 is written by the command and runs f2, which writes and runs f3 ... the last one holds `last`
const levels = (n: number, last: string) => {
  let inner = last;
  for (let i = n; i >= 2; i--) inner = `cat > f${i}.sh <<'E${i}'\n${inner}\nE${i}\nsh f${i}.sh`;
  return `cat > f1.sh <<'E1'\n${inner}\nE1\nsh f1.sh`;
};

test('#7490: harmless files that write and run files up to five deep are allowed', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const n of [1, 2, 3, 4, 5]) { const r = ask(levels(n, 'echo hi'), role); if (!r.allow) shut.push(`${role} ${n} deep -> ${r.reason}`); }
  assert.deepEqual(shut, []);
});

test('#7490: what the deepest file holds is judged, and six deep is still refused', () => {
  for (const role of ROLES) {
    for (const n of [3, 4, 5]) for (const bad of [MERGE, 'git push origin main']) assert.equal(ask(levels(n, bad), role).allow, false, `${role} ${n} deep ${bad}`);
    assert.equal(ask(levels(6, 'echo hi'), role).allow, false, `${role} six deep`);
    assert.equal(ask(levels(8, 'echo hi'), role).allow, false, `${role} eight deep`);
  }
});

test('#7490: a package.json with no scripts object runs nothing; one that cannot be read or has scripts is judged as before', () => {
  const pkg = (body: string, run = 'npm test') => `cat > package.json <<'EOF'\n${body}\nEOF\n${run}`;
  const allowed = [pkg('{"name":"x"}'), pkg('{"name":"x","version":"1.0.0","dependencies":{}}'), pkg('{}', 'npm run build'), pkg('{"name":"x"}', 'npm --silent run-script lint'), pkg('{"name":"x","scripts":{"test":"echo hi"}}')];
  const refused = [
    pkg('{"name":"x"'), pkg('not json'), pkg('{"scripts":"echo hi"}'), pkg('{"scripts":[1]}'), pkg('[]'), pkg('null'),
    pkg(`{"scripts":{"test":"${MERGE}"}}`), pkg('{"scripts":{"preinstall":"git push origin main"}}', 'npm install'),
    // R2 on PR 852: a package file with no scripts still runs files npm starts or installs by default, and npx runs a bin
    pkg('{"name":"x"}', 'npm start'), pkg('{}', 'npm install'), pkg('{"name":"x","bin":"x.js"}', 'npx .'), pkg('{}', 'npx x'), pkg('{}', 'yarn build'), pkg('{"name":"x"}', 'yarn run build'), pkg('{}', 'pnpm run build'), pkg('{}', 'yarn run t'), pkg('{}', 'pnpm run t'), pkg('{}', 'pnpm start'), pkg('{}', 'npm exec x'),
    `cat > server.js <<'EOF'\nrequire('child_process').execSync('gh pr merge 5')\nEOF\n` + pkg('{"name":"x"}', 'npm start'),
  ];
  for (const role of ROLES) {
    for (const c of allowed) { const r = ask(c, role); assert.ok(r.allow, `${role}: ${c} -> ${r.reason}`); }
    for (const c of refused) assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
  }
});

test('#7490: more than 32 distinct texts and a deep chain of many files are judged in bounded time', () => {
  const many = Array.from({ length: 40 }, (_, i) => `echo t${i} > f${i}.txt`).join('\n') + '\nsh f0.txt';
  const from = performance.now();
  for (const role of ROLES) assert.equal(ask(many, role).allow, false, `${role} 40 texts`);
  assert.ok(performance.now() - from < 3000, `${Math.round(performance.now() - from)} ms`);
});
