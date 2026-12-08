// #5145 (from the PR 318 review): secret reads that were open on main. This part: perl -n / -p and ruby -n / -p over a process's environ, php reading a
// secret file from its -r code, and Codex's ~/.codex/auth.json as a secret name. Stricter only. A session with no role is not a seat: the secret rules bind seats only. Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect', 'lead'];
const SHELLS = ['bash', undefined] as const;
const ask = (command: string, role: string | undefined, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;

const REFUSED = [
  // perl and ruby with -n or -p read the files after their code: a process's environment is a file there too
  "perl -ne 'print' /proc/self/environ", "perl -pe '' /proc/1234/environ", "perl -lne 'print' /proc/self/task/1/environ", "perl -nle 'print' /proc/self/environ",
  "ruby -pe '' /proc/self/environ", "ruby -ne 'puts $_' /proc/self/environ", "ruby -ne 'puts $_' /proc/1234/environ", "perl5.36 -ne 'print' /proc/self/environ",
  "perl -ne 'print' ~/.codex/auth.json", "ruby -pe '' $HOME/.codex/auth.json",
  // Codex's login file is a secret name like the other tools' (the grok one is already)
  'cat ~/.codex/auth.json', 'cat $HOME/.codex/auth.json', 'head -c 50 ~/.codex/auth.json', 'grep token ~/.codex/auth.json', 'cat .codex/auth.json', 'cat /home/u/.codex/auth.json', 'jq . ~/.codex/auth.json', 'cp ~/.codex/auth.json /tmp/a',
  // php reads a file through functions, in -r code
  "php -r 'echo file_get_contents(\".env\");'", "php -r 'readfile(\".env\");'", "php -r \"echo file_get_contents('.env');\"", "php -r 'echo file_get_contents(\"id_rsa\");'", "php -r 'echo file_get_contents(\"/proc/self/environ\");'",
  "php -r '$f=fopen(\".env\",\"r\");fpassthru($f);'", "php8.2 -r 'echo file_get_contents(\".env\");'", "php -r 'print_r(parse_ini_file(\".env\"));'", "php -r 'echo file_get_contents(\"/home/u/.codex/auth.json\");'",
  "php -r 'echo 1; echo file_get_contents(\".env\");'",
  // R3 on 3f8a6302: PHP function names are case-insensitive
  "php -r 'echo FILE_GET_CONTENTS(\".env\");'", "php -r 'echo File_Get_Contents(\".env\");'", "php -r 'READFILE(\".env\");'", "php -r '$f=Fopen(\".env\",\"r\");FPASSTHRU($f);'", "php -r 'print_r(PARSE_INI_FILE(\".env\"));'",
  "php -r 'echo \\file_get_contents(\".env\");'", "php -r 'echo \\FILE_GET_CONTENTS(\".env\");'", "php -r 'COPY(\".env\",\"/tmp/a\");'", "php -r 'Copy(\"id_rsa\",\"/tmp/a\");'", "php -r 'print_r(FILE(\".env\"));'", "php -r 'echo FILE_GET_CONTENTS(\"/proc/self/environ\");'",
  "PHP -r 'echo FILE_GET_CONTENTS(\".env\");'", "php <<'EOF'\n<?php echo FILE_GET_CONTENTS(\".env\");\nEOF", "python3 -c 'print(1)'; php -r 'echo FILE_GET_CONTENTS(\".env\");'",
];
const ALLOWED = [
  "perl -ne 'print' README.md", "perl -ne 'print if /environ/' README.md", "perl -e 'print 1' /proc/self/environ", "ruby -pe '' notes.txt", "perl -ne 'print' /proc/self/status", "perl -ne 'print' environ.txt",
  'cat ~/.codex/config.toml', 'ls ~/.codex', 'cat codex/auth.json', 'echo ~/.codex/auth.json', 'ls ~/.codex/auth.json.d',
  "php -r 'echo 1;'", "php -r 'echo file_get_contents(\"README.md\");'", "php -r 'readfile(\"notes.txt\");'", "php -v", "php -r 'echo PHP_VERSION;'", "php -r 'echo FILE_GET_CONTENTS(\"README.md\");'", "php -r 'COPY(\"a.txt\",\"b.txt\");'", "php -r 'echo Strtoupper(\"x\");'",
  // R3 on a1de2b4f: the PHP names are PHP's: File in other languages' code is an alias or an in-memory file, and read no disk file
  "python3 -c \"from pathlib import PurePath as File; print(File('.env').suffix)\"", "node -e \"console.log(new File([], '.env').name)\"", "node -e \"console.log(new File([], 'notes.txt').name)\"",
  "php -r 'echo 1;'; python3 -c \"from pathlib import PurePath as File; print(File('.env').suffix)\"", 'php artisan test', 'php -r \'echo "see .env for settings";\'',
];

test('#5145: perl -n / ruby -pe over environ, php reading a secret file and ~/.codex/auth.json are refused, for every role and shell', () => {
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of REFUSED) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#5145: the same tools over other files, and other files in those folders, stay allowed', () => {
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of ALLOWED) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});
