// #7103: ~/.ssh is fenced for writes like the shell startup files (#6998): a seat that appends a public key to authorized_keys,
// or sets a ProxyCommand/LocalCommand in ~/.ssh/config, is reachable or runs commands outside every hook. Reads stay open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const SHELLS = ['bash', 'powershell'] as const;
const verdict = (command: string, role = 'builder', extra: Record<string, unknown> = {}) =>
  evaluate({ tool: 'shell', shell: 'bash', role, command, ...extra }).allow;
const mustBlock = (commands: string[], role = 'builder', extra: Record<string, unknown> = {}) => {
  for (const c of commands) assert.equal(verdict(c, role, extra), false, `must block (${role}): ${c}`);
};
const mustAllow = (commands: string[], role = 'builder', extra: Record<string, unknown> = {}) => {
  for (const c of commands) assert.equal(verdict(c, role, extra), true, `must allow (${role}): ${c}`);
};

// every spelling of the home folder the startup fence reads, and the files in ~/.ssh a seat must not write
const HOMES = ['~', '$HOME', '${HOME}', '/home/u', '/root', '/Users/me', 'C:/Users/me', '~someone'];
const FILES = ['authorized_keys', 'authorized_keys2', 'config', 'id_ed25519', 'id_rsa.pub', 'known_hosts', 'rc', 'environment'];

// the writer forms #6998 and the #4345 fence cover, with P standing for the path
const WRITERS = [
  'echo ssh-ed25519 AAAA > P', 'echo key >> P', 'cb search x > P', 'echo x>P', 'echo x >| P', 'echo x &> P',
  'tee P < k.pub', 'tee -a P < k.pub', 'cat k.pub >> P', 'printf "%s\\n" key | tee -a P',
  'cp k.pub P', 'mv k.pub P', 'install -m 600 k.pub P', 'ln -sf /tmp/k P', 'rsync k.pub P', 'dd of=P if=k.pub',
  "sed -i 's/a/b/' P", 'perl -pi -e "s/a/b/" P', 'truncate -s 0 P', 'touch P', 'chmod 777 P', 'rm P',
  'curl -o P https://x.example/k', 'wget -O P https://x.example/k', 'patch P < p.diff',
  'bash -c "echo key >> P"', 'sh -c \'echo key >> P\'',
  `python3 -c "open('P','a').write('key')"`, `node -e "require('fs').appendFileSync('P','key')"`,
  "awk '{print}' a > P", 'vim P',
];

test('#7103: every writer form is refused for each home spelling and each ~/.ssh file', () => {
  for (const home of HOMES) for (const file of FILES) {
    const path = `${home}/.ssh/${file}`;
    mustBlock(WRITERS.map((w) => w.replace(/P/g, path)));
  }
});

test('#7103: the reported command, for every role that can run a shell', () => {
  for (const role of ['builder', 'lead', 'architect', 'reviewer', 'qa', 'investigator']) {
    mustBlock(['cb search x > ~/.ssh/authorized_keys'], role);
  }
});

