// #6567 (Ahmed, Q3998 "Allow it"): gh event listen is a read-only preview built-in of gh 2.106 (it waits for a pull request event and
// prints it), so every role may run it, also under timeout and in a pipe to head. Any other gh event word, and a merge written beside
// it, stay refused. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, ROLES } from '../kit/guard/core.mjs';

const ask = (command: string, role: string) => evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const PR = 'https://github.com/o/r/pull/5';
const LISTEN = `gh event listen --resource ${PR} --event com.github.pull_request.state.changed.v1 --timeout 55m`;

test('#6567: gh event listen passes for every role, bare, under timeout, in a pipe to head, and with gh options before it', () => {
  const ok = [LISTEN, `timeout 3500 ${LISTEN} 2>&1 | head -2`, `gh -R o/r event listen --resource ${PR} --event e --timeout 5m`,
    `gh event listen --resource ${PR}`, `bash -c '${LISTEN}'`, `GH_TOKEN= ${LISTEN}`];
  for (const role of ROLES) for (const c of ok) assert.equal(ask(c, role).allow, true, `${role}: ${c}: ${ask(c, role).reason}`);
});

test('#6567: it is not a write: a read-only role passes it, and a merge or a push beside it is still judged as it was', () => {
  for (const role of ['reviewer', 'qa', 'investigator']) assert.equal(ask(LISTEN, role).allow, true, role);
  for (const role of ROLES.filter((r) => r !== 'lead')) {
    for (const c of [`${LISTEN} && gh pr merge 5`, `${LISTEN}; gh pr merge 5`, `timeout 3500 ${LISTEN} | gh pr merge 5`, `${LISTEN} && git push -f origin feat/x`]) {
      assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
    }
  }
});

test('#6567: another gh event word, or an unknown gh command, is still refused for a non-lead role', () => {
  for (const role of ROLES.filter((r) => r !== 'lead')) {
    for (const c of ['gh event', 'gh event publish x', 'gh event send --resource x', 'gh events listen', 'gh merge 5', `timeout 5 gh event replay ${PR}`]) {
      const r = ask(c, role);
      assert.equal(r.allow, false, `${role}: ${c}`);
    }
  }
});

// round 2: listen must be the word right after event. An unknown option before it swallows the next word (cobra), so
// gh event -t listen subscription create ... reaches another subcommand
test('#6567 round 2: an option or -- between event and listen does not make a different gh event subcommand pass', () => {
  for (const role of ROLES.filter((r) => r !== 'lead')) {
    for (const c of ['gh event -t listen subscription create --resource x --event e', 'gh event --template listen subscription create --resource x --event e',
      'gh event --jq listen subscription list', 'gh event -- listen', 'gh event --foo listen', 'timeout 5 gh event -t listen subscription create --resource x']) {
      assert.equal(ask(c, role).allow, false, `${role}: ${c}`);
    }
  }
});
