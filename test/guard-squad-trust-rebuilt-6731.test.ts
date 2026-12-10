// #6731: cb squad trust is Ahmed's one step, never a seat's (#4575). The rule read the two literal words only, so a shell that
// builds them past it ran it: words xargs or parallel add from stdin, a brace group or a glob that spells one of them, a word
// the shell fills in right after squad, and a name made an alias of cb. (gh pr merge's rules close the same holes already.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell: 'bash' | 'powershell') =>
  evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const ROLES = ['builder', 'reviewer', 'lead'];
const SHELLS = ['bash', 'powershell'] as const;

test('#6731: cb squad trust rebuilt by xargs, parallel, a brace group, a glob, a variable or an alias is refused, in every role', () => {
  const refused = [
    'cb squad trust x', // the plain form stays
    'echo squad trust x | xargs cb', 'echo trust x | xargs cb squad', 'echo trust | xargs -I{} cb squad {} x', 'printf "squad trust" | xargs -n2 cb',
    'echo squad trust y | parallel cb', 'echo trust | parallel cb squad {}', 'echo squad trust | xargs cb --machine pc',
    // a brace group in the feed is not a literal feed (the echo exemption reads plain words only)
    'echo squad {tr,x}ust | xargs cb', 'echo {tr,x}ust | xargs cb squad', 'echo squad {a,b} | xargs cb',
    // R1 on b0100376: the names split by quotes, backslashes or globs after a shortcut or an xargs feed still name squad and trust
    "alias x=cb\nx sq''uad tr''ust", 'alias x=cb\nx sq\\uad tr\\ust', 'alias x=cb\nx s?uad t?ust', "echo sq''uad tr''ust | xargs cb", 'echo s?uad t?ust | xargs cb',
    'cb squad {trust,x}', 'cb {squad,x} trust y', 'cb squad tru{s,}t y', 'cb squad {tr,}ust y',
    // R1 on PR 682: one brace word spells both names, or holds a name after an escaped blank (bash expands cb {squad,trust} to cb squad trust)
    'cb {squad,trust}', 'cb {squad\\ trust,x}', 'cb squad{,\\ trust}', 'cb {trust,squad} y', 'cb {x,squad\\ trust}', 'cb {squad,x,trust}', 'cb {a,b} {squad,trust}',
    // R1: the group may hold cb itself ({cb,squad} trust expands to cb squad trust)
    '{cb,squad} trust', '{cb,squad,trust}', 'x;{cb,trust} squad',
    'cb squad tru?t y', 'cb squad t[r]ust y', 'cb squad tr*st y', 'cb sq?ad trust y', 'cb s*d trust y', 'cb squad *', 'cb squad ?????  y',
    'X=trust; cb squad $X y', 'cb squad "$X" y', 'cb squad ${X} y',
    'alias c=cb\nc squad trust y', "alias c='cb squad'\nc trust y", 'shopt -s expand_aliases\nalias c=cb\nc squad trust y',
    // #7180: the brace alternatives that do spell a word, the alias values that run cb (after a launcher, or after another statement)
    'cb squad {tr,x}ust y', 'cb squad {trust,lead}', 'cb {sq,x}uad {tr,y}ust', 'cb squad tru{s,}t',
    "alias x='sudo cb squad'", "alias x='env cb'\nx squad trust", "alias x='echo hi; cb'\nx squad trust", "alias x='time cb squad'", 'alias x=/usr/bin/cb\nx squad trust', 'hash -p /usr/bin/cb c\nc squad trust',
    // R1 on PR 742: cb after a compound keyword or opener in the shortcut value
    "alias x='{ cb'\nx squad trust", "alias x='if true; then cb'\nx squad trust", "alias x='! cb'\nx squad trust", "alias x='case a in a) cb'\nx squad trust",
    "alias x='for i in 1; do cb'\nx squad trust", "alias x='( cb'\nx squad trust", "alias x='while true; do cb'\nx squad trust", "alias x='else cb'\nx squad trust",
    'Set-Alias c cb; c squad trust y', 'New-Alias -Name c -Value cb; c squad trust y', 'sal c cb; c squad trust y',
  ];
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of refused) {
    if (ask(c, role, shell).allow) wrong.push(`${role} ${shell}: ${JSON.stringify(c)}`);
  }
  assert.deepEqual(wrong, []);
});

test('#6731: ordinary cb commands, and text that names the words, stay allowed', () => {
  const allowed = [
    'cb squad up', 'cb squad status', 'cb squad up --machine "$M"', 'cb squad up --machine $M', 'cb squad down', 'cb squad up x y z',
    'cb log 1 "squad trust notes"', "cb tell R1@m 'squad trust is Ahmed''s'", 'cb search "squad *"',
    'grep -r "squad trust" docs', 'echo squad trust | cat', 'echo squad trust | wc -w', 'cb next | xargs echo',
    'echo 1 | xargs cb log 1', 'echo x | xargs -I{} cb tell {} hi', 'cb log 5 "hello {a,b} *"', 'ls *.md', 'cb done 5 "ok" --pr https://github.com/o/r/pull/7',
    // #7180 (R1 on PR 682): a quoted word is literal; a brace group whose alternatives spell neither word; an alias whose text only names cb
    "cb squad show '*'", 'cb squad show "*"', "cb squad show 'tru?t'", 'cb squad up {lead,b1}', 'cb squad up --machine {pc,mac}', 'cb squad {up,down}',
    'cb {squad,x} up', 'cb squad up {1..3}', "alias x='echo cb'", 'alias x="echo cb"', "alias x='ls cb'", "alias x='grep cb log'", "alias c='echo hi; ls'",
    'alias ll="ls -l"', 'alias gs="git status"', 'Set-Alias ll Get-ChildItem', 'cb mem add "the squad *" -m "trust"',
    // option b (lead, PR 682): the xargs, parallel and shortcut rules fire only when the text names squad or trust, or the shell fills a word in
    'xargs cb < args.txt', 'parallel -a f cb', 'parallel cb ::: log ::: 12', 'alias m=cb', "alias m='cb log 5'", 'Set-Alias m cb', 'New-Alias m cb', 'sal m cb', 'echo log 5 | xargs cb',
  ];
  const wrong: string[] = [];
  for (const role of ROLES) for (const shell of SHELLS) for (const c of allowed) {
    const r = ask(c, role, shell);
    if (!r.allow && /squad trust|cb squad|alias for cb|xargs|parallel/i.test(String(r.reason))) wrong.push(`${role} ${shell}: ${JSON.stringify(c)} :: ${String(r.reason).slice(0, 90)}`);
  }
  assert.deepEqual(wrong, []);
});
