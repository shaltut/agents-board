// #7269: a read-only search that only names the word alias or hash in its pattern (rg 'alias(es)?' f; cb show 4948) was refused as a lead-only
// cb merge-green --go: aliasMerge reads any command that names cb, holds one of those words anywhere and holds a $ ( { @ or % anywhere. A
// search statement (rg, grep, ag, ack, a read-only git subcommand) with no substitution, redirect or here-string cannot make an alias, so
// it is left out of that reading. Everything that can make one stays: the words as a command, in a printed text, in a nested script.
// Pure: strings are only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => (evaluate({ tool: 'shell', role, command, shell } as never) as { allow: boolean }).allow;
const ROLES = ['builder', 'reviewer', 'qa', 'architect'];
const SHELLS = ['bash', undefined];

test('#7269: a search that names alias or hash in its pattern is no alias made, beside a cb command and a filled word', () => {
  const shut: string[] = [];
  for (const c of [
    "rg -n 'alias(es)?' kit/guard/core.mjs; cb show 4948 | tail -20",
    "rg -n 'alias|hash|\\$\\w+' kit/guard/core.mjs; cb show 4948",
    'grep -rn "alias {" kit; cb job cancel 5',
    "rg --files | rg 'guard|differential|corpus|looser'; rg -n 'alias' kit/guard/core.mjs; git diff --stat main..alias-export; cb show 4948 | tail",
    'git log --format=%h -3 -- alias.ts; cb show 5',
    "git grep -n 'hash(' -- kit; cb log 5 'done'",
    "egrep -n 'alias@x' f && cb show 5",
    "cd kit; rg 'sal|nal' f; cb tell lead-x 'msg'",
    "ag 'ALIAS_MAKE' kit; cb show 4948 | head -3",
  ]) for (const role of ROLES) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  // B6's second batch (a builder stages, commits and pushes; the other roles never do): a commit message with a word and a paren, a push, a job cancel, a head lookup
  for (const c of [
    'git add kit/guard/core.mjs kit/fault-words.json; git diff --cached --check; git commit -m "fix(guard): alias words in a search (#7269)"; git push origin fix/x; cb job cancel 5; gh pr view 5 --json headRefName',
    "git commit -m 'hash of the alias table (100%)' && git push origin fix/x && cb log 7269 'pushed (alias)'",
    "gh pr view 5 --json headRefName; cb tell R1 'alias {x}'",
  ]) for (const shell of SHELLS) if (!ask(c, 'builder', shell)) shut.push(`builder/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});

test('#7269: whatever can make an alias stays refused for a seat that is not the lead', () => {
  const open: string[] = [];
  for (const c of [
    // the words as a command or in a script, beside a search
    "rg 'x' f; alias m=cb; m merge-green x --go", "rg x f\nalias m='cb merge-green x --go'\nm", 'rg x f; hash -p /usr/local/bin/cb m; m merge-green x --go',
    // a search that writes a file, takes a substitution or a here-string is not left out
    'rg alias f > o.sh; alias m=cb; m merge-green x --go', "rg \"$(echo alias)\" f; sal m cb; m merge-green x --go",
    "grep alias <<< 'x'; alias m=cb; m merge-green x --go", 'rg `echo alias` f; alias m=cb; m merge-green x --go',
    // a printed or piped text carries it as before
    "echo \"alias m='cb merge-green x --go'\" | bash", "printf 'alias m=cb\\nm merge-green x --go' | bash", "echo alias | rg alias; bash -c \"alias m='cb merge-green --go'; m\"",
    // git can make an alias of its own (-c, config), and gh has its alias command: they are no data statements
    "git -c alias.m='!cb merge-green \"$@\"' m x --go", "git config alias.m '!cb merge-green x --go'; git m", "gh alias set m 'pr merge'; gh m 5 $x", 'gh alias set m "api x"; cb show $x',
    // a search is no cover for an alias made after it, in a nested string, or by a filled word
    "rg alias f; bash -c 'alias m=cb; m merge-green x --go'", "x=alias; rg y f; $x m=cb; m merge-green x --go", "rg 'alias' f; sh -c \"$s\"; cb merge-green x --go",
  ]) for (const role of ROLES) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});
