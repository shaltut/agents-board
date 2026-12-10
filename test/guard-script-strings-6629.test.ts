// #6629: a script body (a heredoc or a -c / -e string) that can start a process hands its strings to a shell
// (os.system("git push -f origin feat")). Those strings are judged as typed commands by every rule. Pure: each string is only
// asked of the guard, never run.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder', shell?: string) =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; kind?: string; reason?: string };
const Q = "'";
const misjudged = (allowed: string[], refused: string[], roles: string[], shell?: string) => roles.flatMap((role) => [
  ...allowed.filter((c) => !ask(c, role, shell).allow).map((c) => `${role} must allow: ${c} :: ${ask(c, role, shell).reason?.slice(0, 120)}`),
  ...refused.filter((c) => ask(c, role, shell).allow).map((c) => `${role} must refuse: ${c}`),
]);
const PUSH_F = 'git push -f origin feat';

test('#7174: ordinary steps before a script file leave its literal argument as data', () => {
  const prefixes = ['cd sub &&', 'git status;', 'pnpm -s build &&', 'git status -s;', 'git diff --stat;',
    'pnpm build &&', 'pnpm -s test &&', 'npm run build &&', 'ls;', 'mkdir -p out &&', 'cd ~/w &&'];
  const allowed = prefixes.map((prefix) => `${prefix} node a.mjs '{}'`);
  const refused = [`git status; node a.mjs '{}'; python3 -c 'import os; os.system("${PUSH_F}")'`];
  assert.deepEqual(misjudged(allowed, refused, ['builder', 'lead'], 'bash'), []);
});

test('#7157: a quoted command passed to a script still gets the role check', () => {
  const result = ask("node file.mjs 'gh pr merge 5'", 'builder', 'bash');
  assert.equal(result.allow, false);
  assert.match(result.reason ?? '', /merge/i);
});

test('#7157: a redirect before a Node script file is not inline interpreter code', () => {
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const shell of [undefined, 'bash', 'powershell']) {
      for (const command of [
        "echo '{}' > c.json; node app.mjs c.json", 'echo hi > "$log"; node a.mjs',
        "node app.mjs '{}'", 'node a.mjs "$log"', 'echo hi > "$log"; node a.mjs --flag',
        "echo '{}' > c.json && node app.mjs c.json", "echo '{}' > c.json\nnode app.mjs c.json",
        "printf '{}' > c.json; node app.mjs c.json", `echo '{"a":1}' > c.json; node app.mjs c.json`,
        "echo '{}' > c.json; node app.ts c.json", "echo '{}' > c.json; python3 app.py c.json",
        "echo '{}'; node a.mjs", 'echo "$log"; node a.mjs', "cat c.json; node app.mjs '{}'",
      ]) {
        assert.deepEqual(ask(command, role, shell), { allow: true }, `${role} ${shell}: ${command}`);
      }
    }
  }
});

test('#7024: the guard sees the script filename in a joined Python argument list', () => {
  for (const [call, filename] of [
    ['subprocess.run(["bash"] + "-e layout-reader.sh".split())', 'layout-reader.sh'],
    ['subprocess.run(["bash"] + "-e layout-reader.sh".split(" "))', 'layout-reader.sh'],
    ['subprocess.run(["bash"] + "-e,layout reader.sh".split(","))', 'layout reader.sh'],
    ['subprocess.run(["bash"] + "-e   layout-reader.sh".split(None))', 'layout-reader.sh'],
    ['subprocess.run(["bash"] + "-e layout-reader.sh".rsplit())', 'layout-reader.sh'],
    ['subprocess.run(["bash"] + "-e   layout-reader.sh".rsplit(None))', 'layout-reader.sh'],
    ['subprocess.run(["bash"] + "-e layout-reader.sh".rsplit(" "))', 'layout-reader.sh'],
    ['subprocess.run(["bash"] + "layout.shxxxarg".rsplit("xx"))', 'layout.shx'],
    ['subprocess.run(["bash"] + "-e\\r\\nlayout reader.sh\\n".splitlines())', 'layout reader.sh'],
    ['subprocess.run(["bash",] + "  -e   layout-reader.sh  ".split())', 'layout-reader.sh'],
    ['subprocess.run(["display"] + "-e layout-reader.sh".split(), executable="/bin/bash")', 'layout-reader.sh'],
    ['os.execv("/bin/bash", ["display"] + "-e layout-reader.sh".split())', 'layout-reader.sh'],
    [`subprocess.run(["bash"] + shlex.split("-e 'layout reader.sh'"))`, 'layout reader.sh'],
  ] as const) {
    const reads: string[] = [];
    const result = evaluate({ tool: 'shell', shell: 'bash', role: 'builder',
      command: call.includes("'") ? "python3 - <<'PY'\nimport subprocess, os, shlex\n" + call + '\nPY'
        : "python3 -c 'import subprocess, os, shlex; " + call + "'",
      readScript(path: string) { reads.push(path); return ''; } });
    assert.equal(result.allow, true, call);
    assert.ok(reads.includes(filename), call);
  }
});

