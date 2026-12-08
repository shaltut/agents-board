// #7187 (B4): a $( ) or a backtick pair inside a double-quoted string ran past the rules when single quotes surrounded it:
// echo "x '$(gh pr merge 5)'" merged. In bash (and PowerShell) a single quote inside double quotes is a plain character, so the
// substitution is expanded and run; the scan that read the string's contents read the apostrophes as quotes. The substitutions of a
// double-quoted word are read as code, whatever apostrophes stand around them. Judged with evaluate(), never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, ...(shell ? { shell } : {}), protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const SHELLS = [undefined, 'bash', 'powershell'] as const;
const M = 'gh pr merge 5', P = 'git push origin main';

test('#7187: a substitution in a double-quoted word is run whatever single quotes surround it', () => {
  const refused = [
    `echo "x '$(${M})'"`, `echo "pwsh -c '$(${M})'"`, 'echo "x \'`' + M + '`\'"', 'M="bash -c \'`' + M + '`\'"; echo "$M"', `M="x '$(${M})'"; echo "$M"`,
    `echo "'$(${M})'"`, `echo "a ' b '$(${M})' c '"`, `echo "it's '$(${M})'"`, `echo "x '$(echo "'$(${M})'")'"`, `echo "x '$(echo y; ${M})'"`,
    `bash -c "echo '$(${M})'"`, `printf '%s' "x '$(${M})'"`, `echo "x '$(${P})'"`, 'echo "x \'`' + P + '`\'"', `echo "'$(${P})' it's"`,
    // R1 on PR 693: a double-quoted part of a longer word, after text, an option name, a quoted part, or beside another string
    `echo a"x '$(${M})'"`, `echo "x '$(${M})'"b`, `echo --x="y '$(${M})'"`, `echo 'a'"x '$(${M})'"`, `echo "a"'b'"x '$(${M})'"`, `echo "p"" '$(${M})'"`,
    `echo "q '$(date)'""r '$(${M})'"`, `echo x"'$(${M})'"y`, 'echo a"x \'`' + M + '`\'"b', `echo ~"x '$(${M})'"`, `cmd --opt="it's '$(${P})'"`,
    `echo $'a'"x '$(${M})'"`, `echo "a"$(echo "'$(${M})'")`,
    `cat <<< "x '$(${M})'"`, `echo "x '$(echo 'a' | ${M})'"`, `echo "$(echo 'a'; echo "'$(${M})'")"`,
  ];
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer', 'qa']) for (const shell of SHELLS) for (const c of refused) {
    if (ask(c, role, shell).allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7187: text, a quote that does open (inside a substitution, or around the whole word) and an escaped dollar stay allowed', () => {
  const allowed = [
    `echo "it's $(date) fine"`, `echo "x '$(date)'"`, `echo "$(echo '${M}')"`, `echo "x '\\$(${M})'"`, `echo 'x $(${M})'`, `echo "$(echo 'x' '$(${M})')"`,
    `cb log 1 "it's $(date)"`, `echo "don't '$(date)' ok"`, `echo "it's fine; ${M} is text"`, `echo "x '${M}'"`, `echo "$(printf '%s' 'a b')" 'it'"'"'s'`,
    `echo "$(echo "it's")"`, `echo "$(cat <<'EOF'\nit's text\nEOF\n)"`,
    // a string that is part of a word, with a harmless substitution
    `echo a"it's $(date)"b`, `echo --x="y '$(date)'"`, `echo 'a'"it's $(date)"`,
  ];
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer', 'qa']) for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, role, shell);
    if (!r.allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c)} :: ${String(r.reason).slice(0, 70)}`);
  }
  assert.deepEqual(wrong, []);
});
