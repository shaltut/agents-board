import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7368: a file the command writes and then runs is judged as code (#7198). The statements were cut at ; and newline without reading a # comment, so
// the words after a ; inside a comment ("# note; [with] {plain}") became a statement whose first word starts with [ or {: a computed runner, which
// may run any file the command wrote. A comment is text: its ; cuts nothing. A # that is not a comment (quoted, or glued to a word) still cuts.
type V = { allow: boolean; reason?: string };
const run = (command: string, role: string, shell?: string): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const SHELLS = [undefined, 'bash', 'powershell'];
const MERGE = 'gh pr merge 5';
const WRITE = `cat > a <<'EOF'\n${MERGE}\nEOF`;

test('#7368: a ; inside a # comment cuts no statement', () => {
  const shut: string[] = [];
  for (const head of ['echo x # note; [with]', 'echo x # note; {plain}', 'echo x # note; [with] {plain} words', "echo \"a # b\" 'c <<' # a comment; [with] {plain} words", 'true # ; $x', 'ls # a; b\\n; c']) {
    for (const c of [`${head}\n${WRITE}`, `${head}\n${WRITE}\nls`, `${WRITE.replace(MERGE, 'git reset --hard')}\n${head}`, `${head}\n${WRITE.replace(MERGE, 'git reset --hard')}`]) {
      for (const role of ROLES) for (const shell of SHELLS) {
        const v = run(c, role, shell);
        if (!v.allow && /writes and then runs/.test(v.reason ?? '')) shut.push(`${role} ${shell ?? 'unnamed'}: ${JSON.stringify(c).slice(0, 90)}`);
      }
    }
  }
  assert.deepEqual(shut, []);
});

test('#7368: a # that is no comment still cuts, and the line after a comment runs', () => {
  const open: string[] = [];
  for (const c of [
    // R2 (PR 804): a # inside ${ } or a backtick pair or $( ) is no comment: the ; after it cuts and the next word runs the file
    `${WRITE}\n: \${y:- #}; \${R:-sh} a`, `${WRITE}\n: \${y/ #/z}; \${R:-sh} a`, `${WRITE}\n: \${y: #}; \${R:-sh} a`, `${WRITE}\n: \`true #\`; sh a`,
    `${WRITE}\n: \${y:- #}; [x] a`, `${WRITE}\n: $(true #\n); sh a`, `${WRITE}\n: \${y:- #}; sh a`,
    `${WRITE}\necho "x # y"; sh a`, `${WRITE}\necho 'x # y'; sh a`, `${WRITE}\necho x#y; sh a`, `${WRITE}\necho x # c\nsh a`, `${WRITE}\necho x # c; sh a\nsh a`,
    `${WRITE}\n# c\nsh a`, `${WRITE}\ntrue # c\nbash a`, `${WRITE}\necho "\\" # y"; sh a`,
  ]) for (const role of ROLES) for (const shell of SHELLS) if (run(c, role, shell).allow) open.push(`${role} ${shell ?? 'unnamed'}: ${JSON.stringify(c).slice(0, 90)}`);
  assert.deepEqual(open, []);
});
