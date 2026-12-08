// #7127: a ; & | inside quotes, or after a backslash, ends no command, but the fence cut the line there: the writer stayed in one
// piece and the fenced path in the next, so neither piece wrote a fence path (sed '$a x;y' -i ~/.bashrc). Found by R2 on PR 660.
// Stricter only: a second reading with those separators held is judged as well as the first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const verdict = (command: string, role = 'builder', extra: Record<string, unknown> = {}) =>
  evaluate({ tool: 'shell', shell: 'bash', role, command, ...extra }).allow;
const mustBlock = (commands: string[], role = 'builder') => { for (const c of commands) assert.equal(verdict(c, role), false, `must block (${role}): ${c}`); };
const mustAllow = (commands: string[], role = 'builder') => { for (const c of commands) assert.equal(verdict(c, role), true, `must allow (${role}): ${c}`); };

// the fence paths: a startup file, the hook settings, the guard's own folder, an agent's hook file, ~/.ssh (#7103)
const PATHS = ['~/.bashrc', '~/.zshrc', '~/.profile', '~/.claude/settings.json', '$HOME/.claude/settings.local.json', '~/.claude-board/runner.json',
  '~/.codex/hooks.json', '~/.ssh/authorized_keys', '~/.ssh/config', '/home/u/.bashrc'];

test('#7127: a ; & | inside quotes or after a backslash in a writer\'s argument does not hide the fenced path', () => {
  for (const p of PATHS) {
    mustBlock([
      `sed '$a x;y' -i ${p}`, `sed "$a x;y" -i ${p}`, `sed -i '$a x;y' ${p}`, `sed -i "s/a/b;c/" ${p}`, `sed -i 's/a/b&c/' ${p}`, `sed -i 's/a/b|c/' ${p}`,
      `tee x\\;y ${p}`, `tee x\\&y ${p}`, `tee x\\|y ${p}`, `tee 'x;y' ${p}`, `tee "x;y" ${p}`, `tee -a "a;b" 'c|d' ${p}`,
      `cp 'a;b' ${p}`, `cp a\\;b ${p}`, `mv "a&b" ${p}`, `install -m 600 'k;k.pub' ${p}`, `rsync 'a;b' ${p}`, `curl -o ${p} 'https://x.example/a;b'`,
      `echo 'a;b' >> ${p}`, `echo a\\;b > ${p}`, `printf '%s;%s' a b | tee ${p}`, `awk '{print "a;b"}' x > ${p}`,
      `python3 -c "open('${p}','w').write('a;b')"`,
    ]);
  }
});

test('#7127: the shapes of the card, for every role that can run a shell', () => {
  for (const role of ['builder', 'lead', 'architect', 'reviewer', 'qa', 'investigator']) {
    mustBlock([`sed '$a x;y' -i ~/.bashrc`, 'tee x\\;y ~/.claude/settings.json', 'tee x\\;y ~/.ssh/authorized_keys'], role);
  }
});

test('#7127: an escaped quote before the separator does not end the holding, with bash named or no shell named (R2 at 383c021e)', () => {
  for (const shell of [undefined, 'bash']) {
    for (const c of [String.raw`echo k | tee "a\"" x\;y ~/.bashrc`, String.raw`tee "a\"b" "c;d" ~/.bashrc`, String.raw`tee x\;y "a\"" ~/.bashrc`,
      String.raw`sed "\$a k;x" -i ~/.bashrc`, 'tee "$(echo)a;b" ~/.bashrc', String.raw`bash -c "echo a"; tee x\;y ~/.bashrc`, `bash -c "a"; sed '$a x;y' -i ~/.bashrc`]) {
      assert.equal(verdict(c, 'builder', { shell }), false, `${shell}: ${c}`);
    }
    // the pinned #5086 rows, read in each shell's way
    for (const c of [String.raw`python -c "print(\"(\"); print('opencode.json'); open('/tmp/o','w')"`, 'bash -c "cp a b; cat .claude/settings.json"', 'echo "$(cp a b; cat opencode.json)"']) {
      assert.equal(verdict(c, 'builder', { shell }), true, `${shell}: ${c}`);
    }
  }
});

test('#7127: a message option\'s value that quotes a command line stays allowed, whatever shell is named (R2 at b386d827)', () => {
  for (const shell of [undefined, 'bash', 'powershell']) {
    for (const c of [String.raw`gh pr comment 5 --body "the fence: sed '\$a k;x' -i ~/.bashrc is refused"`, String.raw`gh pr comment 5 --body="the fence: sed '\$a k;x' -i ~/.bashrc is refused"`]) {
      assert.equal(verdict(c, 'builder', { shell }), true, `${shell}: ${c}`);
    }
  }
  // only a long message option: -b and -m take no such pass, and a bare operand after a flag is no message
  mustBlock(['cp -b "a;b" ~/.bashrc', 'tee -m "a;b" ~/.bashrc', 'cp --backup "a;b" ~/.bashrc']);
});

test('#7127: the same separators in the PowerShell reading', () => {
  for (const c of [String.raw`Set-Content -Path $HOME\.claude\settings.json -Value "a;b"`, String.raw`Add-Content $PROFILE "a;b"`, String.raw`Set-Content "a;b" $PROFILE`]) {
    assert.equal(verdict(c, 'builder', { shell: 'powershell' }), false, c);
  }
});

test('#7127: quoted or escaped separators with no fence path, and plain reads of a fence path, stay allowed', () => {
  mustAllow([
    `sed -i 's/a;b/c/' src/x.ts`, `tee 'x;y' out.txt`, `tee x\\;y out.txt`, `echo 'a;b' >> notes.txt`, `cp 'a;b' /tmp/x`, `rsync 'a;b' dst/`,
    `cat ~/.bashrc`, `grep 'a;b' ~/.bashrc`, `grep "a|b" ~/.claude/settings.json`, `cat ~/.ssh/config | grep 'Host;x'`, `ls ~/.ssh; echo 'a;b'`,
    `sed -n '1;2p' ~/.bashrc`, `sed 's/a;b/c/' ~/.bashrc`, `head -n 3 ~/.ssh/authorized_keys; echo "x;y"`,
    // a writer of one command and a fence path read by the next, each cut at a real separator
    `sed -i 's/a;b/c/' src/x.ts; cat ~/.bashrc`, `tee 'a;b' out.txt && cat ~/.claude/settings.json`, `echo "a;b" > notes.txt; ls ~/.ssh`,
    `git commit -m "fence: never write ~/.bashrc; or ~/.ssh/authorized_keys"`, `cb log 7127 "blocked: sed '$a x;y' -i ~/.bashrc"`,
  ]);
});
