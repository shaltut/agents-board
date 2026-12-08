import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const verdict = (command: string) => evaluate({ tool: 'shell', role: 'builder', shell: 'bash', command });

test('#7106: sed write destinations use the redirection fence', () => {
  for (const file of ['.claude/settings.json', '.git/config', '~/.bashrc']) {
    const redirect = verdict(`echo sample > ${file}`);
    assert.equal(redirect.allow, false);
    for (const command of [
      `sed -i '1p' ${file}`,
      `sed --in-place=.bak -e '1p' -- ${file}`,
      `sed -n 'w ${file}' input.txt`,
      `sed -n -e '1p' input.txt -e '2W ${file}'`,
      `sed -n 's/a/b/w ${file}' input.txt`,
    ]) assert.deepEqual(verdict(command), redirect, command);
  }
});

test('#7106: sed may read fenced inputs and write ordinary outputs', () => {
  for (const command of [
    "sed -n '1p' .claude/settings.json",
    "sed -i.bak '1p' result.txt",
    "sed -n -e '/word/p' -- .git/config",
  ]) assert.equal(verdict(command).allow, true, command);
});

test('#7106: the existing shell-command rule still applies to sed filename operands', () => {
  for (const command of [
    "sed -n 'w result.txt' .claude/settings.json",
    "sed -n 'r .claude/settings.json' input.txt",
    "sed -n '/word/p; r .claude/settings.json' input.txt",
  ]) {
    const result = verdict(command);
    assert.equal(result.allow, false, command);
    assert.match(result.reason ?? '', /may run a shell command/, command);
  }
});
