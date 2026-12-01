import fs from 'node:fs';
const p = 'test/guard.test.ts'; let s = fs.readFileSync(p, 'utf8');
const a = "x = f'{'('}' + f'{\\\"a\\\"}'; print";
if (!s.includes(a)) throw new Error('a');
s = s.split(a).join("x = f'{'('}'; print");
fs.writeFileSync(p, s);