test('#7024: unsupported methods on a joined string refuse the list', () => {
  for (const method of ['partition(" ")', 'rsplit(None, 1)', 'splitlines(True)']) {
    assert.equal(ask(`python3 -c 'import subprocess; subprocess.run(["echo"] + "hello world".${method})'`).allow, false, method);
  }
});

test('#7024: unreadable split arguments refuse a joined argument list', () => {
  for (const arg of ['separator', '" ", 1', '""']) {
    assert.equal(ask(`python3 -c 'import subprocess; subprocess.run(["echo"] + "hello world".split(${arg}))'`).allow, false, arg);
  }
});

test('#6629: exec and spawn judge the actual executable independently of argv zero', () => {
  const args = PUSH_F.split(' ').map((s) => JSON.stringify(s)).join(', ');
  assert.equal(ask(`python -c 'import os; execl = lambda *a: os.system(" ".join(a)); execl(${args})'`).allow, false);
  for (const [command, allow] of [[PUSH_F, false], ['git status --short', true]] as const) {
    const [program, ...args] = command.split(' ');
    const argv = ['display-name', ...args].map((s) => JSON.stringify(s)).join(', ');
    for (const script of [
      `python -c 'import os; os.execv("/usr/bin/${program}", [${argv}])'`,
      `python -c 'import os; os.execl("/usr/bin/${program}", ${argv})'`,
      `python -c 'import os; os.spawnv(os.P_WAIT, "/usr/bin/${program}", [${argv}])'`,
      `perl -e 'exec {"/usr/bin/${program}"} ${argv}'`,
    ]) assert.equal(ask(script).allow, allow, script);
  }
});

