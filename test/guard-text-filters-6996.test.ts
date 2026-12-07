import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#6996: filter shell commands get the same role check as a typed command', () => {
  for (const role of ['builder', 'reviewer']) {
    const allowed = (command: string) => evaluate({ tool: 'shell', command, shell: 'bash', role }).allow;
    for (const command of ['git status', 'gh pr merge 5']) {
      for (const program of ['awk', 'gawk', 'mawk', '/usr/bin/awk']) {
        assert.equal(allowed(`${program} 'BEGIN {system("${command}")}'`), allowed(command), program);
      }
      assert.equal(allowed(`sed -n -e '1e ${command}' input`), allowed(command));
      assert.equal(allowed(`sed 's:^.*$:${command}:e' input`), allowed(command));
    }
    for (const command of ["awk '{system($0)}' input", "sed 'e' input", "sed -e 's:x:y:ge' input"]) {
      assert.equal(allowed(command), false, command);
    }
    for (const command of ["awk '{print $1}' input", "sed -n '1,5p' input", "sed 's/green/blue/g' input"]) {
      assert.equal(allowed(command), true, command);
    }
  }
});

test('#6996: awk pipes run commands and quoted sed last-line addresses are literal', () => {
  for (const role of ['builder', 'reviewer']) {
    const allowed = (command: string) => evaluate({ tool: 'shell', command, role, shell: 'bash' }).allow;
    for (const command of [
      `awk 'BEGIN {print "date" | "sh"}'`, `gawk 'BEGIN {printf "date" |& "bash"}'`,
      `awk '{print $0 | target}'`, `awk '{source | getline x}'`, `sed -n "$p" file`, 'sed $d file',
      `awk '{print "a|b" | "sh"}'`, `awk '/a|b/ {print | "sh"}'`,
    ]) assert.equal(allowed(command), false, command);
    for (const command of ['git status', 'gh pr merge 5']) {
      assert.equal(allowed(`awk 'BEGIN {"${command}" | getline line}'`), allowed(command));
    }
    for (const command of [`awk '{print "x" > "file"}'`, `awk '{print "x" | "wc -l"}'`,
      `awk '/foo|bar/ {print $1}' input`, `awk 'BEGIN {FS="|"} {print $1}' input`,
      `awk '{split($0, fields, "|"); print fields[1]}' input`, `awk '{print $1 | "sort"}' input`,
      `awk '$3 ~ /a|b/' input`, `awk '{print | "wc -l"}'`, `awk '{print "x" | "sort"}'`,
      `awk 'BEGIN {"date" | getline d; print d}'`,
      "sed '$d' file", "sed -n '$p' file", "sed --expression='$d' file"]) assert.equal(allowed(command), true, command);
  }
});
