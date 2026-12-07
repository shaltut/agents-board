import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7100: since PR 558 (#6946) the word env in `grep env "$f"` was read as the launcher env, and "$f" as the program it runs.
// After a grep, the word is a pattern and "$f" a file name. env as a command (alone, after a launcher, a pipe or a separator)
// still runs its variable, and stays refused.
const judge = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role });

test('#7100: env is a pattern, and the variable a file, after grep', () => {
  for (const role of ['builder', 'lead', 'reviewer']) {
    for (const c of ['grep env "$f"', 'grep env $f', 'grep -n env "$f" a.txt', 'grep -rn env "$f"', 'egrep env "$f"', 'fgrep -i env "$f"',
      'grep -c env "$0"', 'cd x && grep env "$f"', 'grep -E env "${f}"', 'cat a | grep env "$f"']) assert.equal(judge(c, role).allow, true, `${role}: ${c}`);
  }
});

test('#7100: env as a command that runs a variable stays refused', () => {
  for (const c of ['env "$x"', 'env $x', 'FOO=1 env "$x"', 'sudo env "$x"', 'xargs env "$x"', 'timeout 5 env "$x"', 'grep env a; env "$x"',
    'grep env a && env "$x"', 'grep env a | env "$x"', 'x=$(cat c); env "$x"', 'echo x | env "$x"', 'grep x f | xargs env $x',
    'grep env "$f"; $x', 'grep env "$f" && "$x"', 'nohup env "$x"', 'ssh h env "$x"',
  ]) assert.equal(judge(c).allow, false, c);
});
