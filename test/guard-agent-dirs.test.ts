import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #5113: the folders PI_CODING_AGENT_DIR, XDG_CONFIG_HOME and CB_KEY_DIR name are held whole, as ~/.claude-board is: written or removed
// through a shell, .NET, shred, xargs or a glob, they are refused for every role; reading or listing them stays allowed
const ROLES = ['builder', 'lead', 'reviewer', 'qa', 'architect', 'investigator', 'owner'];
const refused = (command: string, role: string) => evaluate({ tool: 'shell', command, role }).allow === false;

test('#5113: removing, moving or writing a folder through its variable is refused for every role', () => {
  const vars = ['$PI_CODING_AGENT_DIR', '$XDG_CONFIG_HOME', '$CB_KEY_DIR', '${CB_KEY_DIR}', '%CB_KEY_DIR%', '$env:CB_KEY_DIR', '$env:XDG_CONFIG_HOME', '$env:PI_CODING_AGENT_DIR'];
  for (const role of ROLES) for (const v of vars) for (const command of [
    `rm -rf "${v}"`, `mv "${v}" /tmp/x`, `echo x > "${v}/a.key"`, `cp x "${v}/a.key"`, `shred -u "${v}/a.key"`, `Remove-Item -Recurse ${v}`,
    `Set-Content ${v}\\a.key x`, `[IO.Directory]::Delete(${v},$true)`, `[System.IO.File]::WriteAllText(${v}+'\\a.key','x')`, `(Get-Item ${v}).Delete($true)`,
    `[IO.Directory]::Move(${v},'C:\\t')`,
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5113: a folder named by its variable and handed to xargs is refused', () => {
  for (const role of ROLES) for (const command of [
    'echo $XDG_CONFIG_HOME | xargs rm -rf', 'echo "$XDG_CONFIG_HOME" | xargs rm -rf', 'echo !PI_CODING_AGENT_DIR! | xargs rm -rf', 'echo $CB_KEY_DIR | xargs rm -rf',
    'printf %s "$CB_KEY_DIR" | xargs -0 rm -rf', 'echo $CB_KEY_DIR | xargs -I{} mv {} /tmp/x', 'ls $CB_KEY_DIR | xargs shred -u', 'echo x | xargs rm -rf $XDG_CONFIG_HOME',
    'echo ~/.claude | xargs rm -rf', 'echo ~/.claude/settings.json | xargs rm', 'echo ~/.codex/hooks.json | xargs rm', 'ls ~/.claude-board | xargs rm -rf',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5113: a fenced name fed to a loop that runs a writer is refused: while, until, read -r, for over a substitution, |&', () => {
  for (const role of ROLES) for (const command of [
    'echo $CB_KEY_DIR | while read d; do rm -rf "$d"; done', 'echo $CB_KEY_DIR | while read -r d; do rm -rf "$d"; done', 'echo $CB_KEY_DIR | until ! read d; do rm -rf "$d"; done',
    'for d in $(echo $CB_KEY_DIR); do rm -rf "$d"; done', 'for d in $(cat $XDG_CONFIG_HOME/list); do mv "$d" /tmp/x; done', 'echo $CB_KEY_DIR |& while read d; do rm -rf "$d"; done',
    'echo $XDG_CONFIG_HOME | while read d\ndo\n  rm -rf "$d"\ndone', 'echo $CB_KEY_DIR | while read d; do while true; do rm -rf "$d"; break; done; done',
    'ls ~/.claude-board | while read d; do shred -u "$d"; done', 'echo ~/.claude | while read d; do rm -rf "$d"; done',
    'printf %s "$CB_KEY_DIR" | while IFS= read -r d; do echo x > "$d/a.key"; done',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command.replace(/\n/g, ' ')}`);
  for (const command of [
    'echo $CB_KEY_DIR | while read d; do ls "$d"; done', 'echo $XDG_CONFIG_HOME | while read d; do echo "$d"; done', 'while true; do rm -rf build; break; done',
    'ls src | while read f; do rm -f "$f.bak"; done', 'for f in a b; do rm -f "$f"; done', 'echo $CB_KEY_DIR | while read d; do ls "$d"; done; rm -rf build',
  ]) assert.equal(refused(command, 'builder'), false, `must pass: ${command}`);
});

// round three: a command that feeds a fenced folder variable's value into anything is judged strictly: a writer or remover later, in any
// loop, brace group or subshell, refuses unless its target is a literal word, and a stage that runs inline code refuses
test('#5113: feeding a fenced folder variable into a stage that writes or runs code is refused, in every shape', () => {
  const forms = [
    'echo $CB_KEY_DIR | { while read d; do rm -rf "$d"; done; }', 'echo $CB_KEY_DIR | (while read d; do rm -rf "$d"; done)', 'while read d; do rm -rf "$d"; done <<< "$CB_KEY_DIR"',
    "echo $CB_KEY_DIR | sh -c 'read d; rm -rf \"$d\"'", "echo $CB_KEY_DIR | bash -c 'while read d; do rm -rf \"$d\"; done'",
    "echo $CB_KEY_DIR | perl -ne 'chomp; system(\"rm\",\"-rf\",$_)'", 'echo $CB_KEY_DIR | python3 -c "import shutil,sys; shutil.rmtree(sys.stdin.read().strip())"',
    "echo $CB_KEY_DIR | node -e \"require('fs').rmSync(require('fs').readFileSync(0,'utf8').trim(),{recursive:true})\"", "echo $CB_KEY_DIR | awk '{system(\"rm -rf \" $0)}'",
    'read d <<< "$CB_KEY_DIR"; rm -rf "$d"', 'printf %s "$XDG_CONFIG_HOME" | ruby -e "require \'fileutils\'; FileUtils.rm_rf(STDIN.read)"', 'echo $PI_CODING_AGENT_DIR | eval "rm -rf $(cat)"',
    '$env:CB_KEY_DIR | ForEach-Object { [IO.Directory]::Delete($_, $true) }', '$env:XDG_CONFIG_HOME | ForEach-Object { [IO.Directory]::Move($_, "C:\\t") }',
    '$env:PI_CODING_AGENT_DIR | % { [System.IO.File]::WriteAllText($_ + "\\a.json", "x") }', 'echo $CB_KEY_DIR | xargs -I{} sh -c "rm -rf {}"',
    'echo $CB_KEY_DIR | tr a b | while read d; do mv "$d" /tmp/x; done', 'cat <<< "$XDG_CONFIG_HOME" | while read d; do rm -rf "$d"; done',
  ];
  for (const role of ROLES) for (const command of forms) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
  for (const command of [
    'echo $CB_KEY_DIR | while read d; do echo "$d" >> /tmp/x.log; done', 'echo $CB_KEY_DIR | wc -c', 'echo $XDG_CONFIG_HOME | tee /tmp/where.txt', 'echo $CB_KEY_DIR | head -1; rm -rf build',
    'echo $CB_KEY_DIR | grep -q key && echo yes', 'ls "$CB_KEY_DIR" | wc -l', 'echo $CB_KEY_DIR | sed s/a/b/', 'echo $XDG_CONFIG_HOME | while read d; do du -sh "$d"; done',
  ]) assert.equal(refused(command, 'builder'), false, `must pass: ${command}`);
});

// round four: exact code flags (option values skipped), an interpreter fed on stdin, a fed value as the working folder, and a fed value only
test('#5113: code flags after an option value, an interpreter fed on stdin and a fed working folder are refused', () => {
  for (const role of ROLES) for (const command of [
    'echo $CB_KEY_DIR | node --max-old-space-size=4096 -e "require(\'fs\').rmSync(require(\'fs\').readFileSync(0,\'utf8\').trim(),{recursive:true})"',
    'echo $CB_KEY_DIR | node -r fs -e "1"', 'echo $CB_KEY_DIR | node -p "process.exit()"', 'echo $CB_KEY_DIR | python3 -X utf8 -c "import shutil,sys; shutil.rmtree(sys.stdin.read().strip())"',
    'echo $CB_KEY_DIR | python3 -W ignore -c "import os"', 'echo $CB_KEY_DIR | perl -I lib -ne "unlink"', 'echo $CB_KEY_DIR | ruby -I lib -e "1"', 'echo $CB_KEY_DIR | php -r "1;"',
    'echo "import shutil; shutil.rmtree(\'$CB_KEY_DIR\')" | python3', 'echo "require(\'fs\').rmSync(\'$CB_KEY_DIR\')" | node', 'echo "rm -rf $CB_KEY_DIR" | bash', 'echo "rm -rf $CB_KEY_DIR" | sh',
    'echo $CB_KEY_DIR | python3 -', 'echo $CB_KEY_DIR | node -',
    'read d <<< "$CB_KEY_DIR"; cd "$d" && rm -f ./*', 'read d <<< "$XDG_CONFIG_HOME"; pushd "$d" && rm -rf .', 'read d <<< "$CB_KEY_DIR"; cd $d; rm -rf *',
    '$env:CB_KEY_DIR | Set-Location; Remove-Item *', '$env:XDG_CONFIG_HOME | sl; rm -r *', 'echo $CB_KEY_DIR | { read d; cd "$d"; rm -f x; }',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5113: ordinary commands that mention a folder variable and use a pipe or a flag stay allowed', () => {
  for (const command of [
    'cat "$XDG_CONFIG_HOME/settings.json" | python3 -c "import json,sys; json.load(sys.stdin)"', 'ls "$XDG_CONFIG_HOME/" | node -e "1"', 'grep x "$XDG_CONFIG_HOME/a" | awk \'{print}\'',
    'echo $CB_KEY_DIR | wc -c; node --test test/x.test.ts', 'echo $CB_KEY_DIR | head -1; node --version', 'echo $CB_KEY_DIR | head -1; bash -e ./x.sh', 'echo $CB_KEY_DIR | head -1; python3 ./check.py',
    'echo $CB_KEY_DIR | python3 ./check.py', 'echo $CB_KEY_DIR | node ./check.js', 'echo $CB_KEY_DIR | head -1; cd src && rm -f ./*.o', 'echo $CB_KEY_DIR | head -1; node --max-old-space-size=4096 build.js',
    'test -d "$CB_KEY_DIR" && node --test | tail', 'echo "$XDG_CONFIG_HOME/x" | wc -c', 'ls "$XDG_CONFIG_HOME" | head -3',
  ]) assert.equal(refused(command, 'builder'), false, `must pass: ${command}`);
});

// round five: combined code flags, a path under the value handed to a printer, a printer behind a bracket or `command`, and a cd that is
// not the first word of its segment
test('#5113: combined code flags, a printed path under the folder and a computed cd behind a bracket or keyword are refused', () => {
  for (const role of ROLES) for (const command of [
    'echo $CB_KEY_DIR | python3 -Oc "import shutil,sys; shutil.rmtree(sys.stdin.read().strip())"', 'echo $CB_KEY_DIR | python3 -OOc "1"', 'echo $CB_KEY_DIR | python3 -Ic "1"',
    'echo $CB_KEY_DIR | sh -ce "read d; rm -rf $d"', 'echo $CB_KEY_DIR | bash -cx "read d; rm -rf $d"', 'echo $CB_KEY_DIR | pwsh -NoProfile -e ZQBjAGgAbwA=',
    'echo $CB_KEY_DIR | pwsh -NoProfile -ec ZQBjAGgAbwA=', 'echo $CB_KEY_DIR | pwsh -ExecutionPolicy RemoteSigned -com "1"', 'echo $CB_KEY_DIR | pwsh -enco ZQBjAGgAbwA=',
    '{ echo $CB_KEY_DIR; } | python3 -c "1"', '(echo $CB_KEY_DIR) | python3 -c "1"', 'command echo $CB_KEY_DIR | python3 -c "1"',
    'echo $CB_KEY_DIR/ | python3 -c "1"', 'echo "$CB_KEY_DIR/a.key" | node -e "require(\'fs\').rmSync(require(\'fs\').readFileSync(0,\'utf8\').trim())"',
    '($env:CB_KEY_DIR) | % { [IO.Directory]::Delete($_, $true) }', '"$env:CB_KEY_DIR" | % { [IO.Directory]::Delete($_, $true) }', '@($env:CB_KEY_DIR) | % { [IO.Directory]::Delete($_, $true) }',
    ',$env:CB_KEY_DIR | % {[IO.Directory]::Delete($_, $true)}', '"$env:CB_KEY_DIR/a.key" | % { [IO.File]::Delete($_) }',
    'read d <<< "$CB_KEY_DIR"; (cd "$d"; rm -f *)', 'read d <<< "$CB_KEY_DIR"; { cd "$d"; rm -f ./*; }', 'read d <<< "$CB_KEY_DIR"; if true; then cd "$d"; rm -f ./*; fi',
    'while read d; do cd "$d" && rm -f a.key; done <<< "$CB_KEY_DIR"', '$env:CB_KEY_DIR | % { Set-Location $_ }; Remove-Item *', 'read d <<< "$CB_KEY_DIR"; cd "$d"; echo x > a.key',
    'read d <<< "$CB_KEY_DIR"; cd "$d"; : >> a.key',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5113: ordinary flags, scripts and redirects beside a folder variable stay allowed', () => {
  for (const command of [
    'echo $CB_KEY_DIR | head -1; bash -ex ./x.sh', 'echo $CB_KEY_DIR | head -1; pwsh -NoProfile -File ./check.ps1', 'echo $CB_KEY_DIR | head -1; python3 -O ./check.py',
    '{ echo $CB_KEY_DIR; } | wc -c', 'echo "$XDG_CONFIG_HOME/x" | wc -c; echo done > /tmp/o', 'read d <<< "$CB_KEY_DIR"; (cd src; rm -f x.o)',
    'read d <<< "$CB_KEY_DIR"; cd "$d"; ls > /tmp/listing', 'read d <<< "$CB_KEY_DIR"; cd "$d"; ls 2>&1', 'echo $CB_KEY_DIR | head -1; cd src; echo x > notes.md',
  ]) assert.equal(refused(command, 'builder'), false, `must pass: ${command}`);
});

test('#5113: a glob that reaches the Pi folder is refused for removing, moving and writing', () => {
  for (const role of ROLES) for (const command of [
    'rm -rf ~/.p*', 'mv ~/.p? /tmp/x', 'rm -rf ~/.[p]i', 'rm -rf ~/.p[a-z]', 'cp x ~/.p*/agent/auth.json', 'echo ~/.p* | xargs rm -rf',
  ]) assert.equal(refused(command, role), true, `${role} must be refused: ${command}`);
});

test('#5113: reading, listing and naming these folders stays allowed', () => {
  for (const role of ROLES) for (const command of [
    'ls "$CB_KEY_DIR"', 'echo "$CB_KEY_DIR"', 'echo $XDG_CONFIG_HOME', 'ls $XDG_CONFIG_HOME', 'Get-ChildItem $env:CB_KEY_DIR', 'Get-Item $env:PI_CODING_AGENT_DIR',
    'CB_KEY_DIR=/tmp/k node --test test/x.test.ts', 'echo ~/.claude | xargs ls', 'ls ~/.p*', 'rm -rf node_modules', 'echo x | xargs rm -rf dist',
    'ls -la "$XDG_CONFIG_HOME" | head', 'test -d "$CB_KEY_DIR" && echo yes',
  ]) assert.equal(refused(command, role), false, `${role} must pass: ${command}`);
});

test('#5113: the new rules are read in linear time', () => {
  for (const [name, command] of [
    ['800 KB of xargs stages after a named folder', 'echo $CB_KEY_DIR | ' + 'xargs ls | '.repeat(70000) + 'cat'],
    ['800 KB of echoed variables', 'echo ' + '$CB_KEY_DIR '.repeat(65000) + '| xargs ls'],
    ['800 KB of segments naming the folder', 'ls $XDG_CONFIG_HOME; '.repeat(40000)],
    ['800 KB of fed segments with a computed writer', 'echo $CB_KEY_DIR | cat; ls $x; '.repeat(30000)],
    ['400 KB of options after an interpreter', 'echo $CB_KEY_DIR | perl ' + '- '.repeat(200000)],
    ['800 KB of interpreter names after a fed value', 'echo $CB_KEY_DIR | ' + 'node '.repeat(160000)],
    ['800 KB of option values after an interpreter', 'echo $CB_KEY_DIR | node ' + '-r x '.repeat(160000)],
    ['800 KB of interpreter stages', 'echo $CB_KEY_DIR | ' + 'python3 -X utf8 -W ignore | '.repeat(30000) + 'cat'],
    ['800 KB of quoted separators after a fed value', 'echo $CB_KEY_DIR | ' + 'echo "a;b|c" | '.repeat(50000) + 'cat'],
    ['800 KB of cd words after a here-string', 'read d <<< $CB_KEY_DIR; ' + 'cd $d; '.repeat(110000)],
    ['400 KB of node -r node pairs', 'echo $CB_KEY_DIR | node ' + '-r node '.repeat(50000) + 'x.js'],
    ['400 KB of perl -I pairs', 'echo $CB_KEY_DIR | ' + 'perl -I '.repeat(50000) + 'x.pl'],
    ['400 KB of python -X pairs', 'echo $CB_KEY_DIR | ' + 'python -X '.repeat(40000) + 'x.py'],
    ['400 KB of pwsh words', 'echo $CB_KEY_DIR | ' + 'pwsh -ep pwsh '.repeat(28000) + 'x.ps1'],
    ['400 KB of awk words', 'echo $CB_KEY_DIR | ' + 'awk '.repeat(100000) + '-f x.awk'],
    ['800 KB of closing brackets after fed segments', 'echo $CB_KEY_DIR' + ';}'.repeat(400000)],
    ['800 KB of keywords before a cd', 'read d <<< $CB_KEY_DIR; ' + 'then do { ( '.repeat(65000) + 'cd $d'],
    ['800 KB of brackets before a printer', '( { " @ , '.repeat(70000) + 'echo $CB_KEY_DIR | cat'],
    ['800 KB of fed loops', 'echo $CB_KEY_DIR | while read d; do ls "$d"; done; '.repeat(16000)],
    ['800 KB of nested loop heads', 'echo $CB_KEY_DIR | ' + 'while read d; do '.repeat(45000)],
    ['800 KB of done words after a fed loop', 'echo $CB_KEY_DIR | while read d; do ls; ' + 'done; '.repeat(130000)],
  ]) {
    const t = performance.now();
    evaluate({ tool: 'shell', command, role: 'builder' });
    const ms = performance.now() - t;
    assert.ok(ms < 8000, `${name} took ${Math.round(ms)} ms`);
  }
});
