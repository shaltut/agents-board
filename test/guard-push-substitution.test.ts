// #6303 (found in the PR 415 review, on main): a git push to main that a double-quoted substitution hands to a shell is not read
// as a push. In bash -c "$(echo "git push origin main")" the inner quotes start afresh, so bash runs git push origin main; the
// guard's word reader pairs the first inner " with the outer one and sees the glued word $(echo git, so the push rule found no
// git. The seat-variable and secret rules read the same shapes; the push rule alone did not. Every $( ) (and <( ), >( )) is now
// also read as the command text it is, quotes starting afresh inside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const P = 'git push origin main';

test('#6303: a push to main handed to a shell by a double-quoted substitution is refused like a plain push', () => {
  const rows = [
    `bash -c "$(echo "${P}")"`,
    `bash -c "$(echo "x; ${P}")"`,
    `sh -c "$(echo "${P}")"`,
    `sh <<< "$(echo "${P}")"`,
    `sh <<< "$(echo "x; ${P}")"`,
    `sh <<< "$(echo "echo hi; ${P}")"`,
    `bash <<< "$(printf "%s" "${P}")"`,
    `bash -c "$(echo "git push origin HEAD:main")"`,
    `x="$(echo "${P}")"; eval "$x"`,
    `ssh host "$(echo "${P}")"`,
    `bash -c "$(echo "$(echo "${P}")")"`,
    `bash <(echo "${P}")`,
    `sh < <(echo "${P}")`,
    `bash -c "$(printf '%s\\n' "${P}")"`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
  for (const c of rows.slice(0, 3)) assert.match(ask(c).reason ?? '', /protected branch main|push/, c);
});

test('#6303: a substitution that does not push, and prose in a message, are still allowed', () => {
  const rows = [
    `echo "$(date)"`,
    `x="$(cd "/tmp" && pwd)"`,
    `git log -1 --format="$(echo "%h")"`,
    `git commit -m "$(cat <<'EOF'\nthe fix: git push origin main was refused\nEOF\n)"`,
    `bash -c "$(echo "git status")"`,
    `git push origin "feat/x" && echo "$(git rev-parse HEAD)"`,
    `echo "$(( 1 + 2 ))"`,
    `cb tell lead "pushed: $(git rev-parse --short HEAD) on feat/x"`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});

test('#6303: many substitutions are read in linear time', () => {
  const time = (c: string) => { let best = Infinity; for (let i = 0; i < 2; i++) { const t = performance.now(); ask(c); best = Math.min(best, performance.now() - t); } return best; };
  const seq = (n: number) => 'echo "$(date)" '.repeat(n);
  const nest = (n: number) => 'echo "$('.repeat(n) + 'x' + ')"'.repeat(n);
  for (const [name, make] of [['sequence', seq], ['nested', nest]] as const) {
    const small = time(make(1500)), big = time(make(6000));
    assert.ok(big < Math.max(small * 10, 400), `${name}: 4x the substitutions took ${Math.round(big)} ms against ${Math.round(small)} ms`);
  }
});
