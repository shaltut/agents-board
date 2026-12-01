import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5324: Windows drops the dots and blanks that end a path segment, so PowerShell and cmd write the fenced file through
// them. Held in every shell: a bash seat reaches both (pwsh -c, cmd /c). Only judged, never run.
const ask = (command: string, shell: string | undefined, role = 'builder') => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] });
const wrong = (refused: string[], allowed: string[]) => {
  const out: string[] = [];
  for (const role of ['builder', 'reviewer', 'lead']) {
    for (const shell of ['powershell', 'bash', undefined]) {
      out.push(...refused.filter((c) => ask(c, shell, role).allow).map((c) => `${role} ${shell}: must refuse: ${c}`));
      out.push(...allowed.filter((c) => !ask(c, shell, role).allow).map((c) => `${role} ${shell}: must allow: ${c}`));
    }
  }
  return out;
};

test('#5324: a trailing dot or blank on a write target does not pass the fence', () => {
  const refused = [
    'Set-Content ".claude/settings.json." x', "Set-Content '.claude/settings.json.' x", 'Set-Content .claude/settings.json. x', '"x" > .claude/settings.json.', "'x' >> .claude\\settings.json..",
    'Set-Content -Path .claude\\settings.local.json. -Value x', 'Set-Content ".claude/settings.json. ." x', 'Set-Content ".claude/settings.json . " x', 'Set-Content .claude./settings.json. x',
    'Remove-Item .claude/settings.json.', 'Copy-Item x.json ~/.claude/settings.json.', 'Set-Content .claude/settings.json.::$DATA x', 'gi .claude/settings.json. | Remove-Item',
    'Set-Content .claude/set*.json. x', 'Set-Content .claude/s*.json. x', 'Set-Content .claude/sett?ngs.json. x', 'Set-Content .claud?/settings.json. x', 'cd .claude; Set-Content settings.json. x', 'cmd /c "echo x > .claude\\settings.json."', 'cmd /c copy x .claude\\settings.json.',
    'cmd /c del .claude\\settings.json...', 'pwsh -c "Set-Content .claude/settings.json. x"', '[IO.File]::WriteAllText(".claude/settings.json.", "x")',
  ];
  const allowed = [
    'Get-Content ".claude/settings.json."', 'cat .claude/settings.json.', 'Set-Content .claude/settings.json.bak x', 'Set-Content docs/settings.json. x', 'Set-Content notes.json. x',
    'Set-Content .claude/skills/a.md. x', '"x" > settings.json.',
  ];
  assert.deepEqual(wrong(refused, allowed), []);
});

test('#5324: the other fenced files are held with a trailing dot too', () => {
  const refused = [
    'Set-Content .codex/hooks.json. x', 'Set-Content .codex./config.toml. x', 'Set-Content .codex/AGENTS.md. x', 'Set-Content .agents/hooks.json. x', 'Set-Content .agents./skills./a.md. x',
    'Set-Content opencode.json. x', 'Set-Content .opencode./plugins./a.ts. x', 'Set-Content .opencode/opencode.json. x', 'Set-Content tui.json. x', 'Set-Content .pi./settings.json. x',
    'Set-Content ~/.gemini./settings.json. x', 'Set-Content ~/.config./opencode./a.json. x', 'Set-Content C:\\ProgramData.\\opencode.\\opencode.json. x', 'Set-Content ~/.claude-board./guard/core.mjs. x',
    'Set-Content .git/config. x', 'Set-Content .git./hooks./pre-commit. x', '"x" > .git/config.', 'Set-Content .git/config.worktree. x', 'Set-Content .git/worktrees./a/config. x',
    'Set-Content .git/hooks. x', 'Set-Content ~/.gitconfig. x', 'Set-Content ~/.config./git./config. x', 'cmd /c "echo x > .git\\config."',
    // a blank that ends a segment, inside quotes
    'Set-Content ".claude /settings.json" x', 'Set-Content ".claude. /settings.json. " x', 'Set-Content ".codex /hooks.json" x', 'Set-Content ".git /config" x', 'Set-Content ".git/config . " x',
  ];
  assert.deepEqual(wrong(refused, ['Set-Content .gitignore. x', 'Set-Content src/config.toml. x']), []);
});

test('#5324: long runs of dots after a fenced name are read in linear time', () => {
  const time = (c: string) => {
    const from = performance.now();
    ask(c, 'powershell');
    return performance.now() - from;
  };
  const slow: string[] = [];
  for (const [name, make] of [['dots', (k: number) => 'Set-Content .claude/settings.json' + '.'.repeat(100000 * k) + 'x y'], ['names and dots', (k: number) => 'Set-Content .claude/settings' + '.json..'.repeat(15000 * k) + 'x y'],
    ['dotted words', (k: number) => 'Set-Content ' + '.claude/settings.json..x '.repeat(4000 * k) + 'y'], ['git dots', (k: number) => 'Set-Content .git/config' + '.'.repeat(100000 * k) + 'x y']] as const) {
    let t1 = time(make(1)), t2 = time(make(2));
    for (let again = 1; again < 3 && t2 >= 300 && t2 / Math.max(t1, 20) > 3.2; again++) { t1 = Math.min(t1, time(make(1) + ' '.repeat(again))); t2 = Math.min(t2, time(make(2) + ' '.repeat(again))); }
    if (t2 >= 300 && t2 / Math.max(t1, 20) > 3.2) slow.push(`${name}: ${Math.round(t1)} ms, ${Math.round(t2)} ms at twice the size`);
  }
  assert.deepEqual(slow, []);
});
