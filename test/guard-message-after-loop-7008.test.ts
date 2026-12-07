// #7008: a loop, if or brace group that is closed before a message command does not make that message "fed": its text stays text, as
// it is without the loop. Only a message still inside an open group, or one that goes on to a shell, is read as code. Pure: every
// string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell?: string) => evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', undefined];

test('#7008: a message after a closed loop, if or group is text, as without it', () => {
  const text = 'git push origin (x)';
  const rows = [
    `while true; do echo; done; cb log 1 "${text}"`,
    `for l in a; do echo; done; cb log 1 "${text}"`,
    `for l in a; do echo; done; cb tell o "${text}"`,
    `until false; do echo; done; cb log 1 "${text}"`,
    `if true; then echo; fi; cb log 1 "${text}"`,
    `{ echo; }; cb log 1 "${text}"`,
    `for l in a; do for m in b; do echo; done; done; cb log 1 "${text}"`,
    `for l in a; do echo; done\ncb log 1 "${text}"`,
    `for l in a; do echo; done; git commit -m "${text}"`,
    // R1 on 603: the card's own shape, a read loop fed from a file, and any input redirect before the message
    `while read l; do echo; done < f; cb log 1 "${text}"`,
    `while read l; do echo; done <f; cb log 1 "${text}"`,
    `while read -r l; do echo "$l"; done < notes.txt\ncb log 1 "${text}"`,
    `cat < f; cb log 1 "${text}"`,
    `{ echo; } < f; cb log 1 "${text}"`,
    `sort 0< f; cb log 1 "${text}"`,
    `cb log 1 "${text}" < /dev/null`,
  ];
  const shut: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of rows) {
    if (/git commit/.test(c) && ['reviewer', 'qa', 'investigator'].includes(role)) continue; // a read-only role may not commit at all
    if (!ask(c, role, shell).allow) shut.push(`${role}/${shell}: ${JSON.stringify(c)}: ${ask(c, role, shell).reason?.slice(0, 60)}`);
  }
  assert.deepEqual(shut, [], 'these are refused');
});

test('#7008: a message still inside a group, or going on to a shell, stays read as code', () => {
  const push = 'git push origin main';
  const rows = [
    `for l in a; do cb log 1 "${push}"; done | sh`,
    `for l in a; do echo; done; cb log 1 "${push}" | sh`,
    `{ cb log 1 "${push}"; } | sh`,
    `if true; then cb log 1 "${push}"; fi | sh`,
    `fi; cb log 1 "${push}" | sh`,
    `done; cb log 1 "${push}" | sh`,
    `while true; do cb log 1 "${push}" | sh; done`,
    `time cb log 1 "${push}" | sh`,
    `for l in a; do echo; done; cb log 1 "${push}" | sh`,
    `for l in a; do echo; done; cb log 1 "$(${push})"`,
    // an input redirect is plain now; a heredoc, here-string or process substitution still is not
    `while read l; do echo; done < f; cb log 1 "${push}" | sh`,
    `while read l; do cb log 1 "${push}"; done < f | sh`,
    `cat < f; cb log 1 "${push}" | bash`,
    `cat < f; eval "$(cb log 1 "${push}")"`,
    `sh < <(cb log 1 "${push}")`,
    `bash <<< "$(cb log 1 "${push}")"`,
    `cat < f; sh -c "$(cb log 1 "${push}")"`,
    `cat < f; echo <# \ncb log 1 " #>\n${push}\n<# " #>`,
  ];
  const open: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of rows) if (ask(c, role, shell).allow) open.push(`${role}/${shell}: ${JSON.stringify(c)}`);
  assert.deepEqual(open, [], 'these are allowed');
});
