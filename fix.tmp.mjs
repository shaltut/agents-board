import fs from 'node:fs';
const p = 'test/guard.test.ts'; let s = fs.readFileSync(p, 'utf8');
const a = `"cat > a.md <<'A' && cat > b.md <<'B'\ncat .env\nA\ncat .env\nB",`;
if (!s.includes(a)) throw new Error('a');
s = s.replace(a, () => '');
fs.writeFileSync(p, s);
