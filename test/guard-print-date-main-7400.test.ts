// #7400: a printed string that starts with a substitution ("$(date -u +%FT%TZ) main x") was read as a command when the print's output
// went on to a file or a pipe: $(date) as a program the shell fills in, so a git alias, and main as the branch it names. What a
// substitution in a printed string prints is printed, never run, wherever the print goes. Still refused: that text when a shell runs it
// (piped to sh, sourced, run as $( ), eval, a script run after it is written), and a substitution that itself runs git.
// Pure: commands are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (role: string, command: string, readScript?: () => string) => evaluate({ tool: 'shell', command, role, shell: 'bash', freshShell: true,
  protectedBranches: ['main'], cwd: '/w/p', ...(readScript ? { readScript } : {}) } as never) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'architect', 'lead'];
const FN = 'now() { date -u +%FT%TZ; }\n';

test('#7400: a print that starts with a substitution and names main is no git command, into a file or a pipe, typed or as script text', () => {
  const shut: string[] = [];
  for (const text of [
    'echo "$(date -u +%FT%TZ) main x: no merged PR" | tee -a "$LOG"', 'echo "$(date -u +%FT%TZ) main x" >> /tmp/x.log',
    'echo "$(date) main" > /tmp/x.log', 'echo "$(whoami) main" 2>/dev/null >> l', 'printf "$(date) main x\\n" >> /tmp/x.log',
    'echo "$(date) main $(cat f)" >> l', 'x=$(echo "$(date) main x" | tee -a l)',
    // a function's name in the substitution, in a script that also reads git (the lead's merge script)
    `${FN}echo "$(now) main is not the tested state"`, `${FN}echo "$(now) main is not the tested state" >> "$LOG"`,
    `${FN}h=$(git rev-parse HEAD)\nif [ "$h" != "$t" ]; then echo "$(now) main is not the tested state" | tee -a "$LOG" >&2; exit 1; fi`,
  ]) for (const role of ROLES)
    for (const [how, v] of [['typed', ask(role, text)], ['script', ask(role, 'bash x.sh', () => `${text}\n`)]] as const)
      if (!v.allow) shut.push(`${role} ${how}: ${JSON.stringify(text)}: ${String(v.reason).slice(0, 60)}`);
  assert.deepEqual(shut, []);
});

test('#7400: the printed text is still refused where a shell runs it, and a substitution that runs git still counts', () => {
  const open: string[] = [];
  const P = '"$(echo git) push origin main"';
  for (const text of [
    `echo ${P} | sh`, `echo ${P} | tee x.sh | bash`, `echo ${P} |& bash`, `echo ${P} > >(bash)`, `echo ${P} | source /dev/stdin`,
    `echo ${P} > x.sh; bash x.sh`, `echo ${P} > x.sh && source x.sh`, `echo ${P} >> ~/.bashrc`, `$(echo ${P})`, `\`echo ${P}\``,
    `eval "$(echo ${P})"`, `bash <(echo ${P})`, `printf -v v ${P}; $v`, `v=$(echo ${P}); $v`, `eval "$(date) main x" >> l`,
    'echo "$(git push origin main)" >> l', 'echo "$($g push origin main) x" >> l', '"$(date)" push origin main', '$(date) push origin main',
    'now() { git push origin main; }\necho "$(now) x" >> l', `${FN}echo "$(now) push origin main" | sh`, 'p() { git push origin "$1"; }\np "$(now) main"',
    'alias g="git push origin"\necho "$(now) main" >> l\ng main', 'echo "$(now) main" >> l\ngit push origin main',
  ]) for (const role of ROLES) if (ask(role, text).allow) open.push(`${role}: ${JSON.stringify(text)}`);
  assert.deepEqual(open, []);
});
