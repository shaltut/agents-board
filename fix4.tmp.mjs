import fs from 'fs';
const p = 'kit/guard/core.mjs';
let s = fs.readFileSync(p, 'utf8');
const a = s.indexOf('const SH_BUILTIN_SET = ');
const b = s.indexOf('\n', a);
s = s.slice(0, a) + String.raw`const SH_BUILTIN_SET = new RegExp(String.raw` + "`" + String.raw`\b(?:printf[ \t]+-v|read\b[^;&|\n]*|mapfile[^;&|\n]*)[ \t]+(?:-\w+[ \t]+)*[\x22\x27]?(?:${GIT_ENV_NAMES}|HOME|USERPROFILE)(?![\w])` + "`" + String.raw`);` + s.slice(b);
fs.writeFileSync(p, s);
