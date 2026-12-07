// #7077: a node, deno or bun script read from a quoted heredoc reaches the interpreter as written, so a backtick there opens a JS
// template, data whose ${...} fields the script fills in, not a shell. Ruby and perl run a backtick string as a shell command, and
// a shell runs the backticks of a bare heredoc or a double-quoted -e string: those stay refused. Pure: each string is only asked
// of the guard, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') =>
  evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const LINE = 'out.push(`${read("a.txt")} of ${total}`);';
const body = (header: string, ...lines: string[]) => `${header}\n${lines.join('\n')}\nEOF`;
const JS = ["node <<'EOF'", "node - a.json <<'EOF'", "node --input-type=module - <<'EOF'", "deno <<'EOF'", "bun - <<'EOF'",
  "cd 'a dir' && node <<'EOF'", 'node <<"EOF"'];

test('#7077: a JS template whose first field the script fills in is data in a quoted node, deno or bun heredoc', () => {
  const allowed = [
    ...JS.map((h) => body(h, LINE)),
    body("node <<'EOF'", 'lines.push(`${k} = ${v}`);', 'const s = `${name} of ${total}`;'),
    body("node <<'EOF'", "const fs = require('fs');", 'for (const f of files) out.push(`${f.name} is ${f.size}`);', "fs.writeFileSync('o.txt', out.join('\\n'));"),
  ];
  assert.deepEqual(allowed.filter((c) => !ask(c).allow).map((c) => `${c} :: ${ask(c).reason?.slice(0, 120)}`), []);
});

test('#7077: backticks a shell or the interpreter runs, and a string the shell fills in, stay refused', () => {
  const refused = [
    // ruby and perl run a backtick string as a shell command (fail closed: the program word is filled at run time)
    body("ruby <<'EOF'", LINE), body("perl <<'EOF'", LINE), body("ruby <<'EOF'", 'x = `#{g} pr merge 5`'),
    body("perl <<'EOF'", 'my $x = `${g} pr merge 5`;'),
    // a bare delimiter or a double-quoted -e string: bash runs the backticks itself
    body('node <<EOF', 'x = `$g pr merge 5`;'), 'node -e "x = `$g pr merge 5`"',
    // in JS a double- or single-quoted string's ${a} is its text: a shell that runs it fills it in
    body("node <<'EOF'", 'require("child_process").execSync("${g} pr merge 5");'),
    body("node <<'EOF'", "require('child_process').execSync('$g pr merge 5');"),
    // what the template holds besides the field is judged as before
    body("node <<'EOF'", 'require("child_process").execSync(`${dir} && eval $Y`);'),
    body("node <<'EOF'", 'require("child_process").execSync(`${dir} && git push origin main`);'),
    // the field is still read as git by the push rules
    body("node <<'EOF'", 'const g = "git";', 'require("child_process").execSync(`${g} push origin main`);'),
    body("deno <<'EOF'", 'new Deno.Command("sh", { args: ["-c", `${g} push origin main`] }).outputSync();'),
    // a template left open in the body runs past the delimiter: what follows is shell, read as before
    ...['', '\n# `'].map((end) => `node <<'EOF'\nx = \`a\nEOF\npython3 - <<'P'\nimport os\nos.system("""\n\${g} pr merge 5\n""")\nP${end}`),
  ];
  assert.deepEqual(refused.filter((c) => ask(c).allow), []);
  // a force push is refused for the lead too, as typed
  assert.equal(ask(body("node <<'EOF'", 'require("child_process").execSync(`${g} push -f origin feat`);'), 'lead').allow, false);
});
