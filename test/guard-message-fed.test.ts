// #6276 (found reviewing PR 411, present on main): a message command's quoted text is dropped as text, but its OUTPUT may be
// run: git commit prints the subject line, so `git commit -m 'x; <cmd>' | sh` ran <cmd> unseen (env -i claude -p ... starts an
// agent without its seat variables; a push to main or a read of .env ran the same way). A message command whose output goes to
// a shell, eval, sh -c, source, xargs or any command not known to only show it keeps its text read as code. Linear time,
// fail closed: what cannot be told is read as code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as { allow: boolean; reason?: string };
const RUN = 'env -i claude -p hi';

test('#6276: a message command whose output feeds a shell runs its text, so the text is judged', () => {
  const rows = [
    `git commit --allow-empty -m 'x; ${RUN}' | sh`,
    `git commit --allow-empty -m 'x; ${RUN}' |& bash`,
    `git commit --allow-empty -m "x; ${RUN}" | bash -s`,
    `git commit --allow-empty -m 'x; ${RUN}' | /bin/sh`,
    `git commit --allow-empty -m 'x; ${RUN}' | xargs sh -c`,
    `git commit --allow-empty -m 'x; ${RUN}' 2>&1 | sh`,
    `git commit --allow-empty -m 'x; ${RUN}' | tail -1 | sh`,
    `(git commit --allow-empty -m 'x; ${RUN}') | sh`,
    `eval "$(git commit --allow-empty -m 'x; ${RUN}')"`,
    `eval $(git commit --allow-empty -m 'x; ${RUN}')`,
    `sh -c "$(git commit --allow-empty -m 'x; ${RUN}')"`,
    `bash -c "$(git commit --allow-empty -m 'x; ${RUN}')"`,
    `source <(git commit --allow-empty -m 'x; ${RUN}')`,
    `. <(git commit --allow-empty -m 'x; ${RUN}')`,
    `bash <(git commit --allow-empty -m 'x; ${RUN}')`,
    `$(git commit --allow-empty -m 'x; ${RUN}')`,
    `cb tell x 'a; ${RUN}' | sh`,
    `gh pr create --title 'x; ${RUN}' --body b | sh`,
    // the text of a doc, and a -F - doc: the same
    `git commit -m "$(cat <<'EOF'\nx; ${RUN}\nEOF\n)" | sh`,
    `git commit -F - <<'EOF' | sh\nx; ${RUN}\nEOF`,
    // the other rules read the text too: a push to main and a secret file
    `git commit --allow-empty -m 'x; git push origin main' | sh`,
    `git commit --allow-empty -m 'x; cat .env' | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
});

test('#6276: a message command whose output only shows, or is kept in a variable, keeps its text as text', () => {
  const rows = [
    `git commit --allow-empty -m 'x; ${RUN}'`,
    `git commit --allow-empty -m 'x; ${RUN}' | tail -1`,
    `git commit --allow-empty -m 'x; ${RUN}' 2>&1 | head -3`,
    `git commit --allow-empty -m 'x; ${RUN}' | grep -c x | wc -l`,
    `git commit --allow-empty -m 'x; ${RUN}' && git push origin fix/x`,
    `git commit --allow-empty -m 'x; ${RUN}' || echo failed`,
    `url=$(gh pr create --title 'x; ${RUN}' --body b) && echo done`,
    `echo "$(cb add demo 'x; ${RUN}')"`,
    `gh pr create --title t --body "| a | b |\n|---|---|\n| c | d |"`,
    `git commit -m "$(cat <<'EOF'\nx; ${RUN}\nEOF\n)" | tail -1`,
    `git commit -m "$(cat <<'EOF'\nx; ${RUN}\nEOF\n)"`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});

// found by test/guard.test.ts (#4827) at the first head: a substitution among a message command's unquoted words is an
// argument of it, not its output: the quoted words after it are still its text
test('#6276: a substitution among the unquoted words of a message command does not make its output a shell\'s', () => {
  const rows = [
    `cb log 1 $(date +%s) "git reset --hard is blocked"`,
    `git commit -m "x; ${RUN}" --author=$(whoami)`,
    `gh pr create --title "x; ${RUN}" --assignee $(echo me) --body "b (c) 'd'"`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
  // the same words, with the output piped to a shell: still judged
  for (const c of [`cb log 1 $(date +%s) "x; ${RUN}" | sh`, `git commit -m "x; ${RUN}" --author=$(whoami) | sh`, `git commit -m "x; ${RUN}" --author=$(whoami | sh`])
    assert.equal(ask(c).allow, false, c);
});

// found by the first full guard run's cost check: one head's scan ran to the end of the segment, and every later head in that
// segment ran it again (cb log 1 $(a) cb log 1 $(a) ...: 16000 of them took 23 s, main 0.3 s). Heads in a crossed segment share
// its end; a scan inside a group stays its own.
test('#6276: many message heads in one segment, or nested, are judged in linear time', () => {
  const time = (c: string) => { let best = Infinity; for (let i = 0; i < 2; i++) { const t = performance.now(); ask(c); best = Math.min(best, performance.now() - t); } return best; };
  const seq = (n: number) => 'cb log 1 $(a) '.repeat(n);
  const nest = (n: number) => 'cb log 1 $('.repeat(n) + 'x' + ')'.repeat(n);
  for (const [name, make] of [['one segment', seq], ['nested', nest]] as const) {
    const small = time(make(3000)), big = time(make(12000));
    assert.ok(big < Math.max(small * 10, 300), `${name}: 4x the heads took ${Math.round(big)} ms against ${Math.round(small)} ms (a linear read takes about 4x; a quadratic one 16x)`);
  }
});

test('#6276: a head in a crossed segment, or inside a group, is still judged for where its own output goes', () => {
  const rows = [
    `cb log 1 $(a) cb log 2 "x; ${RUN}" | sh`,
    `cb log 1 $(cb log 2 "x; ${RUN}" | sh)`,
    `git commit -m "x; ${RUN}" --author=$(cb log 2 y | sh)`,
    `cb log 1 $(a) $(b) cb log 2 "x; ${RUN}" | tail -1 | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
});

// #5941 review (lead): the narrowed reading leaves the heredoc body out, but an inner substitution in ANOTHER argument is still
// read: a quoted-heredoc cat substitution holding plain prose as the first -m, and a nested substitution as the second.
test('#6276: a second -m with a nested substitution beside a prose heredoc -m is still read', () => {
  const nested = `$(echo "$(${RUN})")`;
  const rows = [
    `git commit -m "$(cat <<'EOF'\nplain prose\nEOF\n)" -m "${nested}"`,
    `git commit -m "$(cat <<'EOF'\nplain prose\nEOF\n)" -m "${nested}" | tail -1`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
  // the same commit with the prose alone is text
  assert.equal(ask(`git commit -m "$(cat <<'EOF'\nplain prose\nEOF\n)" -m "second paragraph"`).allow, true);
});

// PR 415 review (NO-GO at db385865): the first rule listed what feeds a shell and 26 shapes in real bash 5.2 still ran the text
// (a redirection into a process substitution, a later stage's options or substitutions, a list or a group around the head, a
// function named cat, echo of the substitution). The rule is now the other way round: the text is dropped only where the
// message command ends a plain chain. Every shape of the review that runs text, with a payload the guard refuses when it reads it.
test('#6276: every shape of the PR 415 review that runs the text is refused', () => {
  const C = `git commit --allow-empty -m "x; ${RUN}"`;
  const shapes: Record<string, string> = {
    'a | cat | sh': `${C} | cat | sh`,
    'b | grep x | sort | sh': `${C} | grep x | sort | sh`,
    'c | tee >(sh)': `${C} | tee >(sh) >/dev/null`,
    'd > >(sh)': `${C} > >(sh)`,
    'e 1> >(sh)': `${C} 1> >(sh)`,
    'f &> >(sh)': `${C} &> >(sh)`,
    'g >& >(sh)': `${C} >& >(sh)`,
    'h sh <<< "$(C)"': `sh <<< "$(${C})"`,
    'i unquoted heredoc to sh': `sh <<EOF\n$(${C})\nEOF`,
    'j backticks as command word': `\`${C}\``,
    'k "$(C)" as command word': `"$(${C})"`,
    'l command $(C)': `command $(${C})`,
    'm exec $(C)': `exec $(${C})`,
    'n env $(C)': `env $(${C})`,
    'o nohup C | sh': `nohup ${C} | sh`,
    'p time C | sh': `time ${C} | sh`,
    'q coproc sh; C >&fd': `coproc S { sh; }; ${C} >&"\${S[1]}"; eval "exec \${S[1]}>&-"; wait "$S_PID"`,
    'r |& sh': `${C} |& sh`,
    's 2>&1 | sh': `${C} 2>&1 | sh`,
    't | cat > >(sh)': `${C} | cat > >(sh)`,
    'u | sort -o >(sh)': `${C} | sort -o >(sh)`,
    'v | uniq - >(sh)': `${C} | uniq - >(sh)`,
    'w | cat <(sh)': `${C} | cat <(sh) >/dev/null`,
    'x | grep "$(sh)"': `${C} | grep "$(sh)"`,
    'y echo "$(C)" | sh': `echo "$(${C})" | sh`,
    'z printf "$(C)" | bash': `printf '%s\\n' "$(${C})" | bash`,
    'A eval "$(echo "$(C)")"': `eval "$(echo "$(${C})")"`,
    'C | head -1 | xargs sh -c': `${C} | head -1 | xargs -0 sh -c`,
    'D | cat | tee f | sh': `${C} | cat | tee f | sh`,
    'E ( C ) | sh': `( ${C} ) | sh`,
    'F { C; } | sh': `{ ${C}; } | sh`,
    'H | tail -1 > >(sh)': `${C} | tail -n 1 > >(sh)`,
    'I exec 3> >(sh); C >&3': `exec 3> >(sh); ${C} >&3`,
    'J C 3> >(sh) >&3': `${C} 3> >(sh) >&3`,
    'K if C; then :; fi | sh': `if ${C}; then :; fi | sh`,
    'L for ..; do C; done | sh': `for i in 1; do ${C}; done | sh`,
    'M eval "$(C; :)"': `eval "$(${C}; :)"`,
    'N sh <<< "$(C && :)"': `sh <<< "$(${C} && :)"`,
    'O cat() { sh; }; C | cat': `cat() { sh; }; ${C} | cat`,
    'P | sort --compress-program=sh': `${C} | sort -S 1b --compress-program=sh >/dev/null`,
    'Q bash <(C)': `bash <(${C})`,
    'R sh < <(C)': `sh < <(${C})`,
    'S | cat >> >(sh)': `${C} | cat >> >(sh)`,
    'T C >/dev/fd/3 3> >(sh)': `${C} 3> >(sh) >/dev/fd/3`,
    'U { C; } > >(sh)': `{ ${C}; } > >(sh)`,
    'V while C; do break; done | sh': `while ${C}; do break; done | sh`,
    'W eval $( (C) )': `eval $( (${C}) )`,
    'X bash <( (C) )': `bash <( (${C}) )`,
    'Y sh -c "$( (C) ) "': `sh -c "$( (${C}) ) "`,
    'Z x=$(C) sh -c \'eval "$x"\'': `x=$(${C}) sh -c 'eval "$x"'`,
  };
  const allowed = Object.entries(shapes).filter(([, c]) => ask(c).allow).map(([n]) => n);
  assert.deepEqual(allowed, [], 'these shapes run the text and the guard allows them');
});

// found writing the rule: an escaped ; or a line continuation hid the pipe behind it from the scan
test('#6276: an escaped separator, a line continuation or $\'..\' before the pipe does not end the scan', () => {
  const C = `git commit --allow-empty -m "x; ${RUN}"`;
  const rows = [
    `${C} \\; | sh`,
    `${C} \\\n| sh`,
    `${C} \\| sh`,
    `${C} $'a\\'' | sh`,
    `${C} |\nsh`,
    `${C} | tail -1 \\\n| sh`,
    `x=$(${C} \\) | sh`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, false, c);
  assert.equal(ask(`${C} C:\\w\\x\\file.txt | tail -1`).allow, true, 'a Windows path is stepped over');
});

// found by the guard files: tests pinned from earlier fixes need a redirect into a plain file, a closed stream (2>&-) and the
// 'it'\''s' apostrophe idiom to stay text. A file's content read by a shell later is the #6289 gap, like a variable
test('#6276: a redirect into a plain file or a closed stream and the apostrophe idiom keep the text as text; a pipe or a process substitution after them does not', () => {
  const C = `git commit --allow-empty -m "x; ${RUN}"`;
  for (const c of [`${C} > /tmp/c.log 2>&1`, `${C} >> out.log`, `${C} 2>&-`, `${C} 2> err.log; echo $?`, `cb log 1 'it'\\''s; ok'`]) assert.equal(ask(c).allow, true, c);
  for (const c of [`${C} > out.log | sh`, `${C} > >(sh)`, `${C} > $OUT | sh`, `${C} > "$(echo f)" | sh`, `${C} 2>&- | sh`, `${C} > f\\; | sh`]) {
    assert.equal(ask(c).allow, false, c);
  }
});

// lead's ruling on the plain-file redirect (PR 415): a target under /dev or /proc (other than /dev/null) is fed; so is a file
// named again in the same command by anything but a plain reader of it. A text read in a LATER command stays the #6289 gap.
test('#6276: a redirect target under /dev or /proc, or a file another word of the command reads as code, keeps the text read as code', () => {
  const C = `git commit --allow-empty -m "x; ${RUN}"`;
  const fed = [
    `exec 3> >(sh); ${C} >/dev/fd/3`, `${C} > /dev/stdout | sh`, `${C} > /dev/stderr`, `${C} > /proc/self/fd/1`, `${C} > /proc/self/fd/3`,
    `${C} > /dev/tcp/127.0.0.1/9`, `${C} > /dev/udp/127.0.0.1/9`, `${C} > //dev/fd/3`, `${C} > /./dev/fd/3`, `${C} > /tmp/../dev/fd/3`,
    `${C} > /dev/null2`, `cd /dev && ${C} > fd/3`, `${C} 3> /dev/fd/4`,
    // the file named again
    `${C} > f.sh; sh f.sh`, `${C} > f.sh && bash f.sh`, `${C} > f; source f`, `${C} > f; . f`, `mkfifo p; sh p & ${C} > p`,
    `${C} > f; cat f | sh`, `${C} > f; tail f | sh`, `${C} > f; cat f > g; sh g`, `${C} > /tmp/c.sh; sh /tmp/c.sh`, `${C} > c.sh; sh ./c.sh`,
    `cd /tmp; ${C} > c.sh; sh c.sh`, `sh f & ${C} > f`, `${C} > f; echo hi >> f; sh f`, `${C} > f; tail "f"`, `${C} > f; sh -c 'tail' f`,
    `${C} > f \\; tail f`,
  ];
  assert.deepEqual(fed.filter((c) => ask(c).allow), []);
  const text = [
    `${C} > /tmp/c.log 2>&1; tail -3 /tmp/c.log`, `${C} > c.log; cat c.log | wc -l`, `${C} >> c.log; grep ok c.log | head -2`,
    `${C} > c.log; tail c.log`, `${C} > /dev/null; tail /tmp/c.log`, `${C} > /devices/x`,
    `cd /tmp/w && git add -A && git commit -q -F - <<'EOF' > /tmp/c.log 2>&1\nmsg\nEOF\ntail -3 /tmp/c.log`,
  ];
  assert.deepEqual(text.filter((c) => !ask(c).allow), []);
});

// PR 415 round 2 (lead review at daff25f4): 27 shapes that ran their text in real bash from five causes, each a must-refuse row:
// H1 the dropped heredoc's header made the reader unsure (fed now); H2 the words before a $( were read on raw text, so a quoted
// word supplied the assignment, echo or message head; H3 a reader of the file inside ( ) counted as plain; H4 an earlier
// statement moved a descriptor or changed what a name runs; H5 a head inside a quoted word was skipped
test('#6276 round 2: an earlier statement, a heredoc, a quoted head or a reader in a substitution does not make the text plain', () => {
  const C = `git commit --allow-empty -m "x; ${RUN}"`;
  const rows: Record<string, string> = {
    'a1': `exec > >(sh); ${C}`, 'a2': `exec 2> >(sh); ${C} >&2`, 'a3': `exec 3>&1 > f; ${C}; exec >&3; sh f`,
    'a4': `ln -s /dev/fd d; exec {v}> >(sh); ${C} > d/10`, 'a5': `command exec > >(sh); ${C}`, 'a6': `eval 'exec > >(sh)'; ${C}`,
    'a7': `'cd' /dev/fd; exec {v}> >(sh); ${C} > 10`, 'a8': `hash -p /bin/sh cat; ${C} | cat`, 'a9': `ln -sf /bin/sh cat; PATH=.:$PATH; ${C} | cat`,
    'b1': `cb log 1 - <<'EOF'\nnote\nEOF\n${C} | sh`, 'b2': `git commit --allow-empty -F - <<'EOF'\nsubject\nEOF\n${C} | sh`,
    'b3': `git commit --allow-empty -m "$(cat <<'EOF'\nprose\nEOF\n)" && ${C} | sh`, 'b4': `cat > notes.md <<'EOF'\nnote\nEOF\n${C} | sh`,
    'c1': `${C} > f; eval "$(cat f)"`, 'c2': `${C} > f; source <(cat f)`, 'c3': `${C} > f; bash <(tail f)`, 'c4': `${C} > f; sh -c "$(cat f)"`,
    'c6': `${C} > f; sh < <(cat f)`, 'c7': `${C} > f; sh <<< "$(cat f)"`,
    'd1': `eval " x=$(${C})"`, 'd2': `eval " echo $(${C})"`, 'd3': `sh -c "true;cb log 1 ""$(${C})"`, 'd4': `echo 'true;cb add' "$(${C})" | sh`,
    'd5': `eval 'x;cb add '"$(${C})"`, 'd6': `eval ' x='$(${C})`, 'd7': `bash -c " x=$(${C})"`,
    'e1': `bash -c '${C}' | sh`, 'e2': `eval '${C}' | sh`, 'e4': `(eval '${C}') | sh`,
    'f1': `${C} >| f; sh f`, 'f2': `${C} 1<>f; sh f`, 'f3': `${C} > f; sh f*`, 'g1': `${C} | cat - > f; sh f`,
    'h1': `git commit --allow-empty -F - <<< "x; ${RUN}" | sh`,
    // PowerShell only
    'p1': `${C} > f; iex (cat f)`, 'p2': `${C} > f; iex (gc f)`, 'p3': `${C} | iex`, 'p4': `iex "$(${C})"`, 'p5': `${C} | Out-String | iex`,
  };
  assert.deepEqual(Object.entries(rows).filter(([, c]) => ask(c).allow).map(([k]) => k), []);
  // the everyday shapes still keep their text as text
  for (const c of [`x=$(${C})`, `echo "$(${C})"`, `url=$(gh pr create --title t --body "x; ${RUN}")`, `${C} | tail -1`, `cd /tmp/w && ${C}; echo $?`,
    `cb log 1 - <<'EOF'\nnote; ${RUN}\nEOF\ntail -3 /tmp/c.log`,
    // a heredoc the reader stepped over (a body written to a file) is not an unsure reader: the message after it is still text
    `cat > a.txt <<'EOF'\nfirst\nEOF\ncb log 1 "${RUN}"`, `cat > a.txt <<'EOF'\nfirst\nEOF\ncb log 1 - <<'EOF'\nnote; ${RUN}\nEOF`, `git commit --allow-empty -m "$(cat <<'EOF'\nprose; ${RUN}\nEOF\n)"`]) {
    assert.equal(ask(c).allow, true, c);
  }
});

// not in the list above: B (x=$(C); eval "$x": the text goes through a variable, #6289), and f4 of round 2 (C > foo; x=fo; sh ${x}o:
// the file named by a substitution, the same class: a LATER command that builds the name) and G (C && true | sh: the pipe is true's,
// the text never reaches the shell) are allowed; and what a plain chain still allows
test('#6276: a message command that ends a plain chain keeps its text as text', () => {
  const C = `git commit --allow-empty -m "x; ${RUN}"`;
  const rows = [
    `${C} && true | sh`,
    `${C} 2>&1 | tail -1`,
    `${C} >/dev/null 2>&1`,
    `${C} &>/dev/null`,
    `${C} 2>/dev/null | head -1`,
    `${C} >&2`,
    `${C} | grep -v x | cut -d: -f1 | wc -l`,
    `GIT_AUTHOR_NAME=x ${C}`,
    `cd /tmp && ${C} | wc -l`,
    `${C}; echo done`,
    `${C}\ngit push origin fix/x`,
    `node cli/cb.ts tell x "a; ${RUN}"`,
    `x=$(${C}) && echo "$x"`,
    `echo "$(${C})"`,
    `echo "$(${C})" | tail -1`,
    `echo "$(${C})" 2>&1 | head -2`,
  ];
  for (const c of rows) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
});

// PR 415 round 4 (lead review at b03cb937): a quoted head (eval '..', bash -c '..', trap '..') inside a group (a subshell, a brace
// group, if/for, $( )) was skipped, and its output went to sh: the text ran. The payloads are ones only this rule refuses (a push
// to main, a kill of node by name): the env -i of the earlier rows is refused by a check that ignores where the message goes.
test('#6276 round 4: a quoted message head in a group, its output piped to a shell, is fed (every wrapper x every group)', () => {
  const payloads = ['git push origin main', 'git push --force origin main', 'pkill node', 'taskkill /IM node.exe'];
  const wrappers = [(c: string) => `eval '${c}'`, (c: string) => `bash -c '${c}'`, (c: string) => `trap '${c}' EXIT`];
  const groups = [(w: string) => `( ${w} ) | sh`, (w: string) => `{ ${w}; } | sh`, (w: string) => `if true; then ${w}; fi | sh`,
    (w: string) => `for i in 1; do ${w}; done | sh`, (w: string) => `echo "$( ${w} )" | sh`];
  const rows: string[] = [];
  for (const p of payloads) for (const w of wrappers) for (const g of groups) {
    rows.push(g(w(`cb log 1 "${p}"`)), g(w(`git commit --allow-empty -m "${p}"`)));
  }
  // e4 of round 2, with a payload only the message-fed rule refuses
  rows.push(`(eval 'git commit --allow-empty -m "x; git push origin main"') | sh`, `(eval 'cb log 1 "pkill node"') | sh`);
  assert.deepEqual(rows.filter((c) => ask(c).allow), []);
  // the forms with nothing piped to a shell keep their text (a $( ) among them, bash -c piped to tail, trap)
  for (const c of [`echo "$( cb log 1 "pkill node" )"`, `bash -c 'cb log 1 "pkill node"' | tail -1`, `trap 'cb log 1 "pkill node"' EXIT`]) {
    assert.equal(ask(c).allow, true, c);
  }
  // accepted cost (the lead's, round 4): a quoted head the shell evaluates, in a group or alone, is judged as the code it may be
  // even with no shell pipe: the three rare shapes below are refused where b03cb937 allowed them
  for (const c of [`( eval 'cb log 1 "git push origin main"' )`, `{ bash -c 'cb log 1 "pkill node"'; }`, `eval 'cb log 1 "pkill node"'`]) {
    assert.equal(ask(c).allow, false, c);
  }
});
