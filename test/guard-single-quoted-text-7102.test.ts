import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

// #7102: single-quoted text is data. A word that held a double quote AND a $( ) or a backtick span was read as code even when every
// expansion sat inside its single quotes (runnerArg: raw.includes('"') and ' $ ' for a backtick), so a reviewer's review text
// (M='...'; gh pr comment 648 --body "$M") that quoted `${g} pr merge 5` and "$X" was judged as commands and refused as a merge.
type V = { allow: boolean; kind?: string; reason?: string };
const sh = (command: string, role: string): V => evaluate({ tool: 'shell', command, role, protectedBranches: ['main'] }) as V;
const BT = '`';
const ROLES = ['builder', 'reviewer', 'qa'];

// the shape R1 reported: a long single-quoted M with code spans, ${f} fields and a "$X" call, then three commands piped to tail
const REVIEW = [
  'Finding 1 (MEDIUM): a word filled in before pr is judged.',
  `Rows: ${BT}execSync(${BT}\${g} pr merge 5${BT})${BT} and ${BT}execSync(${BT}\${g} pr merge 5 --squash${BT})${BT} are refused.`,
  `Also ${BT}. \${f}${BT} and ${BT}echo \${s} | sh${BT}; the field ${BT}$X${BT} and a <X> word.`,
  'Test: [strings(filled, "$X"), false] holds (parens, double quotes).',
  'Fix: parse the word.',
].join('\n');

// R1's exact refused text (shape given on the card): refused on main as "gh pr merge: only the lead merges pull requests"
const R1_EXACT = [
  'Right: JS_FIELD is U+E000, the scanner reads it as a field.',
  `const g="gh"; execSync(${BT}\${g} pr merge 5${BT}) and push or merge rows through field stay refused.`,
  'HIGH, kit/guard/core.mjs evaluateOne, second pass ([strings(filled, "$X"), false]).',
  'PR names only program-word widening (${g} pr merge 5); wider.',
  `require("child_process").execSync(${BT}<X>${BT}) and ${BT}. \${f}${BT} and ${BT}echo \${s} | sh${BT}.`,
].join('\n');

test("R1's exact review text, posted with gh pr comment, cb log and cb tell on one line, is data", () => {
  const log = 'GO: rows \\$X and . \\${f} stay refused', tell = `GO ${BT}\\${BT}. \\\${f}\\${BT}${BT} ok`;
  for (const role of ROLES) {
    for (const c of [
      `M='${R1_EXACT}'; gh pr comment 648 --body "$M" | tail -1`,
      `M='${R1_EXACT}'; gh pr comment 648 --body "$M" | tail -1; cb log 7077 "${log}" | tail -1; cb tell seat "${tell}" | tail -1`,
    ]) {
      const v = sh(c, role);
      assert.equal(v.allow, true, `${role}: ${c.slice(0, 60)}: ${v.reason?.slice(0, 120)}`);
    }
  }
});

test('single-quoted text holding a backtick span or $( ) and a double quote is data', () => {
  for (const role of ROLES) {
    for (const c of [
      `echo '${BT}$HOME${BT} "x"'`,
      `echo ' $ $X "x"'`,
      `printf '%s' '${BT}$X${BT} "x"'`,
      `M='a ${BT}$X${BT} b "$X" c'; echo hi`,
      `M='${BT}$X${BT}"$X"),'; gh pr comment 648 --body "$M" | tail -1`,
      `M='see $(gh pr merge 5) and "x"'; gh pr comment 648 --body "$M"`,
      `M='${BT}\${g} pr merge 5${BT} and "$X"'; gh pr comment 648 --body "$M"`,
      `M='${REVIEW}'; gh pr comment 648 --body "$M" | tail -1`,
      `M='${REVIEW}'; gh pr comment 648 --body "$M" | tail -1; cb log 7077 "R1 GO: rows \\$X and . \\\${f} judged" | tail -1`,
      `M='${REVIEW}'; gh pr comment 648 --body "$M" | tail -1; cb tell seat "GO, ${BT}. \\\${f}${BT} ok" | tail -1`,
    ]) {
      const v = sh(c, role);
      assert.equal(v.allow, true, `${role}: ${c.slice(0, 90)}: ${v.reason?.slice(0, 120)}`);
    }
  }
});

test('an expansion outside the single quotes of such a word is still judged as code', () => {
  for (const role of ROLES) {
    for (const c of [
      `echo 'a "b"'"$(git push origin main)"`,
      `echo '${BT}x${BT} "b"'"$(gh pr merge 5)"`,
      `echo "$(gh pr merge 5)" 'x "y"'`,
      `echo "x ${BT}gh pr merge 5${BT}"`,
      `echo "a 'b' $(git push origin main)"`,
      `echo 'it''s "q"'"${BT}git push origin main${BT}"`,
      `echo \\'$(git push origin main)\\' "x"`,
      `echo "q" ${BT}git push origin main${BT}`,
      `M="${BT}gh pr merge 5${BT}"; echo "$M"`,
      `X='git push origin main'; $X "a"`,
      `echo 'a' "b $(gh pr merge 5) c"`,
      `bash -c 'echo "$(gh pr merge 5)"'`,
      `sh -c 'x "y" ${BT}gh pr merge 5${BT}'`,
      `ssh host 'echo "$(git push origin main)"'`,
      // R2 on PR 662: a program that runs its argument as shell code is no text command: the word stays read as code there, and an
      // assignment that hands its value to a program (FOO='...' cmd) is no plain assignment
      `trap '$(gh pr merge 5)'" " EXIT`,
      `parallel '$(gh pr merge 5)'" " ::: a`,
      `trap '${BT}gh pr merge 5${BT} "x"' EXIT`,
      `foo '${BT}gh pr merge 5${BT} "x"'`,
      `FOO='${BT}gh pr merge 5${BT} "x"' foo`,
      `FOO='${BT}gh pr merge 5${BT} "x"' trap x EXIT`,
      // a quote left open (the apostrophe of it's) is no single-quoted text: the word is read as code, as on main (#6938 rows, runner #43878)
      `echo it's\necho "$(echo "it's"; gh pr merge 5)"`,
      `echo it's "$(gh pr merge 5)"`,
      `echo "x" it's "${BT}gh pr merge 5${BT}"`,
      // a variable that holds such text and is run is still judged
      `M='$(gh pr merge 5) "x"'; eval "$M"`,
      `M='${BT}gh pr merge 5${BT} "x"'; sh -c "$M"`,
      `M='${BT}gh pr merge 5${BT} "x"'; $M`,
      // $'...' (ANSI-C): a backslash keeps \' from ending the string, so the $( ) after it is outside the quotes
      `echo $'\\'' $(git push origin main) ''"y"`,
      `echo $'a\\'b' $(git push origin main) "y"`,
      `echo \\$'x' $(git push origin main) "y"`,
    ]) {
      const v = sh(c, role);
      assert.equal(v.allow, false, `${role}: ${c}`);
    }
  }
});
