// #7148 (bundle 770): a message written through a quoted heredoc, "$(cat <<'EOF' ... EOF)", is text. The PowerShell reflection rule (#6629, for a
// role that may not merge) read the whole command, so the words of a message that name a reflection method (shell, invoke, provider,
// createinstance, gettype) beside the $( of the substitution were refused in a PowerShell or unnamed shell: "unset CB_AGENT in that seat's shell".
// What runs stays refused, beside the message too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const doc = (body: string, head = 'gh pr create --base main --title "t" --body') => `${head} "$(cat <<'EOF'\n## What\n${body}\nEOF\n)"`;
const SHELLS = [undefined, 'bash', 'powershell'] as const;

test('#7148: reflection words in a message heredoc are text', () => {
  const prose = ["unset CB_AGENT in that seat's shell, or run cb relay --agent <kind>", 'a shell, or run it', 'we invoke the provider, then gettype and createinstance by hand',
    'add-type is a PowerShell word, new-object too'];
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of SHELLS) for (const p of prose) for (const head of [undefined, 'git commit -m', 'cb log 1']) {
    if (role === 'reviewer' && head !== 'cb log 1') continue; // a reviewer opens no pull request and commits nothing (the role rules', not this one)
    const r = ask(doc(p, head), role, shell);
    if (!r.allow) wrong.push(`${role} ${shell ?? 'unnamed'} ${head ?? 'gh pr create'}: ${p} :: ${String(r.reason).slice(0, 60)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#7148: a reflection call is still refused, beside a message heredoc or in a body that runs', () => {
  const call = '[Activator]::CreateInstance([type]$x)';
  const refused = [
    call, `${doc('text')}; ${call}`, `${call}; ${doc('text')}`,
    // the body runs: an unquoted delimiter expands it, a shell reads it
    doc(`$(${call})`).replace("<<'EOF'", '<<EOF'), `pwsh -c '${call}'`, `echo x | pwsh -c "${call}"`,
    `gh pr create --body "$(${call})"`,
  ];
  const wrong: string[] = [];
  for (const role of ['builder', 'reviewer']) for (const shell of ['powershell', undefined] as const) for (const c of refused) {
    if (ask(c, role, shell).allow) wrong.push(`${role} ${shell ?? 'unnamed'}: ${JSON.stringify(c)}`);
  }
  assert.deepEqual(wrong, []);
});
