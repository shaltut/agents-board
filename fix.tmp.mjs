import fs from 'fs';
const p = 'kit/guard/core.mjs';
let s = fs.readFileSync(p, 'utf8');
const must = (a, b) => { if (!s.includes(a)) throw new Error('missing ' + a.slice(0, 70)); s = s.replace(a, () => b); };
must("  let tried = 0;\n  for (const m of raw.matchAll(/[^\s;&|<>()]+/g)) {", "  let matched = 0; // words that matched a fenced name\n  for (const m of raw.matchAll(/[^\s;&|<>()]+/g)) {");
must("    const starts = [0];", "    let hits = 0; // samples tried for this word: a command that reads them passes on the first few, one that writes fails on the first\n    const starts = [0];");
must("        if (!globMatches(tokens, low)) continue;\n        if (++tried > MAX_GLOBS) return refusal;\n        const why = read(raw.split(word).join(sample));\n        if (why) return why;",
     "        if (!globMatches(tokens, low)) continue;\n        if (hits === 0 && ++matched > MAX_GLOBS) return refusal;\n        if (hits++ >= 4) break;\n        const why = read(raw.split(word).join(sample));\n        if (why) return why;");
fs.writeFileSync(p, s);
let t = fs.readFileSync('test/guard-fence-globs.test.ts', 'utf8');
t = t.replace(/  assert\.equal\(run\('builder', `cp x \$\{Array\.from\(\{ length: 80 \}[^\n]*\n/, "  assert.equal(run('builder', `cat ${Array.from({ length: 80 }, (_, i) => `.claude/set*${'*'.repeat(i)}x`).join(' ')}`).allow, false);\n");
fs.writeFileSync('test/guard-fence-globs.test.ts', t);
