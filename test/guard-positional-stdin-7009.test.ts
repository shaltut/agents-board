import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7009: an apostrophe in a Bash comment does not quote the script below it', () => {
  const body = [
    "    # a note: a test-only PR merges on its own GO; no extra row.",
    "# 5 Dec: a PR that was GO'd but blocked never reached the list.",
    "waitok() { setsid nohup bash $K/self.sh $1 >/dev/null 2>&1 < /dev/null &  # the kit re-runs stale checks itself",
    "  bash $HOME/w/x/overlap.sh $1 2>/dev/null | sed \"s/^/   stale: /\" >&2; grep -qE \"^$1 \" $K/ok.txt 2>/dev/null && return 0; printf \"%s %s\\n\" \"$1\" \"$(date -u +%H:%MZ)\" >> $K/ok.txt; echo \"   $1 is GO'd but waits for checks\"",
    "  [ -z \"$(comm -23 <(grep . $x | sort -u) <(grep . $K/extra/$1.ok 2>/dev/null | sort -u))\" ] || return 1",
    "  [ -z \"$(bash $HOME/w/x/overlap.sh $1 2>/dev/null)\" ]; }",
  ].join('\n');
  const check = (script: string) => evaluate({
    tool: 'shell', shell: 'bash', role: 'builder', command: 'bash /tmp/w/q.sh',
    readScript: (path: string) => path === '/tmp/w/q.sh' ? script : 'true',
  } as never).allow;
  assert.equal(check(body), true);
  assert.equal(check(body + '\nrun() { bash -c "$1"; }'), false);
});

test('#7009: Bash reads program text from the named script when it receives piped arguments', () => {
  const allowed = (consumer: string) => evaluate({
    tool: 'shell', shell: 'bash', role: 'builder', command: 'source ./report.sh',
    readScript: (path: string) => path.endsWith('report.sh')
      ? 'report() { printf "%s" "$1" | ' + consumer + '; }' : 'true',
  } as never).allow;
  assert.equal(allowed('bash ./summary.sh'), true);
  assert.equal(allowed('bash'), false);
  assert.equal(allowed('bash -s'), false);
});
