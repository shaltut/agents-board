// #7203: a recursive delete of the OS temp root itself, or of every entry in it (/tmp, /tmp/, /tmp/*, /var/tmp, $TMPDIR, $env:TEMP, %TEMP%), was allowed
// to every role, and it takes down every seat's messaging endpoint file and relay state on that host. Refused for every role, shell and spelling; a delete of
// named entries under the temp root (/tmp/<prefix>*, $TMPDIR/build) stays allowed, and so do reads and non-recursive removes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'lead'];
const SHELLS = ['bash', 'powershell', undefined] as const;
const allowed = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', shell, role, command }).allow;

const REFUSED = [
  'rm -rf /tmp', 'rm -rf /tmp/', 'rm -rf /tmp/*', 'rm -rf /var/tmp', 'rm -rf /var/tmp/*', 'rm -rf "/tmp"', "rm -rf '/tmp/*'", 'rm -fr /tmp', 'rm -r -f /tmp', 'rm --recursive --force /tmp', 'rm -rfv /tmp/*',
  'rm -Rf /tmp', 'rm -rf a /tmp', 'rm -rf /tmp b', 'sudo rm -rf /tmp', 'ssh dev-vps "rm -rf /tmp"', "ssh dev-vps 'rm -rf /tmp/*'", 'bash -c "rm -rf /tmp"', 'cd x && rm -rf /tmp; ls',
  'rm -rf $TMPDIR', 'rm -rf "$TMPDIR"', 'rm -rf ${TMPDIR}', 'rm -rf $TMPDIR/*', 'rm -rf "${TMPDIR}"/*', 'rm -rf "${TMPDIR:-/tmp}"', 'rm -rf "${TMPDIR:-/tmp}"/*', 'rm -rf ${TMPDIR:-/tmp}/*', 'rm -rf $TEMP', 'rm -rf $TMP/*',
  'Remove-Item -Recurse -Force $env:TEMP', 'Remove-Item -Recurse -Force $env:TEMP\\*', 'Remove-Item -Recurse -Force $env:TMP', 'Remove-Item $env:TEMP -Recurse', 'Remove-Item -Recurse -Force "$env:TEMP"', 'ri -r -fo $env:TEMP\\*',
  'rm -r -fo $env:TEMP', 'rd /s /q %TEMP%', 'rd /s /q %TEMP%\\', 'rmdir /s /q %TMP%', 'del /s /q %TEMP%\\*', 'Remove-Item -Recurse -Force /tmp', 'Remove-Item -Recurse -Force /tmp/*',
];
// R2 at e49c8d4e: a find over the whole temp root deletes everything in it; -name/-path-style narrowing is what keeps a prefix cleanup apart. Also macOS's
// /private/tmp and a doubled slash
REFUSED.push(
  'find /tmp -mindepth 1 -delete', 'find /tmp -mindepth 1 -exec rm -rf {} +', 'find /tmp -maxdepth 1 -delete', 'find /var/tmp -delete', 'find $TMPDIR -mindepth 1 -delete', 'find "$TMPDIR" -delete',
  'find /tmp -user u -mmin +180 -delete', 'find /tmp -type f -delete', 'find /tmp -mindepth 1 -exec rm -rf {} \\;', "ssh dev-vps 'find /tmp -mindepth 1 -delete'", 'find /tmp/ -delete', 'find /tmp/* -maxdepth 0 -delete',
  'find /tmp -maxdepth 0 -name tmp -delete', 'find /tmp -maxdepth 0 -exec rm -rf {} +', 'find /private/tmp -mindepth 1 -delete', 'rm -rf /private/tmp', 'rm -rf /private/tmp/*', 'rm -rf /private/var/tmp',
  'rm -rf //tmp', 'rm -rf //tmp/*', 'find //tmp -mindepth 1 -delete',
);
// R2 at a879fdeb: only a positive, unnegated name or path test that starts with a literal narrows the find; with -o every deleting branch needs one
REFUSED.push(
  "find /tmp -mindepth 1 -name '*' -delete", "find /tmp -mindepth 1 -not -name keep -delete", "find /tmp -mindepth 1 ! -name '.X11-unix' -delete", "find /tmp -mindepth 1 -path '/tmp/*' -delete", "find /tmp -mindepth 1 -regex '.*' -delete",
  "find /tmp /x -name 'cb-*' -o -mindepth 1 -delete", "find /tmp -mindepth 1 -name '?*' -delete", "find /tmp -mindepth 1 -name '[a-z]*' -delete", "find /tmp -mindepth 1 -iname '*' -exec rm -rf {} +", "find /tmp -mindepth 1 -path '/tmp/**' -delete",
  "find /tmp -mindepth 1 -regex '/tmp/.*' -delete", "find /tmp -mindepth 1 -not -path '/tmp/keep*' -delete", "find /tmp -name 'a*' -o -name 'b*' -o -delete", "find /tmp -mindepth 1 -name * -delete", "find /tmp -mindepth 1 -name -delete",
);
const ALLOWED = [
  // a literal start narrows; with -o each deleting branch narrowed, or the deleting branch narrowed and the others only select
  "find /tmp -name 'cb-*' -o -name 'ihop_*' -delete", "find /tmp \\( -name 'a*' -o -name 'b*' \\) -mindepth 1 -delete", "find /tmp -mindepth 1 -path '/tmp/ihop*' -delete", "find /tmp -regex '/tmp/ihop.*' -exec rm -rf {} +",
  "find /tmp -maxdepth 1 -name 'ihop_*' -not -newer /tmp/stamp -delete", "find /tmp -mindepth 1 -name 'cb-test-*' -type d -exec rm -rf {} +",
  String.raw`find /tmp -maxdepth 1 -name 'a*' -delete`, "find /tmp -path '/tmp/ihop*' -delete", "find /tmp -iname 'IHOP*' -exec rm -rf {} +", "find /tmp -type f -name '*.log' -delete", "find $TMPDIR -name 'x*' -mmin +60 -delete",
  'find /tmp -maxdepth 1', 'find /tmp -mindepth 1 -maxdepth 1 -name x', "find /tmp -regex '/tmp/ihop.*' -delete", 'find /tmp -mindepth 1 -print', 'find /tmp -mindepth 1 -exec ls {} +', 'rm -rf /private/tmp/x',
  // named entries under the temp root
  'rm -rf /tmp/a*', 'rm -rf /tmp/ihop_x', 'rm -rf /tmp/x/', 'rm -rf /tmp/a /tmp/b', 'rm -rf "$TMPDIR/x"', 'rm -rf $TMPDIR/build', 'rm -rf "${TMPDIR}/ihop_"*', 'rm -rf /var/tmp/x', 'rm -rf $TEMP/x',
  'Remove-Item -Recurse -Force $env:TEMP\\x', 'Remove-Item -Recurse -Force $env:TEMP\\ihop_*', 'rd /s /q %TEMP%\\x', 'rm -rf dist', 'rm -rf ./tmp', 'rm -rf tmp', 'rm -rf build/tmp', 'rm -rf /home/u/tmp',
  String.raw`find /tmp -maxdepth 1 -name 'a*' -exec rm -rf {} +`, "ssh dev-vps 'find /tmp -maxdepth 1 -name \"ihop_*\" -mmin +180 -delete'",
  // reads, and removes that are not recursive
  'ls /tmp', 'ls -la /tmp/*', 'cat /tmp/x', 'du -sh /tmp', 'rm /tmp/x', 'rm -f /tmp/x.log',
  'cb log 7203 "rm -rf /tmp is refused"', 'Get-ChildItem $env:TEMP', 'Get-ChildItem -Recurse $env:TEMP',
];

test('#7203: a recursive delete of the temp root itself or of everything in it is refused, whatever the spelling', () => {
  for (const c of REFUSED) assert.notEqual(check(c), null, `check must refuse: ${c}`);
});

test('#7203: ... for every role, whichever shell the hook names', () => {
  for (const shell of SHELLS) for (const role of ROLES) for (const c of REFUSED) assert.equal(allowed(c, role, shell), false, `${role}/${shell}: ${c}`);
});

test('#7203: named entries under the temp root, reads and non-recursive removes stay allowed', () => {
  for (const c of ALLOWED) assert.equal(check(c), null, `check must pass: ${c}`);
  for (const shell of SHELLS) for (const role of ['builder', 'lead']) for (const c of ALLOWED) assert.equal(allowed(c, role, shell), true, `${role}/${shell}: ${c}`);
});
