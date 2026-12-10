// #7518: a command that names node (or any script language) and sets a variable from a $( ) substitution, then prints it with
// echo "$F" or echo "${n}", was refused as an eval of a variable the command does not set. echo's quoted variable is no payload
// (#7471), but the exemption gave up on any $( ) in the command, so "$F" stood alone as a line of the script's strings, a command
// word $F nobody set. A substitution is one word of the line; an echo that starts a command of its own is exempt as before.
// Pure: each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'lead'];
const ask = (command: string, role: string) => evaluate({
  tool: 'shell', shell: 'bash', freshShell: true, role, command, protectedBranches: ['main'], cwd: '/data/w/b', hosts: [],
} as never) as { allow: boolean; reason?: string };

const allowed = [
  // the card's two shapes
  `node x.mjs; F=$(echo a | awk '{print}'); echo "$F"`,
  `d=$(node -e "console.log(1)"); echo "\${n}"`,
  // the same around: another separator, the node program in the substitution, two substitutions, a quoted brace, two echoes
  `node x.mjs && F=$(echo a | awk '{print}'); echo "$F"`, `d=$(node -e "console.log(1)"); echo "$d"`, `d=$(node x.mjs); echo "\${n}"`,
  `node x.mjs; F=$(echo a | awk '{print $2}' | grep -E '\\.(ts|tsx)$'); echo "$F"`,
  `d=$(dirname $(node -e "console.log(1)")); echo "\${n}"`, `node x.mjs; F=$(echo a | awk '{print}')\necho "$F"`,
];

// a payload beside the substitution is still read: the exemption is the echo's quoted variable only
// the card's third row: a print-only sed -n whose address string is braced names and arithmetic (the same rule as echo's quoted variable)
const sedAllowed = [
  `d=$(dirname $(node -e "console.log(require.resolve('x/package.json',{paths:['p']}))")); sed -n "\${n},$((n+32))p" $f;`,
  `node -e "console.log(1)"; sed -n "\${n},$((n+32))p" $f;`, `node x.mjs; sed -n "\${a},\${b}p" f`, `node x.mjs; sed -n "$((n-5)),$((n+5))p" "$f" | head -3`,
  `node x.mjs && sed -n "$a,\${b}p" f; echo done`, `d=$(node -e "console.log(1)"); sed -n "\${n},$((n+32))p" $f`,
];
// the word function in a quoted search pattern is no function definition: it switched the print reading off (REDEFINES_PRINT)
const functionWord = [
  `d=$(node -e "console.log(1)"); sed -n "\${n},$((n+32))p" $f; grep -n "function x" $d/u.js | head -12`,
  `node x.mjs; F=$(echo a); echo "$F"; grep -n "function" f`, `node x.mjs; F=$(echo a | awk '{print}'); echo "$F"; grep 'a function b' f`,
];
// a function defined where a command starts keeps the reading off: its body may be a command that prints nothing it says
const functionDefined = [
  `node x.mjs; F=$(echo a); function echo { eval "$1"; }; echo "$F"`, `function echo { eval "$1"; }; node x.mjs; F=$(echo a); echo "$F"`,
  `node x.mjs; F=$(echo a); if true; then function echo { eval "$1"; }; fi; echo "$F"`, `node x.mjs; F=$(echo a); echo() { eval "$1"; }; echo "$F"`,
];
// a sed script that can do more than print (e, w, r write or run), a substitution inside the address, a variable as the whole script, other flags
const sedRefused = [
  `node x.mjs; sed -n "\${n}e id" f`, `node x.mjs; sed -n "\${n},\${m}p;1e id" f`, `node x.mjs; sed -n "\${n},$(id)p" f`,
  `node x.mjs; sed -n "\${n},$((n+32))p" f; "\${n}" pr merge 5`, `node x.mjs; sed -n "$x" f`, `node x.mjs; sed -n "\${n},\${m}pe" f`,
  `node -e 'require("child_process").execSync(\`\${g} pr merge 5\`)'; sed -n "\${n},$((n+32))p" $f`,
];

const refused = [
  // a program that starts a process, its template a shell command
  `node -e 'require("child_process").execSync(\`\${g} pr merge 5\`)'; F=$(echo a | awk '{print}'); echo "$F"`,
  `python3 -c 'import os; os.system(f"{g} pr merge 5")'; F=$(echo a | awk '{print}'); echo "$F"`,
  // the variable as the command, not as echo's argument
  `node x.mjs; F=$(echo a | awk '{print}'); "$F" pr merge 5`, `node x.mjs; F=$(echo a | awk '{print}'); $F pr merge 5`,
  `d=$(node -e "console.log(1)"); $d pr merge 5`,
  `node x.mjs; F=$(echo a | awk '{print}'); echo "$F"; eval "$F"`, `node x.mjs; F=$(echo a | awk '{print}'); echo "$F"; bash -c "$F"`,
  // an echo inside the substitution is no echo of the line, and a payload string after the echo is read
  `node x.mjs; F=$(echo "$G"); $F pr merge 5`, `node x.mjs; F=$(echo a); echo "$F" | sh`, `node x.mjs; F=$(echo a); echo "$F" > x.sh; sh x.sh`,
];
// merging is the lead's: the same strings, for the seats that may not merge
const seatsRefused = [`node x.mjs; F=$(echo a | awk '{print}'); gh pr merge 5; echo "$F"`, `d=$(node -e "console.log(1)"); gh pr merge 5; echo "$d"`];

test('#7518: echo "$F" beside a $( ) substitution in a command that names node is data', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of allowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
});

test('#7518: a print-only sed -n address string with braced names and arithmetic is data', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of sedAllowed) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
});

test('#7518: the word function in a quoted pattern does not switch the print reading off', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const c of functionWord) { const r = ask(c, role); if (!r.allow) shut.push(`${role}: ${c} -> ${r.reason?.slice(0, 80)}`); }
  assert.deepEqual(shut, []);
  const open: string[] = [];
  for (const role of ROLES) for (const c of functionDefined) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7518: a sed script that can run or write, and a payload beside it, stay refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of sedRefused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7518: a payload beside the substitution, the variable as a command, and merges stay refused', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const c of refused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  for (const role of ROLES.filter((r) => r !== 'lead')) for (const c of seatsRefused) if (ask(c, role).allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7518: a long command with many substitutions is judged in linear time', () => {
  const long = `node x.mjs; ${Array.from({ length: 300 }, (_, i) => `F${i}=$(echo a | awk '{print}')`).join('; ')}; echo "$F1"`;
  const t = Date.now();
  ask(long, 'builder');
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`);
});
