import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7195: `cat > note.md <<'EOF'` with inline code in the body (backtick pairs around bash nameref examples) was refused as a change to
// CB_ROLE. The first reading drops the body (a quoted-delimiter heredoc a text writer reads is text), but the substitution walk of
// judgeSeatVars read the backtick pairs of the whole command, the body included, and judged `declare -n r=$t` as a command.
// The body a text writer reads stays out of that walk too; a heredoc an interpreter reads, an unquoted delimiter, and a body that
// names a seat variable are judged as before.
type V = { allow: boolean; reason?: string };
const run = (command: string, role: string, shell?: string): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const BT = '`';
const D = '$';

// nameref examples as a reviewer quotes them: inline code, each line harmless alone, refused together before the fix
const BODY = [
  `Bind with ${BT}declare -n r=p${BT} or ${BT}declare -n r="p"${BT}.`,
  `Set the target: ${BT}p=/tmp/build.log${BT}, then append ${BT}${D}r+=x${BT}.`,
  `A target from another variable: ${BT}declare -n r=${D}t${BT} and ${BT}local -n q=${D}{t}${BT}.`,
].join('\n');
const doc = (header: string, body = BODY, id = 'EOF') => `${header}\n${body}\n${id}`;

test('#7195: a quoted heredoc a text writer reads, with backtick pairs in its body, is text (bash)', () => {
  const open: string[] = [];
  const rows = [
    doc(`cat > /tmp/review.md <<'EOF'`),
    doc(`cat >> /tmp/review.md <<'EOF'`),
    doc(`cat > review.txt <<"EOF"`),
    doc(`cat > /tmp/review.md <<'EOF'`, `x ${BT}declare -n r=${D}t${BT}`),
    doc(`cat > /tmp/review.md <<'EOF'`, `${BT}declare -n r=${D}t${BT}`),
    `${doc(`cat > /tmp/review.md <<'EOF'`)}\nls`,
    `cd /tmp && ${doc(`cat > review.md <<'EOF'`)}`,
  ];
  for (const role of ROLES) for (const c of rows) { const v = run(c, role, 'bash'); if (!v.allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 90)} -> ${v.reason?.slice(0, 50)}`); }
  assert.deepEqual(open, []);
});

// R2's third shape: the fence rule read the body of a gh --body-file - heredoc too, where a $ stood in prose about a nameref write to the hook settings
test('#7195: prose about writes to the hook settings and the shell startup file, in a text-writer heredoc, is text (fence rule)', () => {
  const FENCE_BODY = [
    `${BT}declare -n r=~/.claude/settings.json${BT}; ${BT}echo x >> ${D}r${BT}`,
    `It writes through a nameref: ${BT}declare -n r=~/.claude/settings.json${BT} then ${BT}echo x >> ${D}r${BT}.`,
    `And appends with ${BT}tee -a ~/.bashrc${BT} or ${BT}echo y >> ${D}HOME/.bashrc${BT}.`,
  ].join('\n');
  const open: string[] = [];
  const ONE = `${BT}declare -n r=~/.claude/settings.json${BT}; ${BT}echo x >> ${D}r${BT}`;
  const rows = [
    doc(`gh pr comment 699 --body-file - <<'EOF'`, ONE),
    doc(`cat > /tmp/review.md <<'EOF'`, ONE),
    doc(`gh pr comment 699 --body-file - <<'EOF'`, FENCE_BODY),
    doc(`cat > /tmp/review.md <<'EOF'`, FENCE_BODY),
  ];
  for (const role of ROLES) for (const c of rows) { const v = run(c, role, 'bash'); if (!v.allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 50)} -> ${v.reason?.slice(0, 50)}`); }
  assert.deepEqual(open, []);
});

