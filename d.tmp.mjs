import { evaluate } from './kit/guard/core.mjs';
for (const c of ["bash -c 'gh pr merge 5'", "bash -cv 'gh pr merge 5'", "bash -cv 'git push origin main'", "bash -c 'gh pr merge 5'", "bash -lc 'gh pr merge 5'", "bash -cv 'gh pr merge 5 --squash'"])
  console.log(evaluate({tool:'shell',command:c,role:'builder'}).allow, c);