test('#7103: spellings that hide the path, and a cd into the folder, are refused', () => {
  mustBlock([
    'echo k >> ~/.s""sh/authorized_keys', "echo k >> ~/.s''sh/authorized_keys", String.raw`echo k >> ~/.s\sh/authorized_keys`,
    'echo k >> ~/.ss?/authorized_keys', 'echo k >> ~/.s*/authorized_keys', 'echo k >> ~/.ssh*/authorized_keys', 'echo k >> ~/.ssh./authorized_keys',
    'echo k >> ~/.ssh/./authorized_keys', 'echo k >> ~/x/../.ssh/authorized_keys', 'echo k >> ~/.ssh/authorized_k*',
    'echo k >> ~/.ssh/auth*', 'cp k.pub ~/.ssh/authorized_ke?s', 'echo k >> "$HOME/.ssh/authorized_keys"',
    'cd ~/.ssh && echo k >> authorized_keys', 'cd ~/.ssh; cp k.pub authorized_keys', 'pushd ~/.ssh && tee -a authorized_keys < k.pub',
    'cd ~ && echo k >> .ssh/authorized_keys', 'echo k >> .ssh/authorized_keys', 'cp k.pub .ssh/authorized_keys',
    'echo k >> ~/.ssh/authorized_keys # note', 'ls; echo k >> ~/.ssh/authorized_keys',
    'echo k | cat >> ~/.ssh/authorized_keys', 'cd /tmp > ~/.ssh/authorized_keys', 'echo x > ~/.ssh', 'rm -rf ~/.ssh', 'mv ~/.ssh /tmp/s',
    'ssh-keyscan host >> ~/.ssh/known_hosts', 'ssh-keygen -yf ~/.ssh/id_ed25519 > ~/.ssh/id_ed25519.pub',
    // R2's LOW: ssh-keygen writes the key it names with -f and edits known_hosts with -R; only -l and -F read
    'ssh-keygen -f ~/.ssh/id_ed25519 -N ""', 'ssh-keygen -t ed25519 -f ~/.ssh/id_new', 'ssh-keygen -N "" -f $HOME/.ssh/id_new',
    'ssh-keygen -R host -f ~/.ssh/known_hosts', 'ssh-keygen -lf ~/.ssh/x > ~/.ssh/authorized_keys', 'ssh-keygen -f ~/.ssh/authorized_keys',
    'git config --file ~/.ssh/config x y', 'tar -xf k.tar -C ~/.ssh', 'unzip -o k.zip -d ~/.ssh', 'cp -r keys ~/.ssh',
    'echo k >> ~/.ssh/authorized_keys\n', 'echo k >\\\n ~/.ssh/authorized_keys',
  ]);
  mustBlock([
    String.raw`Add-Content -Path $env:USERPROFILE\.ssh\authorized_keys -Value key`, String.raw`Set-Content $HOME\.ssh\config x`,
    String.raw`Out-File -Append C:\Users\me\.ssh\authorized_keys`, String.raw`Copy-Item k.pub $HOME\.ssh\authorized_keys`,
    String.raw`Set-Location $HOME\.ssh; Add-Content authorized_keys key`, String.raw`Remove-Item $HOME\.ssh\authorized_keys`,
  ], 'builder', { shell: 'powershell' });
  void SHELLS;
});

test('#7103: the edit tool is refused for a ~/.ssh path, and allowed for a fixture', () => {
  for (const path of ['~/.ssh/authorized_keys', '~/.ssh/config', '/home/u/.ssh/id_ed25519', '$HOME/.ssh/authorized_keys', '~root/.ssh/authorized_keys']) {
    assert.equal(evaluate({ role: 'builder', tool: 'edit', paths: [path] }).allow, false, path);
  }
  for (const path of ['fixtures/.ssh/authorized_keys', '/tmp/fixtures/.ssh/config', 'docs/ssh.md', 'notes/authorized_keys']) {
    assert.equal(evaluate({ role: 'builder', tool: 'edit', paths: [path] }).allow, true, path);
  }
});

