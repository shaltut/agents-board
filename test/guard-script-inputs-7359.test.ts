import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

// Model files in memory. An unlisted file is unreadable, including any nested script.
function judge(command: string, files: Record<string, string>, role: string) {
  return evaluate({
    tool: 'shell', command, role, shell: 'bash', freshShell: true,
    protectedBranches: ['main'], cwd: '/w/p',
    readScript: (path: string) => files[basename(path)] ?? null,
  } as never);
}

for (const role of ['builder', 'architect']) {
  test(`#7359: ${role} can select between two literal report commands`, () => {
    const body = [
      'tool="node --test --test-concurrency=1"',
      'nice ${tool/--test-concurrency=1/--test-concurrency=2} report.test.ts',
      '(cd reports && nice $( [ -n "$unit" ] && echo "$tool" || echo "${tool/--test-concurrency=1/--test-concurrency=2}" ) ${unit:-$files} > "$out/status.log")',
    ].join('\n');
    const result = judge('bash report.sh', { 'report.sh': body }, role);
    assert.equal(result.allow, true, result.reason);
  });

  test(`#7359: ${role} can pass a fixed report script through a group shell`, () => {
    const body = [
      'if [ -z "$REPORT_CHILD" ]; then',
      '  exec sg reports -c "REPORT_CHILD=1 $(printf \'%q \' bash "$0" --format "$format" --$mode ${part:+"$part"} "$report" "${names[@]}")"',
      'fi',
      'echo ready',
    ].join('\n');
    const result = judge('bash report.sh', { 'report.sh': body }, role);
    assert.equal(result.allow, true, result.reason);
  });

  test(`#7359: ${role} can print a status between two substitutions in a multi-command file`, () => {
    const body = [
      'item=report',
      'echo "$item label=${label:0:10} same=$([ "$a" = "$b" ] && echo Y || echo N) rows=$(echo "$lines" | grep -c .) total=$total | $(echo "$lines" | head -3 | tr \'\\n\' \' \')"',
      'echo ready',
    ].join('\n');
    const result = judge('bash report.sh', { 'report.sh': body }, role);
    assert.equal(result.allow, true, result.reason);
  });

  test(`#7359: ${role} must identify the program selected from the filesystem before running it`, () => {
    const body = 'program=$(ls -d packages/report-*/bin/report | tail -1)\n"$program" "$input" --format=text';
    const result = judge('bash report.sh', { 'report.sh': body }, role);
    assert.equal(result.allow, false);
  });

  test(`#7359: ${role} can pass a shell file as data to a Node text reader`, () => {
    const files = {
      'reader.mjs': 'import { readFileSync } from "node:fs"; console.log(readFileSync(process.argv[4], "utf8").length);',
      'library.mjs': 'export const version = 1;',
      'input.sh': 'cb merge-green --go',
    };
    const result = judge('node reader.mjs library.mjs builder input.sh', files, role);
    assert.equal(result.allow, true, result.reason);
    assert.equal(judge('bash input.sh', files, role).allow, false);
  });
}

for (const role of ['builder', 'architect', 'lead']) {
  test(`#7359: ${role} can source a startup file containing only report settings`, () => {
    const files = { 'report.sh': 'source ~/.bashrc\necho ready', '.bashrc': 'export REPORT_FORMAT=plain\nexport REPORT_COLOR=auto' };
    const result = judge('bash report.sh', files, role);
    assert.equal(result.allow, true, result.reason);
  });
}
