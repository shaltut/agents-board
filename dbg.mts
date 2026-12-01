import { evaluate } from './kit/guard/core.mjs';
const rows = [
  `GIT_PAGER='git push origin main'; git log`,
  `export GIT_PAGER='git push origin main'`,
  `export GIT_PAGER='git push origin main' && git log`,
  `declare -x GIT_PAGER='git push origin main'; git log`,
  `$env:GIT_PAGER='git push origin main'`,
  `Set-Item env:GIT_PAGER 'git push origin main'; git log`,
  `export GIT_PAGER="git push origin main"; git log`,
  `export A=1 GIT_PAGER='git push origin main'; git log`,
];
for (const c of rows) { const r = evaluate({ tool: 'shell', role: 'builder', command: c, protectedBranches: ['main'] } as never); console.log(r.allow, c.slice(0, 70), String((r as any).reason ?? '').slice(0, 110)); }