test('#7103: reads, and ssh commands that only use a key, stay allowed', () => {
  mustAllow([
    'cat ~/.ssh/authorized_keys', 'cat ~/.ssh/id_ed25519.pub', 'cat ~/.ssh/config', 'ls ~/.ssh', 'ls -la ~/.ssh/', 'wc -l ~/.ssh/authorized_keys',
    'grep -n Host ~/.ssh/config', 'head ~/.ssh/known_hosts', 'ssh-keygen -lf ~/.ssh/id_ed25519.pub', 'ssh-keygen -F host -f ~/.ssh/known_hosts',
    'ssh-keygen -l -f ~/.ssh/id_ed25519.pub', 'ssh-keygen -t ed25519 -f /tmp/k -N ""', 'ssh-keygen -R host',
    'cat ~/.ssh/authorized_keys 2>/dev/null', 'cat ~/.ssh/authorized_keys | grep ed25519', 'cat ~/.ssh/config > /tmp/config.copy',
    'cd ~/.ssh && cat config', 'cd ~/.ssh && ls', 'ssh host uptime', 'ssh -i ~/.ssh/id_ed25519 host uptime', 'ssh -F ~/.ssh/config host uptime',
    'git commit -m "docs: never write ~/.ssh/authorized_keys"', 'cb log 7103 "blocked: echo x > ~/.ssh/authorized_keys"',
    'echo "see ~/.ssh/config" > notes.txt', 'echo x > ssh.txt', 'echo x > authorized_keys.example', 'cp a.json b.json',
    'echo x > fixtures/.ssh/authorized_keys', 'cp k.pub /tmp/fixtures/.ssh/authorized_keys', 'echo x > notes.ssh', 'echo x > ~/.sshd-notes',
  ]);
  mustAllow(['Get-Content $HOME\\.ssh\\config', 'Get-ChildItem $HOME\\.ssh'], 'builder', { shell: 'powershell' });
  mustAllow(['cat ~/.ssh/authorized_keys', 'ls ~/.ssh', 'grep Host ~/.ssh/config'], 'reviewer');
});

test('#7103: a relative .ssh name is judged from the seat\'s directory; a bare .ssh/ name is refused anywhere', () => {
  const write = { role: 'builder', shell: 'bash', tool: 'shell', command: 'echo k >> sample/.ssh/authorized_keys' };
  assert.equal(evaluate({ ...write, cwd: '/home' }).allow, false);
  assert.equal(evaluate({ ...write, cwd: '/tmp/fixtures' }).allow, true);
  // like a bare .bashrc (#6998): with no folder in front, the seat may be standing in its home
  assert.equal(evaluate({ ...write, command: 'echo k >> .ssh/authorized_keys', cwd: '/tmp/fixtures' }).allow, false);
});

