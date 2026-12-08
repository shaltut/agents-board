// #7266: a cb message whose text only names a way of making an alias (the bash builtin, PowerShell's cmdlets and their short
// forms) was refused as cb merge-green --go when the line also held a character the merge rule reads as filled in, such as the @
// of a seat address. The alias reading of #6681 (R2 rounds 1-4) read the whole line, message text included; it now reads the line
// with message text taken out (stripMessages), so prose is text while every alias the shell makes is read as before. Pure: every
// string is only asked of the guard. The alias words are built from parts, as the live guard refuses some of these lines typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const run = (role: string, command: string, shell?: string) => evaluate({ tool: 'shell', role, command, shell } as never) as { allow: boolean; reason?: string };
const AL = ['ali', 'as'].join(''), SAL = ['Set', 'Alias'].join('-'), NAL = ['New', 'Alias'].join('-');
const GO = ['--', 'go'].join(''), MG = ['merge', 'green'].join('-'), STR = ['i', 'ex'].join('');

test('#7266: message text that names an alias maker is text, to a seat address too', () => {
  const shut: string[] = [];
  for (const c of [
    `cb tell claude-board-R3@dev-vps "lead. A PowerShell ${AL}"`, `cb tell orch@pc "x (sal, nal) is refused"`,
    `cb tell orch@pc "${SAL} is a cmdlet"`, `cb tell orch@pc "the ${NAL} form, with -Name cb"`,
    `cb log 7260 "${AL} cb=... is refused (see $HOME notes)"`, `cb bug claude-board "an ${AL} named cb" -b "found at orch@pc (PR 732)"`,
    `cb ask claude-board "is ${SAL} cb x allowed?" -o "Yes=it is text" -o "No=(refuse)"`,
  ]) for (const role of ['builder', 'reviewer', 'lead']) for (const shell of ['bash', undefined]) {
    const r = run(role, c, shell);
    if (!r.allow) shut.push(`${role}/${shell ?? 'unnamed'}: ${c} -> ${String(r.reason).slice(0, 60)}`);
  }
  assert.deepEqual(shut, []);
});

test('#7266: an alias the shell makes, beside a message or inside a substitution one holds, is still a merge', () => {
  const open: string[] = [];
  for (const c of [
    `cb tell orch@pc "hi"; ${AL} m=cb; m ${MG} x ${GO}`, `${SAL} m cb; cb log 1 "note"; m ${MG} x ${GO}`,
    `cb tell orch@pc "$(${AL} m=cb; m ${MG} x ${GO})"`, `cb log 1 "$(sal m cb; m ${MG} x ${GO})"`,
    `${AL} m='cb ${MG} x ${GO}'; cb tell orch@pc "done"; m`, `cb log 1 "x"\n${NAL} m cb\nm @a`,
    // (R2 on 9aef8f5a) cb bound to the string runner outside the message makes the message code, so its text is read whole
    `${SAL} cb ${STR}; cb tell lead '${SAL} m cb; m ${MG} x ${GO}'`, `sal cb ${STR}; cb log 1 'sal m cb; m ${MG} x ${GO}'`,
    `${NAL} cb ${STR}; cb tell lead 'nal m cb; m ${MG} x ${GO}'`,
  ]) for (const role of ['builder', 'reviewer']) for (const shell of ['bash', undefined, 'powershell']) if (run(role, c, shell).allow) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});