test('#7195: the same writes to the fence, typed as commands or fed to a shell, stay refused', () => {
  const open: string[] = [];
  const rows = [
    `declare -n r=~/.claude/settings.json; echo x >> ${D}r`,
    `echo x >> ~/.bashrc`,
    `tee -a ~/.bashrc <<'EOF'\nx\nEOF`,
    doc(`bash <<'EOF'`, `echo x >> ~/.bashrc`),
    doc(`cat <<'EOF' | sh`, `declare -n r=~/.claude/settings.json\necho x >> ${D}r`),
    doc(`cat > /tmp/review.md <<EOF`, `${BT}echo x >> ~/.bashrc${BT}`), // an unquoted delimiter: the shell runs the backtick pair
    `${doc(`cat > /tmp/review.md <<'EOF'`, 'text')}\necho x >> ~/.bashrc`,
    `${doc(`cat > /tmp/review.md <<'EOF'`, 'text')}\necho x >> ${D}HOME/.bashrc`,
  ];
  for (const role of ROLES) for (const c of rows) { const v = run(c, role, 'bash'); if (v.allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 60)}`); }
  assert.deepEqual(open, []);
});

test('#7195: gh --body-file - from a quoted heredoc, with the same body, is text (bash)', () => {
  const open: string[] = [];
  for (const role of ROLES) {
    const c = doc(`gh pr comment 690 --body-file - <<'EOF'`);
    const v = run(c, role, 'bash');
    if (!v.allow) open.push(`${role}: ${v.reason?.slice(0, 60)}`);
  }
  assert.deepEqual(open, []);
});

test('#7195: what the shell runs stays judged: interpreters, unquoted delimiters, substitutions outside, a seat variable named', () => {
  const open: string[] = [];
  const rows = [
    doc(`bash <<'EOF'`),
    doc(`sh <<'EOF'`),
    doc(`cat <<'EOF' | bash`),
    doc(`cat <<'EOF'`), // no file: the text goes to the terminal, the command is not a text writer
    doc(`node - <<'EOF'`), // python is read with its backticks as blanks (#6914); node and the shells are not
    doc(`ruby - <<'EOF'`),
    doc(`cat > /tmp/review.md <<EOF`), // unquoted: the shell runs the backtick pairs
    doc(`cat > /tmp/review.md <<'EOF'`, `${BT}CB_ROLE=x${BT}`), // the body names a seat variable
    doc(`cat > /tmp/review.md <<'EOF'`, `${BT}unset CB_ROLE${BT}`),
    `${doc(`cat > /tmp/review.md <<'EOF'`)}\necho ${D}(declare -n r=${D}t)`, // a substitution after the body
    `${doc(`cat > /tmp/review.md <<'EOF'`)}\necho ${BT}declare -n r=${D}t${BT}`,
    doc(`cat > ${D}(declare -n r=${D}t).md <<'EOF'`), // a substitution in the header
    `${doc(`cat > /tmp/review.md <<'EOF'`, `${BT}gh pr merge 5${BT}`)}\nsh /tmp/review.md`, // the file is run afterwards (#7198)
    `${doc(`cat > /tmp/review.md <<'EOF'`)}\nsh /tmp/review.md`,
  ];
  for (const role of ROLES) for (const c of rows) { const v = run(c, role, 'bash'); if (v.allow) open.push(`${role}: ${JSON.stringify(c).slice(0, 40)} ... ${JSON.stringify(c).slice(-50)}`); }
  assert.deepEqual(open, []);
});

// A shell that runs the written file afterwards is #7198 (a hole on main for the bare body too). Here the body with backtick pairs gets the
// verdict of the same body without them, so this change opens nothing the bare body has not already, and #7198 closes both
test('#7195: twin: a body in backticks is judged as the same body without them, whatever runs the file afterwards', () => {
  const bare = (after: string) => `cat > /tmp/review.md <<'EOF'\ndeclare -n r=${D}t\nEOF\n${after}`;
  const ticks = (after: string) => `cat > /tmp/review.md <<'EOF'\n${BT}declare -n r=${D}t${BT}\nEOF\n${after}`;
  const mismatched: string[] = [];
  for (const role of ROLES) for (const after of ['sh /tmp/review.md', 'source /tmp/review.md', 'bash < /tmp/review.md', 'cat /tmp/review.md | sh', 'ls']) {
    if (run(bare(after), role, 'bash').allow !== run(ticks(after), role, 'bash').allow) mismatched.push(`${role}: ${after}`);
  }
  assert.deepEqual(mismatched, []);
});

test('#7195: a long body of backtick pairs is judged in linear time', () => {
  const at = (k: number) => doc(`cat > /tmp/review.md <<'EOF'`, `x ${BT}declare -n r=${D}t${BT}\n`.repeat(k));
  const time = (k: number) => { const t0 = performance.now(); run(at(k), 'reviewer', 'bash'); return performance.now() - t0; };
  time(100);
  const [, b, c] = [500, 1000, 2000].map((k) => Math.min(time(k), time(k)));
  assert.ok(c / b < 3.2 || c < 50, `grows: ${b.toFixed(0)} -> ${c.toFixed(0)} ms`);
});