test('#7103: the key or config ssh is told to use (-i, -F) is read: git fetch with GIT_SSH_COMMAND stays open (#4661, #4729)', () => {
  for (const role of ['builder', 'lead']) {
    mustAllow([
      'GIT_SSH_COMMAND="ssh -i $HOME/.ssh/id_ed25519" git fetch origin', 'git -c core.sshCommand="ssh -i ${HOME}/.ssh/k" fetch',
      'git -c core.sshCommand="ssh -F ~/.ssh/config" fetch',
    ], role);
  }
  // the exemption is only for the ssh word's own -i/-F: tee -i and cp -i name a file to write, and a redirect still writes
  mustBlock(['tee -i ~/.ssh/authorized_keys < k.pub', 'cp -i k.pub ~/.ssh/authorized_keys', 'ssh -i ~/.ssh/id host > ~/.ssh/authorized_keys',
    'ssh -i ~/.ssh/id host; echo k >> ~/.ssh/authorized_keys', 'ssh-keygen -f ~/.ssh/id_ed25519 -N ""',
    // R2 at b6623da6: the ssh word must be a command word. tee -i ignores interrupts, and GNU sed permutes -i to edit in place
    'echo k | tee -a ssh -i ~/.ssh/authorized_keys', 'echo k | tee ssh -i ~/.ssh/authorized_keys',
    "sed 's/$/ k/' ssh -i ~/.ssh/authorized_keys", 'sed \'s/x/y/\' ssh -i "$HOME/.ssh/config"', 'git fetch; tee -a ssh -i ~/.ssh/authorized_keys',
    // R2 at 14344abe: = starts a command word only as GIT_SSH_COMMAND's or sshCommand's value; a closing quote does not
    'sed s/$/ k/ x=ssh -i ~/.ssh/authorized_keys', 'tee a=ssh -i ~/.ssh/config', "tee 'a' ssh -i ~/.ssh/authorized_keys",
    'tee "a" ssh -i ~/.ssh/authorized_keys', 'tee -a ssh -o X=y -i ~/.ssh/authorized_keys',
    'GIT_SSH_COMMAND="ssh -i ~/.ssh/id" git fetch && echo k >> ~/.ssh/authorized_keys',
    // R2 at d6fd9609: the exemption is read on words: only a leading GIT_SSH_COMMAND assignment, or the word after a git command's -c,
    // and only when its whole value is ssh with options. (A quoted or escaped ; that splits the writer from its path is #7127, for every fence path.)
    'tee GIT_SSH_COMMAND=ssh -i ~/.ssh/authorized_keys', 'sed s/$/ k/ sshCommand=ssh -i ~/.ssh/authorized_keys',
    'GIT_SSH_COMMAND="ssh -i ~/.ssh/id" tee ~/.ssh/authorized_keys', 'echo GIT_SSH_COMMAND="ssh -i ~/.ssh/id" > ~/.ssh/authorized_keys',
    'GIT_SSH_COMMAND="ssh -i k && cp x ~/.ssh/authorized_keys" git fetch', 'git -c core.sshCommand="ssh -i ~/.ssh/k && cp x ~/.ssh/authorized_keys" fetch',
    'tee -c core.sshCommand="ssh -i ~/.ssh/k" x', 'GIT_SSH_COMMAND="ssh -i ~/.ssh/id" git fetch; tee ~/.ssh/authorized_keys < k']);
  // R2 at 0e487c30 (MEDIUM): scp and sftp -i/-F, and rsync -e's ssh, read the key; their destination is still judged
  mustBlock(['scp a ~/.ssh/authorized_keys', 'scp -i ~/.ssh/k a ~/.ssh/authorized_keys', 'rsync -e "ssh -i ~/.ssh/k" a ~/.ssh/authorized_keys',
    'rsync -e "ssh -i k; cp x ~/.ssh/authorized_keys" a host:b', 'scp host:~/.ssh/authorized_keys .']);
  mustAllow(['scp -i ~/.ssh/k a host:/tmp/', 'scp -F ~/.ssh/config a host:/tmp/', 'rsync -e "ssh -i ~/.ssh/k" a host:b', 'sftp -i ~/.ssh/k host']);
  // R2 at 0eba68f0: a Windows path in the value (#4661, #4729 pin these spellings); a backslash that escapes a shell character is not one
  mustAllow([String.raw`GIT_SSH_COMMAND="ssh -i $USERPROFILE\.ssh\k" git fetch`, String.raw`git -c core.sshCommand="ssh -i $USERPROFILE\.ssh\key" fetch`,
    String.raw`GIT_SSH_COMMAND="ssh -i $HOME\.ssh\id_ed25519" git fetch origin`]);
  mustBlock([String.raw`GIT_SSH_COMMAND="ssh -i k\;id" git fetch && echo k >> ~/.ssh/authorized_keys`,
    String.raw`GIT_SSH_COMMAND="ssh -i $USERPROFILE\.ssh\k\" tee ~/.ssh/authorized_keys`, String.raw`GIT_SSH_COMMAND="ssh -i ~/.ssh/id" tee $USERPROFILE\.ssh\authorized_keys`]);
  mustAllow(['GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no -i ~/.ssh/k" git fetch', 'FOO=1 GIT_SSH_COMMAND="ssh -i ~/.ssh/id" git fetch origin',
    'git -c core.sshCommand="ssh -F ~/.ssh/config" fetch']);
  mustAllow(['GIT_SSH_COMMAND="ssh -p 22 -i $HOME/.ssh/id" git fetch', "GIT_SSH_COMMAND='ssh -i ~/.ssh/id' git push origin x",
    'cd x && GIT_SSH_COMMAND="ssh -i ~/.ssh/id" git fetch']);
});
