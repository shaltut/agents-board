import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

test('#7128: parameter defaults in a command name are refused for every bash role', () => {
  for (const role of ROLES) {
    const ask = (command: string) => evaluate({ tool: 'shell', shell: 'bash', role, command });
    for (const name of ['ec${part:-ho}', 'ec${part-ho}', 'ec${part:=ho}', '${part:-ec}ho']) {
      assert.equal(ask(name + ' sample').allow, false, role + ' ' + name);
      assert.equal(ask('echo "' + name + '"').allow, true);
    }
  }
});

test('#7128: plain, indexed and modified parameters follow the same command-name rule', () => {
  for (const role of ROLES) {
    const ask = (command: string) => evaluate({ tool: 'shell', shell: 'bash', role, command });
    for (const suffix of ['$part', '${part}', '${part+ho}', '${part:?message}', '${part/a/b}', '${part#x}', '${part^^}', '${part:1}', '${part[0]}', '${!part}', '$1']) {
      assert.equal(ask('ec' + suffix + ' sample').allow, false, role + ' ' + suffix);
      assert.equal(ask('echo "ec' + suffix + '"').allow, true);
    }
  }
});
