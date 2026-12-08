import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runClaudeShim } from '../kit/guard/shim-claude.mjs';
import { cpuNow } from './guard-timing.ts';

// The runner starts this file in a fresh process. Only the shim reads the script.
test('#7267: the shim judges a 13 KB Bash report script in under one second of CPU', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-report-'));
  try {
    const functions = Array.from({ length: 12 }, (_, i) => [
      `report_${i}() {`,
      '  local path="${REPORT_DIR:-reports}/daily" repo="${PROJECT_ROOT:-.}" today="${1:-today}"',
      i < 6 ? '  while IFS= read -r item; do' : '  printf "%s\\n" "$today" "$repo" "$path" | while IFS= read -r item; do',
      '    number=$(printf "%s\\n" "$item" | grep -F "$(basename "$repo")" | sort -u | head -n 1)',
      i < 7 ? '    title=$(gh pr view "$number" --json title,reviewDecision --jq \'.title // "unknown"\' 2>/dev/null)'
        : '    title=$(git -C "$repo" log -1 --format="%s" -- "reports/$number.txt")',
      i < 2 ? '    cb show "$number" | head -n 1 | sed -e \'s/[[:space:]]*$//\' > "$path/status.txt"'
        : '    printf "%s\\n" "$title" | head -n 1 | sed -e \'s/[[:space:]]*$//\' > "$path/status.txt"',
      '    git -C "$repo" diff ' + (i === 0 ? '\\\n      ' : '') + '--stat HEAD -- README.md > "$path-$number.txt"; git -C "$repo" log -1 --format="%h %s" >> "$path-$number.txt"',
      '    case "$status" in *done*) printf "%s\\n" "$item";; *) printf "%s\\n" "Request is pending review";; esac',
      i < 6 ? '  done < <(printf "%s\\n" "$today" "$repo" "$path")' : '  done',
      i < 5 ? '  printf "%s\\n" "$status" | bash "$path/summary.sh" "$repo" "$status" "$number"' : '  printf "%s\\n" "$repo" "$status" "$number"',
      i % 2 ? '  label=$(printf "%s %s\\n" "$today" "$title" | head -c 100)' : '  printf "%s\\n" "$label" "$today" "$title"',
      '  printf "{\\"number\\":\\"%s\\",\\"state\\":\\"%s\\"}\\n" "$number" "$status" >> "$path/daily-log.txt"',
      '  printf "%s %s %s %s\\n" "$today" "$repo" "$number" "$label" >> "$path/daily-summary.txt" # record the day\'s final status',
      '}',
      `report_${i} "${i}" >> "daily-report.log" 2>&1`,
    ].join('\n').replace(/\b(number|today|label|item)\b/g, (name) => name + i));
    const script = ('#!/bin/bash\n' + functions.join('\n') + '\n').replaceAll('\n', '\r\n');
    assert.ok(script.length >= 12_500 && script.length <= 14_000, `fixture size: ${script.length}`);
    writeFileSync(join(dir, 'report.sh'), script);
    const input = JSON.stringify({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'setsid nohup bash report.sh 8068 > report.log 2>&1 < /dev/null &' } });
    const start = cpuNow();
    const result = runClaudeShim(input, { CB_ROLE: 'lead', CB_PROTECTED_BRANCHES: 'main' });
    const ms = cpuNow() - start;
    assert.deepEqual(result, {});
    assert.ok(ms < 1000, `fresh judge spent ${Math.round(ms)} ms of CPU on ${script.length} bytes`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
