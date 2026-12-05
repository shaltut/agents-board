// #6375: three read-only shell shapes the guard blocked (iHop night). Pure: nothing here is run, each string is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role = 'builder') => evaluate({ tool: 'shell', command, role, protectedBranches: ['main', 'master'] }) as { allow: boolean; reason?: string };

// (1) a double-quoted echo text that starts "$var:" next to a substitution was read as a command line: its first word, filled in by
// the shell, and its first argument, a substitution. A word that ends in a literal ":" (or any tail git does not end in) cannot be git.
test('#6375 (1): "$var: $(...)" in an echo text passes; a filled program that can be git is still refused', () => {
  const allowed = [
    'for pc in A:B:C D:E:F; do IFS=: read p c s <<< "$pc"; echo "$p: $(cb show $c 2>&1 | grep -E "(QLEAD|QA[123])@.*$s" | head -1)"; done',
    'r=1; echo "$r: $(gh pr view 1 | head -1)"',
    'echo "$a- $(true)"',
    'echo "$a.b: $(true)"',
    'echo "${r}: $(true) y"',
    'echo "$r: `true`"',
    'printf \'%s\\n\' "$r: $(git status)"',
  ];
  for (const c of allowed) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
  // a word that can still end in git: bare, with a path, a glob, an .exe, or a default: refused as before
  const refused = [
    'echo "$r $(true)"',
    'echo "$G $(true)"',
    '$G $(echo push) origin main',
    '"$G" $(echo push) origin main',
    'echo "x"; $G$(echo -f) push origin main',
    '$G* $(echo push) origin main',
    '$G? $(echo push) origin main',
    '${G}git $(echo push) origin main',
    '${G}.exe $(echo push) origin main',
  ];
  for (const c of refused) assert.equal(ask(c).allow, false, c);
});

// (2) herdr pane read $p is herdr's own subcommand, not the shell's read builtin that stores into the variable $p names
test('#6375 (2): "herdr pane read $p" is not the read builtin; every real taker is still refused', () => {
  const allowed = [
    'for p in w5:p1A w5:p1E w5:p4 w5:p11; do echo "== $p"; herdr pane read $p 2>&1 | grep -iE "quota|resets|limit|error|exhaust" | tail -3 | cut -c1-200; done',
    'herdr pane read $p',
    'for p in a b; do herdr pane read $p | tail -3; done',
    'herdr pane read "$p"',
    'herdr tab read $p',
    'p=a; herdr pane read ${p}',
  ];
  for (const c of allowed) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
  const refused = [
    'read $p',
    'for p in a b; do read $p; done',
    'for p in a b; do foo read $p; done',
    'herdr pane list; read $p',
    'read herdr pane read $p',
    'read -r herdr pane read $p',
    'herdr pane read $p; read $p',
    'herdr pane read "$(read $p)"',
    'mapfile $p',
    'printf -v $p x',
    'herdr tab create --env CB_ROLE=reviewer',
    'for p in a; do herdr tab create --env CB_ROLE=reviewer; done',
    'herdr "pane" read $p; echo $(read $p)',
    // herdr made the builtin: an alias (it takes effect on a later line), a function, an eval or a source, a command wrapper
    'shopt -s expand_aliases\nalias herdr=read\nherdr pane read $p',
    'herdr() { read "$@"; }; herdr pane read $p',
    'function herdr { builtin read "$@"; }; herdr pane read $p',
    'al\\ias herdr=read; herdr pane read $p',
    'source ./f; herdr pane read $p',
    'command herdr pane read $p',
  ];
  for (const c of refused) assert.equal(ask(c).allow, false, c);
});

// (3) the body of a gh PR comment (a heredoc with a quoted delimiter, read from stdin) is text: backticks in it are not substitutions
test('#6375 (3): backticks in the text body of a gh comment heredoc are text; a body the shell would run is still refused', () => {
  const allowed = [
    "gh pr comment 1 --body-file - <<'EOF'\nthe env var is read (unset when `env -i` runs)\nEOF",
    "gh pr comment 1 --body-file - <<'EOF'\n- env var FOO\n- `read $x`\nEOF",
    "gh pr review 1 --comment --body-file - <<'EOF'\nuse `env -u X` or `unset Y`\nEOF",
    "cd /tmp && gh pr comment 1 --body-file - <<'EOF'\nuse `env -i` and `read $x` in prose\nEOF",
    "gh pr comment 1 --body-file - <<'EOF'\nan env var\nEOF",
  ];
  for (const c of allowed) assert.equal(ask(c).allow, true, `${c}: ${ask(c).reason}`);
  const refused = [
    // an unquoted delimiter: the shell runs the backticks
    'gh pr comment 1 --body-file - <<EOF\n`env -i x`\nEOF',
    'gh pr comment 1 --body-file - <<EOF\n$(env -i x)\nEOF',
    // a header that is not the plain form
    "gh pr comment $(env -i true) --body-file - <<'EOF'\ntext\nEOF",
    "gh pr comment 1 --body-file - <<'EOF'\ntext\nEOF\nenv -i x",
    "gh pr comment 1 --body-file - <<'EOF'\ntext\nEOF\necho `env -i x`",
    // a line that is itself an env -i command, or a body that names a seat variable: judged whole, as before
    "gh pr comment 1 --body-file - <<'EOF'\n`env -i`\nEOF",
    "gh pr comment 1 --body-file - <<'EOF'\n`unset CB_ROLE`\nEOF",
    // not a gh text form
    "cat <<'EOF'\n`env -i x`\nEOF",
    "bash <<'EOF'\nenv -i x\nEOF",
    'env CB_ROLE=lead cb next',
    'export CB_ROLE=lead',
    'unset CB_ROLE',
    'env -u CB_ROLE cb next',
  ];
  for (const c of refused) assert.equal(ask(c).allow, false, c);
});

// the word-tail test reads a word once from its last $: a long word of expansions costs what it did
test('#6375: a long filled word stays linear', () => {
  const word = '$a'.repeat(20000) + ':';
  const t = process.hrtime.bigint();
  ask(`echo "${word} $(true)"`);
  ask(`${word} $(true)`);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e9 < 5, 'under 5 s for two 40 KB words');
});
