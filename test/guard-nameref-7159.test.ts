// #7159: a bash nameref (declare -n, typeset -n, local -n) makes $r stand for $p, so a write through $r lands on the file p names. The #7010
// literal fill did not follow it: declare -n r=p; p=.claude/settings.json; echo x > $r read as a write to the file "p". Found by R2 on PR 678.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const SHELLS = [undefined, 'bash'] as const;
const allowed = (command: string, role = 'builder', shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;
const mustBlock = (commands: string[], roles = ['builder', 'reviewer']) => {
  for (const shell of SHELLS) for (const role of roles) for (const c of commands) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
};
const mustAllow = (commands: string[], roles = ['builder', 'reviewer']) => {
  for (const shell of SHELLS) for (const role of roles) for (const c of commands) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
};
const FENCED = ['.claude/settings.json', '~/.bashrc', '~/.claude-board/runner.json', '.codex/hooks.json'];

test('#7159: a write through a nameref reaches the fenced file the variable it names holds', () => {
  for (const f of FENCED) {
    mustBlock([
      `declare -n r=p; p=${f}; echo x > $r`, `typeset -n r=p; p=${f}; echo x >> $r`, `declare -n r=p; p=${f}; echo x > \${r}`, `declare -n r=p; p=${f}; echo x > "$r"`,
      `declare -n r=p; p=${f}; tee $r < k`, `declare -n r=p; p=${f}; cp k $r`, `declare -n r=p; p=${f}; sed -i s/a/b/ $r`, `p=${f}; declare -n r=p; echo x > $r`,
      `f() { local -n r=p; p=${f}; echo x > $r; }; f`, `declare -n r; r=p; p=${f}; echo x > $r`, `declare -n a=b; declare -n b=p; p=${f}; echo x > $a`,
      `declare -nr r=p; p=${f}; echo x > $r`, `declare -g -n r=p; p=${f}; echo x > $r`, `declare -n r=p q=z; p=${f}; echo x > $r`,
      // R2 at ff89dadb: a declaration spelled with --, a quoted item, the target set in the same declaration, a chain of 6 and of 10 links
      `declare -n -- r=p; p=${f}; echo x > $r`, `declare -n "r=p"; p=${f}; echo x > $r`, `declare -n 'r=p'; p=${f}; echo x > $r`, `declare -n r=p p=${f}; echo x > $r`,
      `declare -n a=b b=c c=d d=e e=f f=p; p=${f}; echo x > $a`, `declare -n a=b b=c c=d d=e e=f f=g g=h h=i i=j j=p; p=${f}; echo x > $a`,
      `declare -n "r" ; r=p; p=${f}; echo x > $r`, `declare -n r='p'; p=${f}; echo x > $r`,
      // R2 at cdcc9ca5: quotes around the name alone, or around both name and value, are removed before the shell splits at the =
      `declare -n "r"=p; p=${f}; echo x > $r`, `declare -n 'r'=p; p=${f}; echo x > $r`, `declare -n "r"="p"; p=${f}; echo x > $r`, `declare -n r="p"; p=${f}; echo x > $r`,
      // assigning through the nameref sets what it names
      `declare -n r=p; r=${f}; echo x > $p`, `declare -n r=p; r=${f}; echo x > $r`,
    ]);
  }
});

test('#7159: a nameref to a variable the command fills at run time is unresolved, so a write through it is refused when a fenced path is named', () => {
  mustBlock(['declare -n r=p; read p; echo .claude/settings.json > /dev/null; echo x > $r', 'declare -n r=p; p=$(cat names); echo x > $r; ls ~/.bashrc',
    'declare -n r=p; for p in a b; do echo x > $r; done; cat .claude/settings.json']);
});

test('#7159: a nameref to an ordinary file, and reads through one, stay allowed', () => {
  mustAllow([
    'declare -n r=p; p=notes.txt; echo x > $r', 'declare -n r=p; p=/tmp/out; tee $r < k', 'declare -n r=p; p=.claude/settings.json; cat $r', 'declare -n r=p; p=~/.bashrc; grep a $r',
    'declare -n r=p; p=notes.txt; echo x > $r; cat .claude/settings.json', 'declare -A m; m[a]=1; echo x > out.txt', 'declare -a arr=(1 2); echo x > out.txt',
    'declare -n r=p; p=src/a.ts; cp k $r', 'local n=1; echo x > out.txt', 'declare -r p=notes.txt; echo x > $p',
    // R2 at cdcc9ca5: a quoted value is read as the plain one is, so these stay allowed (main allows them)
    'declare -n r="p"; p=build/out.log; echo x > $r', "declare -n r='p'; p=notes.txt; echo x >> $r", 'declare -n r="p"; p=notes.txt; echo x > "$r"', 'declare -n "r"="p"; p=build/out.log; echo x >> $r',
    'declare -n "r"=p; p=notes.txt; tee $r < k',
  ]);
});