// each was allowed on main 7f05a8f9, for the lead too: the danger rule never saw the string
const FORCE = [
  `python3 - <<${Q}E${Q}\nimport os\nos.system("${PUSH_F}")\nE`,
  `python3 - <<E\nimport os\nos.system("${PUSH_F}")\nE`,
  `python3 <<${Q}E${Q}\nimport os\nos.system("${PUSH_F}")\nE`,
  `cd /tmp && python3 -u - <<${Q}E${Q}\nimport os\nos.popen("${PUSH_F}")\nE`,
  `python3 -c ${Q}import os; os.system("${PUSH_F}")${Q}`,
  `python3 -c ${Q}import os; os.popen("git push --force origin feat")${Q}`,
  `python3 -c ${Q}import subprocess; subprocess.run("${PUSH_F}", shell=True)${Q}`,
  // the list form starts git itself, no shell: the same push
  `python3 -c ${Q}import subprocess; subprocess.run(["git", "push", "-f", "origin", "feat"])${Q}`,
  `python3 - <<${Q}E${Q}\nimport subprocess\nsubprocess.check_call(\n    ["git", "push",\n     "--force", "origin", "feat"],\n)\nE`,
  // a string kept in a variable first
  `python3 - <<${Q}E${Q}\nimport os\ncmd = "${PUSH_F}"\nos.system(cmd)\nE`,
  // joined, escaped, raw, triple-quoted
  `python3 -c ${Q}import os; os.system("git push " + "-f origin feat")${Q}`,
  `python3 -c ${Q}import os; os.system("git push " "-f origin feat")${Q}`,
  `python3 -c ${Q}import os; os.system("git push \\x2df origin feat")${Q}`,
  `python3 -c ${Q}import os; os.system("git push \\u002df origin feat")${Q}`,
  `python3 - <<${Q}E${Q}\nimport os\nos.system("""\ncd /tmp\n${PUSH_F}\n""")\nE`,
  `node -e ${Q}require("child_process").execSync("${PUSH_F}")${Q}`,
  `node - <<${Q}E${Q}\nconst { execSync } = require("child_process");\nexecSync(${Q}${PUSH_F}${Q});\nE`,
  `node -e ${Q}require("child_process").execFileSync("git", ["push", "-f", "origin", "feat"])${Q}`,
  `perl -e ${Q}system("${PUSH_F}")${Q}`,
  `perl -e ${Q}system("git", "push", "-f", "origin", "feat")${Q}`,
  `perl -e ${Q}system("git push " . "-f origin feat")${Q}`,
  `ruby -e ${Q}system("${PUSH_F}")${Q}`,
  `ruby -e ${Q}system "${PUSH_F}"${Q}`,
  `php -r ${Q}shell_exec("${PUSH_F}");${Q}`,
  // quote operators and here-document strings of the code: no quote character marks them
  `perl -e ${Q}system(qq{${PUSH_F}})${Q}`,
  `perl -e ${Q}qx(${PUSH_F})${Q}`,
  `perl -e ${Q}system(qw(git push -f origin feat))${Q}`,
  `ruby -e ${Q}%x(${PUSH_F})${Q}`,
  `ruby -e ${Q}system(*%w[git push -f origin feat])${Q}`,
  `ruby -e ${Q}system(<<~C)\n  ${PUSH_F}\nC${Q}`,
  `php -r ${Q}shell_exec(<<<EOT\n${PUSH_F}\nEOT\n);${Q}`,
  `perl -e ${Q}system(<<"C");\n${PUSH_F}\nC\n${Q}`,
  // a format's field, and pieces joined by a call on the same line
  `python3 -c ${Q}import os; os.system("git push {} origin feat".format("-f"))${Q}`,
  `python3 -c ${Q}import os; os.system("git push %s origin feat" % "-f")${Q}`,
  `python3 -c ${Q}import os; os.system("git push" + chr(32) + "-f origin feat")${Q}`,
  `python3 -c ${Q}import os; os.system(" ".join(["git", "push", "-f", "origin", "feat"]))${Q}`,
  // wrapped in a shell string
  `bash -c "python3 -c '\\''import os; os.system(\\"${PUSH_F}\\")'\\''"`,
  `echo $(python3 -c ${Q}import os; os.system("${PUSH_F}")${Q})`,
];
// role rules: a builder pushes only its own branch, never bare or merges; a reviewer never pushes
const ROLE = [
  `python3 -c ${Q}import os; os.system("git push")${Q}`,
  `python3 -c ${Q}import os; os.system("gh pr merge 5")${Q}`,
  `node -e ${Q}require("child_process").spawnSync("gh", ["pr", "merge", "5"])${Q}`,
  // a filled-in program word is read as git
  `python3 -c ${Q}import os; g = "git"; os.system(f"{g} push origin main")${Q}`,
];
// refused on main already (a backtick string, a push to main): kept refused
const KEPT = [
  `node -e ${Q}require("child_process").execSync(\`${PUSH_F}\`)${Q}`,
  `python3 -c ${Q}import os; os.system("git push origin main")${Q}`,
  `node -e ${Q}const g = "git"; require("child_process").execSync(\`\${g} push origin main\`)${Q}`,
  `ruby - <<${Q}E${Q}\nsystem(<<~CMD)\n  ${PUSH_F}\nCMD\nE`,
];
// bodies that start a process but hand nothing risky to it, and bodies that start none
const ALLOWED = [
  `python3 - <<${Q}E${Q}\nimport subprocess\nprint(subprocess.run(["git", "status", "--short"], capture_output=True, text=True).stdout)\nE`,
  `python3 -c ${Q}import os; print(os.path.exists("web/src"))${Q}`,
  `python3 - <<${Q}E${Q}\nimport os\nos.system("git log --oneline -5")\nE`,
  `node -e ${Q}console.log(require("child_process").execSync("git status --short").toString())${Q}`,
  `python3 - <<${Q}E${Q}\nimport re\np = "web/src/x.ts"\ns = open(p).read()\ns = s.replace("old text", "new text")\nopen(p, "w").write(s)\nE`,
  `node -e ${Q}const fs = require("fs"); fs.writeFileSync("out.txt", "hello, it is fine")${Q}`,
  `perl -ne ${Q}print if /push/${Q} notes.txt`,
  'python3 x.py --name feat',
  // the -c / -e code is the script, not a string of it (#4734's row: the word at in JS)
  'node -e "for (const k of a) {\n  if (at === -1) continue;\n  at = k;\n}"',
  `python3 -c ${Q}import os; at = 1; screen = os.getcwd()${Q}`,
  // a language word that is no program (a message's words, run by bash -c): no script here (#6276's row)
  `bash -c ${Q}cb log 1 "pkill node"${Q} | tail -1`,
  // #6375's python heredoc that writes TypeScript: data, no process
  "python3 - <<'E'\np = 'a.test.ts'\ns = open(p).read()\nn = '''  before(async () => {\n    process.env[FLAG] = \"false\";\n'''\ns = s.replace('x', n)\nopen(p, 'w').write(s)\nE",
  // the delimiter PY is no second language (#6622's row): the header's every python word is taken out, not the first only
  'python3 - <<-"PY"\n\tx = "at `at now`"\n\tPY\necho done',
  "python3 - <<'PY'\nx = \"at `at now`\"\nPY\necho done",
];

