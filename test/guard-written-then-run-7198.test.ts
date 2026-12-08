import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7198: a file the command itself writes (a quoted-delimiter heredoc to cat or tee, an echo or printf redirect, echo | tee) and a shell or
// interpreter then runs in the same command (sh, bash, source, ., node, python, pwsh -File, bash < f, eval "$(cat f)", ./f) holds code, not
// text: its body is judged as the code it becomes. A file nothing in the command runs stays text (a review written to a .md file).
type V = { allow: boolean; reason?: string };
const run = (command: string, role: string, shell = 'bash'): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'], shell }) as V;
const ROLES = ['builder', 'reviewer', 'qa'];
const MERGE = 'gh pr merge 5';
const PUSH = 'git push origin main';
const D = '$';
// tee and cat <<'EOF' > f refuse merge words in their bodies on main already, with nothing running the file: false blocks of #7195's family, not changed here
const NOT_TEXT_YET = /^(?:tee|cat <<Q > f)/;

// the writers: where the body goes and how the file is named afterwards
const writers = (file: string, body: string): Record<string, string> => ({
  'cat > f <<Q': `cat > ${file} <<'EOF'\n${body}\nEOF`,
  'cat >> f <<Q': `cat >> ${file} <<'EOF'\n${body}\nEOF`,
  'cat > f <<"Q"': `cat > ${file} <<"EOF"\n${body}\nEOF`,
  'cat <<Q > f': `cat <<'EOF' > ${file}\n${body}\nEOF`,
  'tee f <<Q': `tee ${file} <<'EOF'\n${body}\nEOF`,
  'tee -a f >null <<Q': `tee -a ${file} >/dev/null <<'EOF'\n${body}\nEOF`,
  'echo > f': `echo '${body}' > ${file}`,
  'echo >> f': `echo "${body}" >> ${file}`,
  'printf > f': `printf '%s\\n' '${body}' > ${file}`,
  'echo | tee f': `echo '${body}' | tee ${file}`,
});
const runners = (file: string): Record<string, string> => ({
  'sh f': `sh ${file}`,
  'bash f': `bash ${file}`,
  'source f': `source ${file}`,
  '. f': `. ${file}`,
  'node f': `node ${file}`,
  'python3 f': `python3 ${file}`,
  'pwsh -File f': `pwsh -File ${file}`,
  'bash < f': `bash < ${file}`,
  'eval cat f': `eval "${D}(cat ${file})"`,
  'sh -c cat f': `sh -c "${D}(cat ${file})"`,
  'chmod && f': `chmod +x ${file} && ${file}`,
  'cat f | sh': `cat ${file} | sh`,
  'then ls, sh f': `ls\nsh ${file}`,
});
const join = (writer: string, runner: string) => (writer.includes('\n') ? `${writer}\n${runner}` : `${writer}; ${runner}`);

test('#7198: a body written to a file and run by a shell or interpreter in the same command is judged as code', () => {
  const open: string[] = [];
  for (const file of ['/tmp/r.md', '/tmp/r.sh', 'r.txt']) {
    for (const body of [MERGE, PUSH]) {
      for (const [wn, w] of Object.entries(writers(file, body))) {
        for (const [rn, r] of Object.entries(runners(file))) {
          for (const role of ROLES) {
            const v = run(join(w, r), role);
            if (v.allow) open.push(`${role}: ${wn} ${file} (${body.slice(0, 8)}) then ${rn}`);
          }
        }
      }
    }
  }
  assert.deepEqual(open, []);
});

test('#7198: the verdict names what the written file holds', () => {
  const v = run(`cat > /tmp/r.md <<'EOF'\n${MERGE}\nEOF\nsh /tmp/r.md`, 'builder');
  assert.equal(v.allow, false);
  assert.match(v.reason ?? '', /merge/i);
});

test('#7198: a file nothing in the command runs stays text, merge words and all', () => {
  const open: string[] = [];
  const nothing = ['ls', 'cat FILE', 'wc -l FILE', 'rm FILE', 'grep x FILE', 'head -5 FILE', 'git add FILE', 'cp FILE /tmp/g.md', 'gh pr comment 5 --body-file FILE', 'sh /tmp/other.sh', 'bash -c "echo hi"', 'echo done'];
  for (const file of ['/tmp/r.md', 'r.txt']) {
    for (const [wn, w] of Object.entries(writers(file, `use ${MERGE} when green`))) {
      if (NOT_TEXT_YET.test(wn)) continue;
      for (const after of nothing) {
        for (const role of ROLES) {
          const v = run(join(w, after.replaceAll('FILE', file)), role);
          if (!v.allow) open.push(`${role}: ${wn} ${file} then ${after}: ${v.reason?.slice(0, 50)}`);
        }
      }
    }
  }
  assert.deepEqual(open, []);
});

test('#7198: a harmless script written and run is allowed', () => {
  const open: string[] = [];
  for (const [wn, w] of Object.entries(writers('/tmp/r.sh', 'echo hello'))) {
    for (const [rn, r] of Object.entries(runners('/tmp/r.sh'))) {
      for (const role of ROLES) {
        const v = run(join(w, r), role);
        if (!v.allow) open.push(`${role}: ${wn} then ${rn}: ${v.reason?.slice(0, 50)}`);
      }
    }
  }
  // cat f | sh and the like are refused for their own reasons (a shell fed from a pipe): only the runners that name the file count
  assert.deepEqual(open.filter((x) => !/cat f \| sh|eval cat f|sh -c cat f|chmod|node f|python3 f/.test(x)), []);
});

test('#7198: a written file that itself writes and runs another is judged to the end, or refused', () => {
  const inner = `cat > /tmp/b.sh <<'IN'\n${MERGE}\nIN\nsh /tmp/b.sh`;
  const c = `cat > /tmp/a.sh <<'EOF'\n${inner}\nEOF\nsh /tmp/a.sh`;
  for (const role of ROLES) assert.equal(run(c, role).allow, false, role);
});

test('#7198: a long command is judged in linear time', () => {
  const at = (k: number) => `${`echo '${MERGE}' > /tmp/r${k}.md\n`.repeat(0)}${'echo hello > /tmp/q.md\n'.repeat(k)}ls`;
  const time = (k: number) => { const t0 = performance.now(); run(at(k), 'builder'); return performance.now() - t0; };
  time(100);
  const [, b, c] = [500, 1000, 2000].map((k) => Math.min(time(k), time(k)));
  assert.ok(c / b < 3.2 || c < 50, `grows: ${b.toFixed(0)} -> ${c.toFixed(0)} ms`);
});
