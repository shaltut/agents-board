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
