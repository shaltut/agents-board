// #6622: in bash a backtick substitution inside double quotes runs, like $( ). The fresh-environment and scheduler rules read the $( ) form
// of echo "x $(at now)" but not the backtick form of it, so the scheduler (or sudo, tmux new -d, batch) started unseen. Every role is asked the
// same: the substitution forms are refused wherever the hook says bash or says nothing; PowerShell, where the backtick is the escape
// character, is read as before; text that only prints the words (no substitution) stays allowed. Pure: every string is only asked of the guard.
import { cpuNow } from './guard-timing.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const TICK = '`';
const wrap = (body: string) => `echo "x ${TICK}${body}${TICK}"`;
const LAUNCHERS = ['at now', 'batch', 'sudo ls', 'tmux new -d ls', 'systemd-run ls', 'crontab mycron', 'su -c ls', 'screen -dm ls', 'schtasks /create /tn x /tr y'];

test('#6622: a launcher in a backtick substitution inside double quotes is refused for every role (bash and an unnamed shell)', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of ['bash', undefined]) for (const body of LAUNCHERS) {
    for (const cmd of [wrap(body), `echo "${TICK}${body}${TICK}"`, `printf '%s' "a ${TICK}${body}${TICK} b"`, `x="a ${TICK}${body}${TICK}"`, `cat f > "${TICK}${body}${TICK}"`]) {
      if (ask(cmd, role, shell).allow) open.push(`${role}/${shell}: ${cmd}`);
    }
  }
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6622: the same refused where the substitution is wrapped, nested or escaped inside the double quotes', () => {
  const open: string[] = [];
  const forms = [`bash -c 'echo "x ${TICK}at now${TICK}"'`, `echo "a $(echo "b ${TICK}at now${TICK}")"`, `echo "a ${TICK}echo \${TICK}at now\${TICK}${TICK}"`, `echo "it's ${TICK}at now${TICK}"`, `echo 'q' "${TICK}at now${TICK}"`, `timeout 5 echo "x ${TICK}at now${TICK}"`, `echo ok && echo "x ${TICK}at now${TICK}" | cat`];
  for (const role of ROLES) for (const c of forms) if (ask(c, role, 'bash').allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6622: printed-only forms stay allowed: no substitution, single quotes, and PowerShell where the backtick is the escape', () => {
  const ok = ['echo "x at now"', `echo '${TICK}at now${TICK}'`, `echo "x ${TICK}date${TICK}"`, `echo "${TICK}git status${TICK}"`, 'echo "x $(date)"', `echo "unclosed ${TICK}at now"`, `echo "it's at now" '${TICK}'`];
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
  for (const role of ROLES) for (const body of LAUNCHERS) assert.equal(ask(wrap(body), role, 'powershell').allow, true, `${role}/powershell: ${wrap(body)}: ${ask(wrap(body), role, 'powershell').reason}`);
});

test('#6622: the $( ) forms stay refused, and a long run of backticks is judged in time', () => {
  for (const role of ROLES) for (const body of LAUNCHERS) assert.equal(ask(`echo "x $(${body})"`, role, 'bash').allow, false, `${role}: ${body}`);
  const t = cpuNow();
  for (const c of [`echo "${TICK.repeat(20000)}"`, `echo "${`\${TICK}`.repeat(20000)}"`, `echo "${`${TICK} `.repeat(10000)}`]) ask(c, 'builder', 'bash');
  assert.ok(cpuNow() - t < 5000, `took ${cpuNow() - t} ms`);
});

test('#6622: a $( ) with no space in its word is read too ("$(batch)" runs batch), and a harmless one is not', () => {
  for (const role of ROLES) {
    for (const c of ['echo "$(batch)"', 'x="$(batch)"', 'cat f > "$(batch)"', 'echo "a$(batch)"', `echo "${TICK}batch${TICK}"`]) assert.equal(ask(c, role, 'bash').allow, false, `${role}: ${c}`);
    for (const c of ['echo "$(atq)"', 'echo "$(date)"', 'x="$(pwd)"', `echo "${TICK}pwd${TICK}"`]) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
  }
});

// what a quoted heredoc holds is the reader's text: a Python script or a note with markdown backticks in double quotes runs nothing in bash
const NL = '\n';
test('#6622: backticks in a quoted heredoc body that no shell reads are text, as before', () => {
  const ok = [`python3 - <<'EOF'${NL}s = "serves it at ${TICK}https://x/mcp${TICK}"${NL}EOF`, `python3 - <<'EOF'${NL}s = "- ${TICK}batch${TICK} jobs, then ${TICK}herdr pane run${TICK}"${NL}EOF`,
    `cat > notes.md <<'EOF'${NL}"look at ${TICK}wsl${TICK} and ${TICK}at${TICK}"${NL}EOF`, `python3 - <<-"PY"${NL}\tx = "at ${TICK}at now${TICK}"${NL}\tPY${NL}echo done`];
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role, 'bash').allow, true, `${role}: ${c}: ${ask(c, role, 'bash').reason}`);
});

test('#6622: a comment, a heredoc body or a shift does not hide a later substitution, and a heredoc a shell reads is read', () => {
  const sub = `echo "x ${TICK}at now${TICK}"`;
  const forms = [`# it's fine${NL}${sub}`, `ls # don't${NL}${sub}`, `cat <<'EOF'${NL}it's${NL}EOF${NL}${sub}`, `cat <<EOF${NL}say "hi${NL}EOF${NL}${sub}`, `echo $((1<<2))${NL}${sub}`,
    `bash <<'EOF'${NL}${sub}${NL}EOF`, `cat <<'EOF' | sh${NL}${sub}${NL}EOF`, `/bin/bash -s <<'EOF'${NL}${sub}${NL}EOF`, `echo a#b "${TICK}at now${TICK}"`];
  const open: string[] = [];
  for (const role of ROLES) for (const c of forms) if (ask(c, role, 'bash').allow) open.push(`${role}: ${c}`);
  assert.deepEqual(open, [], 'these are allowed');
});

test('#6622: many heredocs, on one line or nested in shell heredocs, are judged in time', () => {
  const many = Array.from({ length: 4000 }, (_, i) => `<<D${i}`).join(' ');
  const lines = Array.from({ length: 4000 }, (_, i) => `cat <<D${i}${NL}x${NL}D${i}`).join(NL);
  const nested = `${Array.from({ length: 300 }, (_, i) => `sh <<'N${i}'`).join(NL)}${NL}echo "${TICK}date${TICK}"${NL}${Array.from({ length: 300 }, (_, i) => `N${299 - i}`).join(NL)}`;
  for (const c of [`cat ${many}${NL}echo "${TICK}date${TICK}"`, `${lines}${NL}echo "${TICK}date${TICK}"`, nested]) {
    const t = cpuNow();
    ask(c, 'builder', 'bash');
    assert.ok(cpuNow() - t < 8000, `took ${cpuNow() - t} ms`);
  }
});