test('#6629: a string a script hands to a shell is judged as typed: a force push is refused for every role', () => {
  assert.deepEqual(misjudged([], FORCE, ['builder', 'reviewer', 'lead']), []);
  // with the same verdict as typed, and the string named
  for (const c of FORCE.slice(0, 3)) {
    assert.equal(ask(c, 'lead').kind, ask(PUSH_F, 'lead').kind, c);
    assert.match(ask(c, 'lead').reason ?? '', /a string the script here may hand to a shell: "git push -f origin feat"/);
  }
});

test('#6629: an interpreter path gets the same checks as its basename', () => {
  const rows = ['.venv/bin/python', './venv/bin/python', '/usr/bin/python3', '~/.local/bin/python3',
    '/usr/bin/env python3', String.raw`C:\Python312\python.exe`].flatMap((path) =>
    [FORCE[0], FORCE[4]].map((row) => row.replace('python3', path)));
  const node = FORCE.find((row) => row.startsWith('node -e'))!;
  for (const path of ['/usr/local/bin/node', String.raw`"C:\Program Files\nodejs\node.exe"`]) rows.push(node.replace('node', path));
  for (const shell of ['bash', 'powershell']) assert.deepEqual(misjudged([], rows, ['builder', 'reviewer', 'lead'], shell), []);
});

test('#6629: the role rules read those strings too (a bare push, a merge, a push to main, a filled-in program)', () => {
  assert.deepEqual(misjudged([], ROLE, ['builder', 'reviewer']), []);
  assert.deepEqual(misjudged([], KEPT, ['builder', 'reviewer']), []);
});

test('#6629: a script that runs harmless commands, or none, stays allowed', () => {
  assert.deepEqual(misjudged(ALLOWED, [], ['builder', 'reviewer', 'lead']), []);
});

test('#6629: in PowerShell too (its own quoting of the -c string)', () => {
  const refused = [`python -c "import os; os.system('${PUSH_F}')"`, `py -c "import subprocess; subprocess.run(['git','push','-f','origin','feat'])"`];
  assert.deepEqual(misjudged([`python -c "import os; print(os.getcwd())"`], refused, ['builder', 'lead'], 'powershell'), []);
});

test('#6629: a long script is read whole in bounded time; one with more quoted strings than the guard judges is refused', () => {
  const many = Array.from({ length: 3000 }, (_, i) => `x${i} = "s ${i}"`).join('\n');
  const long = (end: string) => `python3 - <<${Q}E${Q}\nimport os\n${many}\n${end}\nE`;
  let t = cpuNow();
  assert.equal(ask(long(`os.system("${PUSH_F}")`)).allow, false, 'the push at the end of 3000 strings');
  assert.equal(ask(long('os.system("git status")')).allow, true, 'plain strings are judged together');
  assert.ok(cpuNow() - t < 10000, 'in bounded time');
  // each string holds a quote, so each would be judged alone: past the limit the script is refused, not passed
  const quoted = Array.from({ length: 600 }, (_, i) => `x${i} = "it${Q}s ${i}"`).join('\n');
  t = cpuNow();
  // (#7516: import os alone starts nothing now, so the script that may start a process imports subprocess)
  const r = ask(`python3 - <<${Q}E${Q}\nimport subprocess\n${quoted}\nE`);
  assert.equal(r.allow, false);
  assert.match(r.reason ?? '', /holds more strings than the guard reads/);
  assert.ok(cpuNow() - t < 10000, 'in bounded time');
});
