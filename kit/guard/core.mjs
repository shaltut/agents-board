// Guard core (#4002): one fail-closed rule set for an agent's shell commands, file edits and ask-user tool, keyed by role.
// Pure ES module: no I/O, no imports, no dependencies. A thin per-CLI shim (shim-claude.mjs) reads the hook input and
// CB_ROLE / CB_PROTECTED_BRANCHES / CB_ALLOW_ASK from its pane, calls evaluate, and prints the CLI's block format.
// Deploy with node kit/guard/install.mjs (it copies this file with its shims and probes them); never copy one file alone.
//
// Shell commands: it ignores message text (cb tell, git commit -m, gh --body, quoted-delimiter heredoc bodies written to
// files), so "the shutdown is planned" can be posted. What is left is matched ANYWHERE, like the old hook: a fence fails
// closed (ssh host reboot, nohup, xargs ...). Text the shell would expand ("$(...)", backticks, unquoted heredocs) is
// never stripped.

export const ROLES = Object.freeze(['lead', 'architect', 'owner', 'builder', 'reviewer', 'qa', 'investigator']);
// read and report: no edits, commits or pushes (Q2799: architect and owner keep Edit/Write)
export const READ_ONLY_ROLES = Object.freeze(['reviewer', 'qa', 'investigator']);
// #6854: roles are a library on the board, and the guard judges a seat by its capabilities, which the launcher puts in the
// pane's env as CB_CAPS (a comma list, or none). The guard reads only write (edit, commit, push a feature branch), merge
// (merge a pull request) and lead (prompt panes, ssh to the deploy target); the others gate the board. A built-in role
// launched without CB_CAPS (a seat started before this release) keeps this table, today's rules
export const CAPS = Object.freeze(['lead', 'steer', 'merge', 'design', 'build', 'review', 'qa', 'research', 'write', 'move', 'ask']);
export const BUILTIN_CAPS = Object.freeze({
  lead: ['lead', 'merge', 'write', 'move', 'ask'], architect: ['design', 'steer', 'write', 'move', 'ask'], owner: ['design', 'write', 'move', 'ask'], builder: ['build', 'write', 'move', 'ask'],
  reviewer: ['review', 'move', 'ask'], qa: ['qa', 'move', 'ask'], investigator: ['research', 'move', 'ask'],
});
// a library role's name, as the board takes it (cb.roles): anchored and bounded
const ROLE_NAME = /^[a-z][a-z0-9-]{0,23}$/;
/** CB_CAPS read: undefined when not set, [] for none, the words when each is a capability, null when unreadable. */
export function parseCaps(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const text = String(raw).trim();
  if (text.length > 200) return null;
  if (text === 'none') return [];
  const words = text.split(',').map((w) => w.trim());
  return words.every((w) => CAPS.includes(w)) ? words : null;
}
// the capabilities of the seat being judged, for one evaluate (reset in its finally, as fedWhole is); checkRole called on
// its own reads the built-in table
let seatCaps = null;
const capsOf = (role) => seatCaps ?? BUILTIN_CAPS[role] ?? [];
const can = (role, cap) => capsOf(role).includes(cap);
// a seat that may not write: a role and no write capability (no role is no seat)
const readOnlySeat = (role) => !!role && !can(role, 'write');

const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'[^']*'`;
// #4742: text.replace(<a global QUOTED pattern>, fn) in linear time. A global replace tries a " with no close again from
// every later one: 100,000 \" took 6 to 43 s, past a hook's timeout, and a hook that times out allows. Those later ones
// need no try: each is the second half of a \ pair the failed read walked over, so a read from it stops at the same
// place and closes nowhere either. `at` is the pattern, sticky; `body` reads what its double quotes may hold.
const QUOTED_AT = new RegExp(QUOTED, 'y');
const DQ_BODY = /(?:\\.|[^"\\])*/y;
// withIndex: fn also gets where the quoted text starts and the whole text (fn(hit, index, text))
function replaceQuoted(text, fn, at = QUOTED_AT, body = DQ_BODY, withIndex = false) {
  const starts = /["'{]/g;
  let out = '', done = 0, dead = 0;
  for (let m; (m = starts.exec(text));) {
    const i = m.index;
    if (text[i] === '"' && i < dead) continue;
    at.lastIndex = i;
    const hit = at.exec(text);
    if (hit) {
      out += text.slice(done, i) + (withIndex ? fn(hit[0], i, text) : fn(...hit));
      starts.lastIndex = done = i + hit[0].length;
    } else if (text[i] === '"') {
      body.lastIndex = i + 1;
      body.exec(text);
      dead = body.lastIndex;
    }
  }
  return out + text.slice(done);
}
const blankQuoted = (text) => replaceQuoted(text, () => '""');
const PS_STRING_AT = /"(?:\\.|[^"\\$`])*"/y;
const PS_STRING_BODY = /(?:\\.|[^"\\$`])*/y;
// A message command plus its same-line args: quoted runs, escaped pairs or bare words (stops at ; & | newline).
// #4932: cb by path (node cli/cb.ts), --as before the command, the other commands that carry a note (block, reply,
// broadcast, huddle open/say/close, mem add), and git -C <dir> commit
const MESSAGE_HEAD = String.raw`\bcb(?:\.ts)?[ \t]+(?:--as[ \t]+\S+[ \t]+)?(?:(?:tell|ask|log|add|bug|done|move|fail|pass|edit|block|reply|broadcast)|(?:huddle[ \t]+(?:open|say|close)|mem[ \t]+add))\b|\bgit(?:[ \t]+-C[ \t]+(?:\x22[^\x22\n]*\x22|\x27[^\x27\n]*\x27|[^\s"']+))?[ \t]+commit\b|\bgh[ \t]+pr[ \t]+(?:create|comment|review)\b|\bherdr(?:[ \t]+--machine[ \t]+\S+)?[ \t]+agent[ \t]+prompt\b`;
const MESSAGE_AT = new RegExp(MESSAGE_HEAD, 'g');
// A standalone Bash bug report with two literal arguments, including apostrophes quoted by the caller.
const BUG_LITERAL = String.raw`'(?!-)[^']*'(?:\\''[^']*')*`;
const LITERAL_BUG = new RegExp(String.raw`^cb[ \t]+bug[ \t]+[\w.-]+[ \t]+${BUG_LITERAL}[ \t]+${BUG_LITERAL}[ \t]*$`);
const ARG_BLANKS = /[ \t]+/y;
const ARG_BLANKS_JOINED = /(?:[ \t]|\\\n)+/y; // under bash a backslash and LF between arguments join them (#6859); backslash CR LF does not: GNU bash escapes the CR
const ARG_PIECE = new RegExp(String.raw`(${QUOTED})|\\.|[^\s;&|"'\\]+`, 'y'); // a quoted run, an escaped pair or bare text
// Only a quoted-delimiter heredoc is literal; an unquoted <<EOF body is expanded by the shell. A header line holds <<'ID'
// or <<"ID" (<<- too); its body runs to the first later line holding only ID (blanks around it allowed), which may be the
// line right after the header (#4768: an empty body). A body is dropped only where bash reads a heredoc (bashReader).
// One pass (#4002): the regex form, /^([^\n]*<<-?[ \t]*(['"])(\w+)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3
// [ \t]*(?=\n|$)/gm, searched to the end of the text again for every header without its end line ((headers x length):
// 4 s on 156 KB through a role seat's six scans). Same matches: end lines are indexed once per word, a line's << are
// tried last to first (the regex's greedy [^\n]*), and ^ and $ keep the m flag's line ends (\n, \r, U+2028, U+2029).

// #4768, #4770: a body is dropped only where the shell reads a heredoc. Seats run bash and PowerShell and the guard is
// told neither, so the reader holds a list of what may stand before a marker, all of which both shells read alike: words,
// ; & | > ( ), plain '...' and "..." strings, $( ), $name, and simple ${name} forms. PowerShell has no heredoc (a << in
// its code runs nothing), so what has to be ruled out is text that moves a quote in one of them only. Anything else (a
// backtick, a backslash, <, a smart quote, $'..', $[ ], @'..', another heredoc, case, whose ) closes nothing) makes the
// reader unsure for good: from there nothing is dropped, so the text is judged as commands.
// Comments are never skipped: whether a # starts one differs between the shells and between places in one shell (1# in
// PowerShell, $(( )), [[ =~ ]], a[ ] in bash). A # may stand only when the rest of its line holds nothing that changes
// what is read, so that both readings come to the same thing (PLAIN_TAIL).
// PowerShell also skips the syntax check inside a $( ) that is part of a command's name (x=$( ... ), ./"$( ... )"), so
// there a << stops nothing. No body is dropped while inside a $( or a " that is glued to the word before it.
// read(to) leaves at() === to when `to` is not inside a '...' word; open holds the " and ( not yet closed, as g and x
// where they are glued to the word before them, and unchecked counts those two.
const PLAIN_CODE = /[A-Za-z0-9_ \t\n./:=@%+,~;&|>*?!^[\]{}#-]/;
const WORD_START = /[ \t\n;&|(]/;
const PS_QUOTE = /[\u2018-\u201f]/; // PowerShell reads these as ' and "
const PS_DQUOTE = /[\u201c-\u201f]/; // and these as "
const PLAIN_SQ = /\x27[^\x27\u2018-\u201f]*\x27/y;
// ${name}, ${#name}, ${name:0:7}, ${name:-plain words}: nothing inside that could open a quote, a substitution or a
// second line
const PLAIN_PARAM = /\$\{[#!]?\w+(?::?[-=?+][\w ./:-]*|(?::\d+){1,2})?\}/y;
const PLAIN_TAIL = /[^\x22\x27\x60\\$()<\u2018-\u201f\r\n]*(?=\r?\n|$)/y; // the rest of a line after a #
// after a \ inside "...": printable ASCII that bash leaves as it is (not " $ \ `, and no line end to join)
const PLAIN_ESCAPED = /(?![\x22\x24\x5c\x60])[\x20-\x7e]/y;
const inQuotes = (top) => top === '"' || top === 'g';
const CASE_AT = /case[ \t\r\n]/y;
// #4774: outside quotes, a \ before one of these is a Windows path (cd C:\w\x): both shells read the quoting alike
const BARE_ESCAPE = /\\[A-Za-z0-9_.-]/y;
const DELIMITER_END = /(?=[ \t\n;&|<>()]|\r\n)/y;
function bashReader(text) {
  let i = 0;
  let plainTo = 0; // the line already checked for a #, so many of them on one line are checked once
  const r = {
    open: [],
    openAt: [], // #6276: where each open one starts, as open: the text before it says what reads its output
    low: 0, // the fewest open since the caller last set it
    unchecked: 0,
    unsure: false,
    // #4834: 1 where a command may start, as read: after a ; & | ( or line break that no quote holds. One byte a
    // character: a Set grew faster than the text on a long run of ;
    starts: new Uint8Array(text.length + 1).fill(1, 0, 1),
    at: () => i,
    skip(to) { i = to; },
    read(to) {
      const { open } = r;
      const push = (e) => { open.push(e); r.openAt.push(i); if (e === 'g' || e === 'x') r.unchecked++; };
      const close = () => { const e = open.pop(); r.openAt.pop(); if (e === 'g' || e === 'x') r.unchecked--; r.low = Math.min(r.low, open.length); };
      const lost = () => { r.unsure = true; };
      const startsWord = () => i === 0 || WORD_START.test(text[i - 1]);
      while (i < to && !r.unsure) {
        const c = text[i], quoted = inQuotes(open.at(-1));
        if (c === '$') {
          const d = text[i + 1];
          if (d === '(') {
            push((quoted ? open.at(-1) === 'g' : !startsWord()) ? 'x' : '('); i += 2; r.starts[i] = 1; continue;
          }
          if (d === '{') {
            PLAIN_PARAM.lastIndex = i;
            if (PLAIN_PARAM.test(text)) i = PLAIN_PARAM.lastIndex; else lost();
            continue;
          }
          if (d === '[' || (d === "'" && !quoted)) lost();
          i += d === '$' ? 2 : 1;
          continue;
        }
        // Git Bash drops every carriage return (so one can join $ to (), PowerShell ends a line at it
        if (c === '\r' && text[i + 1] !== '\n') lost();
        if (quoted) {
          if (c === '"') close();
          // #6930: only a curly double quote ends PowerShell's "...": a curly single one is a letter there, as in bash
          else if (c === '`' || PS_DQUOTE.test(c)) lost();
          else if (c === '\\') { // PowerShell does not escape with \: the next character is read again on its own
            PLAIN_ESCAPED.lastIndex = i + 1;
            if (!PLAIN_ESCAPED.test(text)) lost();
          }
          i++;
          continue;
        }
        if (c === '"' || c === "'") {
          if (text[i - 1] === '@') { lost(); continue; } // a PowerShell here-string
          if (c === '"') { push(startsWord() ? c : 'g'); i++; continue; }
          PLAIN_SQ.lastIndex = i;
          if (PLAIN_SQ.test(text)) i = PLAIN_SQ.lastIndex;
          else if (text.indexOf("'", i + 1) < 0) i = text.length + 1;
          else lost();
          continue;
        }
        if (c === '#' && i >= plainTo) {
          PLAIN_TAIL.lastIndex = i;
          if (PLAIN_TAIL.test(text)) plainTo = PLAIN_TAIL.lastIndex; else lost();
        }
        if (c === '\\') { BARE_ESCAPE.lastIndex = i; if (BARE_ESCAPE.test(text)) { i += 2; continue; } const j = joinLen(text, i); if (j) { i += j; continue; } }
        if (c === '(') push(c);
        else if (c === ')') { if (open.length) close(); else lost(); }
        // #7008: an input redirect (cat < f, done <f) hides nothing; a heredoc, here-string, <( ) or PowerShell's <# comment the
        // reader cannot follow
        else if (c === '<') { if (text[i + 1] === '<' || text[i + 1] === '(' || text[i + 1] === '#' || text[i - 1] === '<') lost(); }
        else if (c !== '\r' && !PLAIN_CODE.test(c)) lost();
        else if (c === '-' && ((STOP_AT.lastIndex = i), STOP_AT.test(text))) lost(); // PowerShell stops reading quotes after it (#6924: spelled any way)
        else if (c === 'c' && startsWord()) { CASE_AT.lastIndex = i; if (CASE_AT.test(text)) lost(); }
        i++;
        if (c === ';' || c === '&' || c === '|' || c === '(' || c === '\n') r.starts[i] = 1;
      }
    },
  };
  return r;
}
const END_LINE = /\n[ \t]*(\w+)[ \t]*(?=\n|$)/gm; // a line holding only a word, from the \n before it
// a line bash takes as the end inside $( ) or backticks, though more follows the word: EOF) or EOF`
const CLOSING_LINE = /\n[ \t]*(\w+)(?=[ \t]*[)\x60])/g;
const LONE_CR = /\r(?!\n)/;
const HEADER_AT = /<<-?[ \t]*(['"])(\w+)\1/y;
// Bash removes quotes from a delimiter assembled from literal pieces. Recognize these extra spellings
// only for a standalone cat writing a file; keep every other consumer on its existing reading.
const NOTE_HEADER = /^([ \t]*cat[ \t]*>>?[ \t]*[\w./-]+[ \t]*)(<<-?[ \t]*((?:\w|\\\w|"\w+"|'\w+')+))[ \t]*\r?$/;
const LINE_START = /^/gm;
// word -> its lines as re matches them: (word, from) gives [the \n before the line, the end of the line's word and blanks]
// for the first one whose \n is at or after `from`; callers ask with a growing `from`, so all asks together are one pass
function lineIndex(text, re) {
  const map = new Map();
  for (const m of text.matchAll(re)) {
    const e = map.get(m[1]) ?? { at: [], k: 0 };
    e.at.push([m.index, m.index + m[0].length]);
    map.set(m[1], e);
  }
  return (word, from) => {
    const e = map.get(word);
    while (e && e.k < e.at.length && e.at[e.k][0] < from) e.k++;
    return e?.at[e.k];
  };
}
function replaceHeredocs(text, fn, docs = []) { // docs: filled with the heredocs bash reads, as offsets in the answer
  if (!text.includes('<<')) return text;
  const ends = lineIndex(text, END_LINE), closings = lineIndex(text, CLOSING_LINE);
  const bash = bashReader(text);
  // whether bash reads the heredoc found at `at` on the line ending at nl, with its body ending where the guard's does
  const isHeredoc = (at, nl, f) => {
    bash.read(at);
    if (bash.unsure || bash.at() !== at || bash.unchecked || inQuotes(bash.open.at(-1))) return false;
    // PowerShell refuses a << only where it starts a token: in cb log 1 -<<'EOF' it is part of the word, and line 2 runs
    if (at && !WORD_START.test(text[at - 1])) { bash.unsure = true; return false; }
    // <<'EOF'x: bash's delimiter is EOFx, so its body ends somewhere else
    DELIMITER_END.lastIndex = at + f.header;
    if (!DELIMITER_END.test(text)) { bash.unsure = true; return false; }
    // the rest of the header line must end as it began: a quote left open or a trailing \ puts commands where the body seemed to be
    const depth = bash.open.length;
    bash.low = depth;
    bash.skip(at + f.header);
    bash.read(nl);
    if (bash.unsure || bash.at() !== nl || bash.open.length !== depth || bash.low < depth) return false;
    const closing = closings(f.id, nl);
    if (closing && closing[0] < f.before) { bash.unsure = true; return false; }
    // Git Bash drops every carriage return, so a lone one in the body may spell an earlier end line (\rEOF, E\rOF)
    if (LONE_CR.test(text.slice(nl, f.before + 1))) { bash.unsure = true; return false; }
    bash.skip(f.end);
    // an end line bash does not take (blanks around it): bash's body goes on, so what follows cannot be read
    const last = text.slice(f.before + 1, f.end);
    if ((f.dash ? last.replace(/^\t+/, '') : last) !== f.id || (text[f.end] === '\r') !== (text[nl - 1] === '\r')) bash.unsure = true;
    return true;
  };
  let out = '';
  let pos = 0;
  for (let s = 0; ;) {
    const nl = text.indexOf('\n', s);
    if (nl < 0) break;
    const line = text.slice(s, nl);
    let found = null;
    const note = bashOnly && s === 0 && NOTE_HEADER.exec(line);
    if (note && /['"\\]/.test(note[3])) {
      const id = note[3].replace(/['"\\]/g, '');
      const end = ends(id, nl);
      if (end && /^[\r\n]*$/.test(text.slice(end[1]))) {
        found = { id, before: end[0], end: end[1], at: note[1].length, header: note[2].length, dash: note[2][2] === '-' };
      }
    }
    for (let at = line.lastIndexOf('<<'); at >= 0 && !found; at = at > 0 ? line.lastIndexOf('<<', at - 1) : -1) {
      HEADER_AT.lastIndex = at;
      const h = HEADER_AT.exec(line);
      const end = h && ends(h[2], nl); // from the header line's own \n: the very next line may end it
      if (end) found = { id: h[2], before: end[0], end: end[1], at: s + at, header: h[0].length, dash: h[0][2] === '-' };
    }
    if (found && !isHeredoc(found.at, nl, found)) found = null;
    // no match from here: a later ^ on this line (after \r) only reaches some of the same <<, so none matches either
    if (!found) { s = nl + 1; continue; }
    out += text.slice(pos, s);
    const kept = fn(text.slice(s, found.end), line, found.id, (o) => bash.starts[s + o] === 1, s);
    const base = out.length - s;
    docs.push({ at: base + found.at, header: found.header, nl: base + nl, end: out.length + kept.length, lost: bash.unsure });
    out += kept;
    pos = found.end;
    LINE_START.lastIndex = pos;
    const next = LINE_START.exec(text);
    if (!next) break;
    s = next.index;
  }
  return out + text.slice(pos);
}
// #4777: the command with every comment that holds a quote blanked, positions kept. A shell pairs no quote with one in a
// comment; the rules that pair quotes would, and lose the lines between. It is judged beside the command as written, never
// instead of it, so a wrong guess here can only add a block. Read as bash reads it ('..', $'..', "..", $( ), heredoc
// bodies), plus PowerShell's <# #>. One pass: a search that failed is not run again.
const COMMENT_QUOTE = /["'`\u2018-\u201f]/;
const ANSI_QUOTED = /\$'(?:\\[\s\S]|[^'\\])*'/y;
const ANY_HEADER = /<<-?[ \t]*(["']?)\\?([A-Za-z_]\w*)\1/y;
// #7357: every: a whole-line comment blanked too, quote or not (the script reading of the lead-only rules: a comment line that says source
// turned off the reading of an echo argument as its substitutions, REDEFINES_PRINT). Whole line: its first non-blank character is the #,
// and no quote, $( ), ( ) or ${ } is open there (R1 on 792: ${x/ #/y} holds no comment); ${ } is tracked in this mode only
export function uncommented(text, every = false) {
  if (!text.includes('#')) return text;
  let ends;
  const open = [], pending = [];
  let out = '', done = 0, i = 0, ansi = true, block = true;
  const comment = (to, whole = false) => {
    const said = text.slice(i, to);
    if (whole || COMMENT_QUOTE.test(said)) { out += text.slice(done, i) + said.replace(/[^\r\n]/g, ' '); done = to; }
    i = to;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '\n' && pending.length) { // the heredoc bodies start here: their quotes are not the command's
      let at = i;
      ends ??= lineIndex(text, END_LINE);
      for (const id of pending) at = ends(id, at)?.[1] ?? at;
      pending.length = 0;
      i = at > i ? at : i + 1;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === '$' && text[i + 1] === '(') { open.push('('); i += 2; continue; }
    if (every && c === '$' && text[i + 1] === '{') { open.push('{'); i += 2; continue; }
    if (open.at(-1) === '{') { // inside ${ }: no comment; a quoted } does not close it
      if (c === '}') open.pop();
      else if (c === '"') open.push('"');
      else if (c === "'") { const end = text.indexOf("'", i + 1); i = end < 0 ? text.length : end; }
      i++;
      continue;
    }
    if (open.at(-1) === '"') { if (c === '"') open.pop(); i++; continue; }
    if (c === '$' && text[i + 1] === "'" && ansi) {
      ANSI_QUOTED.lastIndex = i;
      ansi = ANSI_QUOTED.test(text);
      if (ansi) { i = ANSI_QUOTED.lastIndex; continue; }
    }
    if (c === "'") { const end = text.indexOf("'", i + 1); i = end < 0 ? i + 1 : end + 1; continue; }
    if (c === '<') {
      if (text[i + 1] === '#' && block) {
        const end = text.indexOf('#>', i + 2);
        block = end >= 0;
        if (block) { comment(end + 2); continue; }
      }
      if (text.startsWith('<<<', i)) { i += 3; continue; }
      ANY_HEADER.lastIndex = i;
      const h = ANY_HEADER.exec(text);
      if (h) { pending.push(h[2]); i = ANY_HEADER.lastIndex; continue; }
    }
    if (c === '#' && (i === 0 || WORD_START.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i);
      comment(nl < 0 ? text.length : nl, every && open.length === 0 && /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i)));
      continue;
    }
    if (c === '"' || c === '(') open.push(c);
    else if (c === ')' && open.at(-1) === '(') open.pop();
    i++;
  }
  return done ? out + text.slice(done) : text;
}
// the command, and where it differs the reading without its comment quotes
const withUncommented = (text) => { const bare = uncommented(text); return bare === text ? [text] : [text, bare]; };

const TEXT_WRITER = /^[ \t]*(?:cb[ \t]|cat[ \t]*>>?[ \t]*\S|git[ \t]+commit\b.*-F[ \t]+-)/;
const SUBST_CAT = /\$\([ \t]*cat[ \t]*$/;
const QUOTED_HEADER_END = /^<<-?[ \t]*(?:\x27[\w.-]{1,64}\x27|\x22[\w.-]{1,64}\x22)[ \t]*\r?$/;
const MESSAGE_ARG = new RegExp(String.raw`(?:^|[;&|(][ \t]*)(?:${MESSAGE_HEAD})[^;&|\n]*"$`);

// #4824: the & of an fd duplication (2>&1, >&2, >&-) ends no command, in any shell. Only cb and git commit get this
// reading: their stdin is text wherever their output goes. A cat's body is its output, which such a redirect can send on
// (cat >&1 | bash, cat > f >&2 |& bash). &> stays a split: sh reads it as & and then >
const FD_DUP = /(?<=>)&(?=(?:\d+|-)(?:[ \t<>]|$))/g;
// #6924: the stop-parsing word of PowerShell, whose parser takes the word spelled with quotes, curly quotes or a backtick between its parts too
// (--'%', -"-%", --`%): after it the rest of the line is one verbatim argument, so a quote or heredoc mark on it opens nothing. A match is
// text this guard cannot read as either shell: a wholly quoted '--%' (no stop word to PowerShell) is refused with it. Each - scans only the
// quote run after it, so the pass is linear. STOP_AT is the same word at one index
const STOP_WORD = /-[\x22\x27\x60\u2018-\u201f]*-[\x22\x27\x60\u2018-\u201f]*%/;
const STOP_AT = /-[\x22\x27\x60\u2018-\u201f]*-[\x22\x27\x60\u2018-\u201f]*%/y;
// #6877: gh pr create, comment and review read their text from stdin with --body-file - (or -F -), as git commit does (a line with the PowerShell
// stop-parsing word --% is never text: writesText; gh pr edit has its own rule)
const MESSAGE_READER = /^[ \t]*(?:cb[ \t]|git[ \t]+commit\b.*-F[ \t]+-|gh[ \t]+pr[ \t]+(?:create|comment|review)\b.*(?:-F|--body-file)(?:[ \t]+|=)-(?=[ \t]|$))/;
// #6657: gh pr edit and gh issue create, comment and edit read their body from stdin the same way. They are no message heads (their quoted
// arguments stay code, and no fed-pipe check follows them), so their body is text only by the seat rule's allow list (#4758: GH_BODY_LINE,
// isTextDoc): the command's first line, after at most a cd to a plain path, is the whole gh call, plain words, ending at the quoted delimiter
const GH_BODY_HEAD = /^[ \t]*(?:cd[ \t]+[\w./:~-]+[ \t]*&&[ \t]*)?gh[ \t]+(?:pr[ \t]+edit|issue[ \t]+(?:create|comment|edit))[ \t]/;
const ghBodyDoc = (line) => GH_BODY_HEAD.test(line) && !STOP_WORD.test(line) && BODY_FROM_STDIN.test(GH_BODY_LINE.exec(line)?.[1] ?? '');

// #4834: a cat's body is its output: text only when that goes to a file. A device may be the pipe itself (/dev/stdout,
// /proc/self/fd/1), and a command piped on may hand the body to a shell, whatever the target is called ($OUT)
const CAT = /^[ \t]*cat(?![\w-])/;
const DEVICE_TARGET = />>?[ \t]*\/+(?:\.\/+)*(?:dev|proc)\/+(?!null(?![\w./-]))/;
const PIPED_ON = /^[^;&|]*\|(?!\|)/;

// #6877: a ( ; & or | inside a quoted word starts no command (--title "feat(board): x (#6857)"): the start is the last one outside quotes
function segmentStart(before) {
  let from = 0, quote = '';
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '\\') i++;
    else if (c === ';' || c === '&' || c === '|' || c === '(') from = i + 1;
  }
  return quote ? Math.max(...[';', '&', '|', '('].map((c) => before.lastIndexOf(c))) + 1 : from;
}
// the command segment holding the << at `at`, and where in the line it starts
function heredocSegment(line, at) {
  const before = line.slice(0, at);
  const from = segmentStart(before);
  const after = line.slice(at).search(/[;&|]/);
  return { from, text: before.slice(from) + (after < 0 ? line.slice(at) : line.slice(at, at + after)) };
}

// Does the heredoc header line belong to a text writer? Judged from the command segment holding the <<, which must start
// where the shell starts a command (startsAt, #4834): the words after a quoted ; are part of some other command
function writesText(line, startsAt) {
  if (line.split('<<').length !== 2) return false; // two heredocs on one line: strip neither
  // PowerShell stops reading at --% in any command of the line, spelled any way (STOP_WORD): the heredoc mark opens nothing
  if (STOP_WORD.test(line)) return false;
  const at = line.indexOf('<<');
  const before = line.slice(0, at);
  if (SUBST_CAT.test(before)) { // "$(cat <<'EOF' in a message arg
    // #5941: the header ends at the quoted delimiter: a pipe, redirect or another word after it (| bash) hands the body to
    // something that may run it
    if (!QUOTED_HEADER_END.test(line.slice(at))) return false;
    const m = MESSAGE_ARG.exec(before.replace(SUBST_CAT, ''));
    return m !== null && startsAt(m.index + (/^[;&|(]/.test(m[0]) ? 1 : 0));
  }
  const plain = line.replace(FD_DUP, '_');
  const writes = (re, { from, text }) => re.test(text) && startsAt(from);
  if (writes(MESSAGE_READER, heredocSegment(plain, at))) return true;
  const seg = heredocSegment(line, at);
  if (!writes(TEXT_WRITER, seg)) return false;
  return !CAT.test(seg.text) || !(DEVICE_TARGET.test(seg.text.replace(/["'\\]/g, '')) || PIPED_ON.test(plain.slice(at)));
}

// #4669: several rules strip the same command in one evaluate; the last answer is kept (a pure string function)
// #4774: inner = cmd is the inside of a quoted word, which a rule reads as a command of its own. The word may have been
// in double quotes, where a $( ) or backtick runs whatever quotes this reading sees around it, so text holding one stays
let stripLast = null;
// #6657: checkRole is reading a script file's text, which what ran before it reaches (a redefined gh): no first line there is a gh call as typed
let scriptText = false;
const SUBSTITUTES = /\$\(|\x60/;
// in a word read again, a backtick may already stand as $ (the push and kill rules read it so), so there any $ counts
const SUBSTITUTES_INNER = /[$\x60]/;
const substitutes = (text, inner) => (inner ? SUBSTITUTES_INNER : SUBSTITUTES).test(text);
// #7267: long texts (a script the guard reads) are judged by many rules, each asking for the same stripped text, and the readings of one script
// alternate: the last few long results are kept for this evaluate, by everything the result depends on (the module state stripMessagesOnce reads)
let stripLong = null;
const STRIP_LONG_MIN = 2048, STRIP_LONG_MAX = 12;
export function stripMessages(cmd, inner = false) {
  if (stripLast && stripLast.in === cmd && stripLast.inner === inner && stripLast.shell === stripShell && stripLast.script === scriptText) return stripLast.out;
  const long = stripLong !== null && cmd.length >= STRIP_LONG_MIN;
  const key = long ? `${inner ? 1 : 0}${scriptText ? 1 : 0}${fedWhole === true ? 1 : fedWhole ? 2 : 0}${bashOnly ? 1 : 0}${stripShell}` : '';
  const entry = long && stripLong.get(cmd);
  const out = entry && entry.key === key ? entry.out : stripMessagesOnce(cmd, inner);
  if (long && (!entry || entry.key !== key)) {
    if (!entry && stripLong.size >= STRIP_LONG_MAX) stripLong.delete(stripLong.keys().next().value);
    stripLong.set(cmd, { key, out });
  }
  stripLast = { in: cmd, inner, shell: stripShell, script: scriptText, out };
  return out;
}
let fedWhole = false; // F5
// #6859: the hook says the shell is bash: a backslash before a line end is then a line continuation, in the arguments of a message command too.
// PowerShell (or no shell named) has no such thing: there the next line is a command of its own, so there it stays read as fed. Set by evaluate
let bashOnly = false;
// how many characters a backslash at k and the LF after it take, when it is a continuation here: 0 when it is not (a CR before the LF is an
// escaped CR to GNU bash on Linux, and the next line runs: PR 503 review)
const joinLen = (text, k) => (!bashOnly || text[k] !== '\\' ? 0 : text[k + 1] === '\n' ? 2 : 0);
function fedOf(cmd) { // F5: the whole command's verdict
  const docs = [];
  const text = replaceHeredocs(cmd, (all, line, id, startsAt) => (writesText(line, startsAt) ? `${line}\n${id}` : all), docs);
  const shifts = [], literalMessages = new Set();
  return messageFed(stripMessageArgs(text, docs, false, shifts, literalMessages), strippedDocs(docs, shifts), literalMessages);
}
// the command with each heredoc body that is message text left out, as stripMessages reads it first (docs: filled as replaceHeredocs fills it)
function withoutTextDocs(cmd, inner, docs) {
  // #6657: the command's own first heredoc, when its first line is a whole gh body line (ghBodyDoc)
  let first = !inner && !scriptText && ghBodyDoc(/^\s*([^\n]*)/.exec(cmd)[1]);
  const drops = (all, line, startsAt) => writesText(line, startsAt) && !(inner && substitutes(all, true));
  return replaceHeredocs(cmd, (all, line, id, startsAt) => {
    const own = first;
    first = false;
    return own || drops(all, line, startsAt) ? `${line}\n${id}` : all;
  }, docs);
}
function stripMessagesOnce(cmd, inner) {
  if (fedWhole) return cmd; // F5
  // #6937: after PowerShell's --% the rest of its line is one argument and a quote on it opens nothing: the lines after it run. What the quotes
  // seem to hold is then code, so none of it is dropped (a --% that only stands in a message costs the same, read as written)
  if (STOP_WORD.test(cmd)) return cmd;
  const docs = [];
  const text = withoutTextDocs(cmd, inner, docs);
  const shifts = [], literalMessages = new Set();
  const out = stripMessageArgs(text, docs, inner, shifts, literalMessages);
  if (out === cmd) return cmd;
  // #6276: a message command's output is not always text: git commit prints its subject line, which a shell it is piped to
  // (or eval, sh -c, source, xargs) runs. Then none of the text is dropped: it is read as the code it may be.
  return messageFed(out, strippedDocs(docs, shifts), literalMessages) ? cmd : out;
}

// #6276: where the output of a message command goes. The text of a message command is dropped only when its output goes
// nowhere a shell reads: the command ends a plain chain. Anything else counts as fed and keeps the text read as code. Plain is
// an allowlist: the command starts its statement, it is in no group or compound command, its words redirect nowhere but
// 2>&1 >&2 and /dev/null, it is followed by nothing but ; && || & or a pipe into tail head wc cat grep cut with plain words
// only. A $( ) it ends is plain only as an assignment, an echo or printf (whose own chain is then read on) or an argument of
// another message command. What cannot be told is fed. Quoted words are stepped over whole.
const DQ = /"(?:[^"\\]|\\[\s\S])*"/y;
const SQ = /'[^']*'/y;
const ARG_STOP = /\$\(|\$'|[<>]\(|["'\x60;&|>\n)\\]/g;
const GROUP_STOP = /["'\x60()\\]/g;
// a \ before one of these means one thing to bash (the character is a word) and another to PowerShell (a literal \ and then the
// character as itself: a | pipes): it cannot be told which shell reads it, so what follows is read as fed. Before any other
// character it is a path separator or an escaped letter in both, and both are stepped over.
const BACKSLASH_AMBIGUOUS = /[;&|<>()\r\n"'\x60$# ]/;
// the one ambiguous escape stepped over: 'it'\''s', an apostrophe between two single-quoted pieces (the usual way to put one in a
// single-quoted message). Read on what stripMessageArgs leaves, where the first piece is already blank ("" then \'' ...)
const SQ_IDIOM = (text, k) => (text[k - 1] === "'" || text[k - 1] === '"') && text[k + 1] === "'" && text[k + 2] === "'";
// where the group opened just before `from` ends (after its ")"), stepping over quoted words, backtick pairs and inner
// groups; -1 when it is not closed. One pass.
function groupEnd(text, from) {
  let depth = 1;
  for (let i = from; ;) {
    GROUP_STOP.lastIndex = i;
    const m = GROUP_STOP.exec(text);
    if (!m) return -1;
    const k = m.index, c = m[0];
    if (c === '\\') {
      const j = joinLen(text, k);
      if (!j && BACKSLASH_AMBIGUOUS.test(text[k + 1] ?? '\n') && !SQ_IDIOM(text, k)) return -1;
      i = k + (j || 2);
    } else if (c === '"' || c === "'") {
      const re = c === '"' ? DQ : SQ;
      re.lastIndex = k;
      if (!re.test(text)) return -1;
      i = re.lastIndex;
    } else if (c === '`') {
      const end = text.indexOf('`', k + 1);
      if (end < 0) return -1;
      i = end + 1;
    } else {
      depth += c === '(' ? 1 : -1;
      i = k + 1;
      if (!depth) return i;
    }
  }
}
// the redirections a message command may carry: onto the other standard stream, or away
// (or into a file named by one plain word, or a closed stream: the text is then a file's content, and a shell reading that file
// in a LATER command is the #6289 gap; a process substitution >( ) and a word the shell fills in are not plain). Not plain either:
// a target under /dev or /proc other than /dev/null (/dev/fd/3 may be a process substitution running sh, /dev/stdout the pipe,
// /dev/tcp a socket) and one with a .. segment; fileNamedAgain below judges a plain file's other uses in the same command
const REDIR_OK = /(?:\d?>&[12-]|\d?>>?[ \t]*\/dev\/null|&>>?[ \t]*\/dev\/null|\d?>>?[ \t]*(?!\/+(?:\.\/+)*(?:dev|proc)(?![\w.-])|[^\s;&|()]*\.\.)[\w.\/~:@+,%-]+)(?![\w./$-])/y;
const FILE_TARGET = /^(?:\d?>>?|&>>?)[ \t]*([\w.\/~:@+,%-]+)$/;
// a relative target is under whatever folder the command is in: after a cd it may be /dev
const CWD_MOVES = /(?:^|[\s;&|(])(?:cd|pushd|popd|chdir|sl|Set-Location)(?![\w.\/-])/;
// the redirection at `start` (its end, or -1 when it is not one a message command may carry); a plain file target is recorded in
// sink.list (the file names are judged once the whole command is scanned), and is not taken where files is false
function redirectAt(text, start, files, sink) {
  REDIR_OK.lastIndex = start;
  if (!REDIR_OK.test(text)) return -1;
  const end = REDIR_OK.lastIndex;
  const t = FILE_TARGET.exec(text.slice(start, end));
  if (t && t[1] !== '/dev/null') {
    if (!files || (!/^[\/~]/.test(t[1]) && sink?.cwdMoves)) return -1;
    sink?.list.push({ at: end - t[1].length, name: t[1] });
  }
  return end;
}
// strict: a later stage of a pipe, where nothing may run (no substitution, process substitution or backtick, unquoted or in
// double quotes); false: the command's own words, among which a substitution is an argument, not its output
function afterArgs(text, from, strict, sink, files = true) {
  for (let i = from; ;) {
    ARG_STOP.lastIndex = i;
    const m = ARG_STOP.exec(text);
    if (!m) return { sep: 'end', at: text.length };
    const k = m.index, c = m[0];
    if (c === '\\') {
      const j = joinLen(text, k);
      if (!j && BACKSLASH_AMBIGUOUS.test(text[k + 1] ?? '\n') && !SQ_IDIOM(text, k)) return { sep: 'open' };
      i = k + (j || 2);
    } else if (c === "$'") return { sep: 'open' }; // $'...' may hold an escaped quote: not followed
    else if (c === '"' || c === "'") {
      const re = c === '"' ? DQ : SQ;
      re.lastIndex = k;
      if (!re.test(text)) return { sep: 'open' };
      if (strict && c === '"' && /\$\(|\x60/.test(text.slice(k, re.lastIndex))) return { sep: 'open' };
      i = re.lastIndex;
    } else if (c === '`') { // a substitution among the unquoted words is one of the command's arguments, not its output
      if (strict) return { sep: 'open' };
      const end = text.indexOf('`', k + 1);
      if (end < 0) return { sep: 'open' };
      i = end + 1;
    } else if (c === '$(' || c === '<(' || c === '>(') { // stepped over to its matching )
      if (strict || c === '>(') return { sep: 'open' };
      const end = groupEnd(text, k + 2);
      if (end < 0) return { sep: 'open' };
      i = end;
    } else if (c === '>') { // a redirection: only the ones above
      const end = redirectAt(text, /\d/.test(text[k - 1] ?? '') && (k - 1 === from || /\s/.test(text[k - 2])) ? k - 1 : k, files, sink);
      if (end < 0) return { sep: 'open' };
      i = end;
    } else if (c === ';' || c === '\n') return { sep: 'end', at: k };
    else if (c === '&') {
      if (text[k + 1] === '>') { // &> : only away
        const end = redirectAt(text, k, files, sink);
        if (end < 0) return { sep: 'open' };
        i = end;
        continue;
      }
      return { sep: 'end', at: k }; // && and a lone & start another command
    } else if (c === '|') {
      if (text[k + 1] === '|') return { sep: 'end', at: k };
      return { sep: 'pipe', at: k, after: text[k + 1] === '&' ? k + 2 : k + 1 };
    } else return { sep: 'close', at: k }; // )
  }
}
// what a message command's output may be piped to: commands that only show it. Anything else (a shell, xargs, tee into a
// script, awk or sed that can run it, sort and uniq with their output and program options) is read as feeding a shell. An
// allowlist: a new name is a decision, not a gap.
const SHOWS_ONLY = /^(?:tail|head|wc|cat|grep|cut)$/;
const PIPE_WORD = /[ \t]*([^\s;&|()<>"'\x60]*)/y;
// what may read a $( ) that ends with a message command, by the text before the $(: an assignment, echo or printf, or the
// text of another message command (cb add p "$(cb add ...)")
const OUTPUT_KEPT = [/(?:^|[\s;&|(])[A-Za-z_]\w*=["']?$/, /(?:^|[\s;&|(])(?:echo|printf)[ \t]+(?:-\w+[ \t]+)*["']?$/, MESSAGE_ARG];
// what may stand between the start of a statement and the message command: assignments, or node and its path before cb.ts
const STATEMENT_PREFIX = /^(?:(?:[ \t]*[A-Za-z_]\w*=(?:[\w.\/:@+,%-]*|'[^']*'|"[^"$\x60\\]*"))*[ \t]*|[ \t]*node(?:[ \t]+--?[\w=.\/:-]+)*[ \t]+[\w.\/\\:-]*)$/;
// the words that open a group or compound command, and so put the head inside one: a loop, a brace group, a coproc
const COMPOUND_WORD = /(?:\{|\}|if|then|elif|else|fi|for|while|until|do|done|select|case|esac|function|coproc|time)(?![\w.\/-])/y;
const COMPOUND_OPEN = new Set(['{', 'if', 'for', 'while', 'until', 'select']); // not case: its a) arm is a lone ), which the reader cannot follow
const COMPOUND_CLOSE = new Set(['}', 'fi', 'done', 'esac']);
const COMPOUND_MIDDLE = new Set(['then', 'elif', 'else', 'do']); // inside a group already open: they change nothing
const BLANKS = /[ \t]*/y;
// a function or alias that can stand in for an allowed stage, or any compound command
const STAND_IN = /[\w.-][ \t]*\([ \t]*\)|\bfunction\b|\balias\b/;
// A replacement for a message program controls how its arguments are used.
const MESSAGE_NAME = String.raw`(?:cb(?:\.ts)?|git|gh|herdr)`;
const MESSAGE_FUNCTION = new RegExp(String.raw`(?:^|[\s;&|({])(?:function\s+${MESSAGE_NAME}(?=[\s({]|$)|${MESSAGE_NAME}[ \t]*\([ \t]*\))`, 'i');
const MESSAGE_ALIAS = new RegExp(`^${MESSAGE_NAME}=`, 'i');
const MESSAGE_SHADOW = 'a function or alias replaces a message command: use the original program to send message text';
// A file a message command's output was redirected into, named again in the same command: it may be read by a shell, sourced, or
// made a fifo a shell reads in the background (C > f; sh f; mkfifo p; sh p & C > p). Every other word of the command with the
// same file name must be a plain reader of it: the statement is tail head wc cat grep cut with plain words, alone or piped on
// only to such names, with no redirect into a file. A text read in a LATER command is the #6289 gap. true: fed.
const NAME_TOKEN = /[\w.\/~:@+,%-]+/g;
const READER_PREFIX = /^[ \t]*(?:tail|head|wc|cat|grep|cut)(?:[ \t]+[\w.=\/~:@+,%-]+)*[ \t]+$/;
const baseName = (w) => w.slice(w.lastIndexOf('/') + 1);
function fileNamedAgain(text, targets, budget) {
  const own = new Set(targets.map((t) => t.at));
  const names = new Set(targets.map((t) => baseName(t.name)));
  for (const m of text.matchAll(NAME_TOKEN)) {
    if (own.has(m.index) || !names.has(baseName(m[0]))) continue;
    // the statement this word is in: back to the last ; & | newline or ( (not past 200 characters), and not an escaped one
    let j = m.index - 1;
    const lim = Math.max(0, m.index - 200);
    while (j >= lim && !';&|\n('.includes(text[j])) j--;
    if (j < lim && lim > 0) return true;
    if (j >= 0 && text[j - 1] === '\\') return true;
    if (j >= 0 && text[j] === '(') return true; // F3
    if (!READER_PREFIX.test(text.slice(j + 1, m.index))) return true;
    for (let from = m.index + m[0].length; ;) {
      const s = afterArgs(text, from, true, null, false);
      if (s.sep === 'open') return true;
      budget.left -= s.at - from;
      if (budget.left < 0) return true;
      if (s.sep === 'close') return true; // F3
      if (s.sep !== 'pipe') break;
      PIPE_WORD.lastIndex = s.after;
      const w = PIPE_WORD.exec(text);
      if (!SHOWS_ONLY.test(w[1])) return true;
      from = PIPE_WORD.lastIndex;
    }
  }
  return false;
}
const PRE_WORD = /(?:[A-Za-z_]\w*=\S*[ \t]+)*([^\s;&|()<>=]*)/y; // F1
const PRE_DENY = /^(?:exec|eval|command|builtin|source|\.|hash|enable|!)$/; // F1 (! negates a pipeline: the group or head after it is not read as plain, #6353 round 3)
// #6945: a program word in one pair of double quotes with a / outside its $NAME and ${NAME} references: bash runs it as a file, never
// as a builtin that could change what the head runs ("$S/run.sh" before a cb tell)
// (?!\w) leaves each $NAME one reading, so a word that fails does not try every split of its names (linear)
const QUOTED_PATH = /^"(?:[^"$\x60\\]|\$[A-Za-z_]\w*(?!\w)|\$\{[A-Za-z_]\w*\})*"$/;
const namesFile = (w) => QUOTED_PATH.test(w) && w.replace(/\$\{?[A-Za-z_]\w*\}?/g, '').includes('/');
// #6276: where the heredocs read before stripMessageArgs sit in the text it returned (it replaced message words with "", so
// every position after one moved): the reader there steps over them as it did, instead of going unsure at their <<.
function strippedDocs(docs, shifts) {
  let k = 0, delta = 0;
  const to = (p) => { while (k < shifts.length && shifts[k][0] <= p) delta = shifts[k++][1]; return p + delta; };
  return docs.map((d) => ({ ...d, at: to(d.at), nl: to(d.nl), end: to(d.end) }));
}
// Read to the position at, stepping over the heredocs before it (cursor.k is the next one): a body the guard already read as text or as
// code, whose header, body and delimiter line the reader cannot follow itself. A heredoc it could not follow ends unsure.
function readTo(bash, docs, cursor, at) {
  for (; cursor.k < docs.length && docs[cursor.k].at < at && !bash.unsure; cursor.k++) {
    const d = docs[cursor.k];
    bash.read(d.at);
    if (bash.unsure) break;
    bash.skip(d.at + d.header);
    bash.read(d.nl);
    if (bash.unsure) break;
    bash.skip(d.end);
    bash.unsure = d.lost;
  }
  bash.read(at);
}
// #6994: a dump of the environment or of the variables holds a stored output without naming it ($x): env | sh, declare -p x cut at
// its quotes and run. Only the last dump word is read, once. Any such word after the assignment is a use, wherever it stands (after
// a wrapper, an assignment, a -c; bare or with options): the guard fails closed wide here, as only a stored message output
// followed by one of these words reaches it (PR 592 review: env --null, command env, ENV=1 env, bare declare, sh -c env)
const VARIABLE_DUMP = /(?<![\w$.-])(?:env|printenv|export|set|declare|typeset|readonly|local|compgen)(?![\w.-])|\/environ\b/g;
function lastDump(text) {
  let at = -1;
  for (const m of text.matchAll(VARIABLE_DUMP)) at = m.index;
  return at;
}
// A later use can run the stored output exactly when the last non-printing use follows the assignment.
function lastUnprintedUses(text) {
  const uses = new Map();
  for (const m of text.matchAll(/\$\{?([A-Za-z_]\w{0,199})/g)) {
    if (!onlyPrinted(text, m.index)) uses.set(m[1], m.index);
  }
  return uses;
}
// the use at p is an argument of an echo or printf that starts its statement and sends its output nowhere else (no pipe,
// redirect or substitution in the statement): anything else, or a statement longer than 400 characters, may run it
// (an echo inside a ( ) or $( ) is not one: its output goes to whatever reads the group)
const PRINT_HEAD = /(?:^|[;&|\n])[ \t]*(?:echo|printf)(?:[ \t]+[^\s;&|<>()$`]+)*[ \t]+["']?$/;
function onlyPrinted(text, p) {
  const from = Math.max(0, p - 400);
  const head = PRINT_HEAD.exec(text.slice(from, p));
  if (!head || (from > 0 && head.index === 0 && !/[;&|\n]/.test(head[0][0]))) return false;
  const rest = /^[^;&\n]{0,400}/.exec(text.slice(p, p + 401))[0];
  return rest.length < 400 && !/[|<>`]|\$\(/.test(rest) && !/[|<>`]|\$\(/.test(head[0]);
}
// A literal notification may end in a display or output command. Keep parsing everything after its message.
const BOARD_ARGS = /[ \t]+[\w@.:-]+[ \t]+/y;
const MESSAGE_PIPE = /""(?:[ \t]+--(?:json|free))*[ \t]*\|/y;
const BOARD_SINK = /[ \t]*(?:(?:Out-Null|Out-Host|Out-File|Where-Object|Select-Object|tee|sort|findstr|more)|Select-String(?:[ \t]+-NotMatch)?(?:[ \t]+(?:'[\w .:-]+'|[\w.:-]+))?)[ \t]*(?=$|[;\n])/iy;
function messageFed(text, docs, literalMessages) {
  const heads = new RegExp(MESSAGE_HEAD, 'g');
  if (!heads.test(text)) return false;
  if (STAND_IN.test(text)) return true;
  heads.lastIndex = 0;
  const bash = bashReader(text);
  const cur = { k: 0 };
  // Linear time: a head in a segment an earlier head's scan already crossed, at the same depth, ends where that one ended, so it
  // is not scanned again (cb log 1 $(a) cb log 1 $(a) ... is one segment). A head inside a group is scanned for itself, and the
  // work over all scans is capped: past it the command is read as fed (fail closed), as no real command comes near it.
  let doneTo = 0, doneDepth = -1, used = 0, seen = 0, lastStart = 0, lastUse = null, open = 0, dumpAt = null; // open: compound words opened and not yet closed before the head (#7008)
  const cap = 8 * text.length + 4096;
  const sink = { list: [], cwdMoves: CWD_MOVES.test(text) };
  const pathAt = text.search(/(?:^|[\s;&|(])PATH=/); // F1
  for (let m; (m = heads.exec(text));) {
    readTo(bash, docs, cur, m.index);
    if (bash.unsure) return true; // F2 (was false) from here nothing is dropped as text by the arguments' reader either
    // where statements start, up to the head: any compound word there puts it in a group or loop (fail closed)
    for (let i = seen; i <= m.index; i++) {
      if (!bash.starts[i]) continue;
      lastStart = i;
      BLANKS.lastIndex = i;
      BLANKS.test(text);
      // #7008: a loop, if or brace group that closed before the head is behind it; only an open one (or a closer with no opener, a
      // function, a coproc, time, a case: none balance) puts the head inside a group, which reads it as fed. Words in a row
      // (do for, then if) all count
      for (let p = BLANKS.lastIndex; p < m.index; p = BLANKS.lastIndex) {
        COMPOUND_WORD.lastIndex = p;
        if (!COMPOUND_WORD.test(text)) break;
        const word = text.slice(p, COMPOUND_WORD.lastIndex);
        if (COMPOUND_OPEN.has(word)) open++;
        else if (COMPOUND_CLOSE.has(word)) { if (--open < 0) return true; }
        else if (!COMPOUND_MIDDLE.has(word) || !open) return true;
        BLANKS.lastIndex = COMPOUND_WORD.lastIndex;
        BLANKS.test(text);
      }
      if (BLANKS.lastIndex < m.index) { // F1
        PRE_WORD.lastIndex = BLANKS.lastIndex;
        const w = PRE_WORD.exec(text)[1];
        if ((/[$\x60]/.test(w) && !namesFile(w)) || PRE_DENY.test(w.replace(/['"\\]/g, ''))) return true;
      }
      if (pathAt >= 0 && pathAt < m.index) return true; // F1
    }
    seen = m.index + 1;
    if (open > 0) return true; // #7008: the head is inside a loop, if, case or group still open
    if (bash.at() !== m.index || inQuotes(bash.open.at(-1))) {
      // F5: a head in a quoted word (eval '..', bash -c '..', trap '..'): judged by the statement holding the word. Inside a group
      // (a subshell, { }, if/for, $( )) where that statement sends its output is not read here: fed (round 4: eleven shapes ran)
      if (bash.open.length !== (inQuotes(bash.open.at(-1)) ? 1 : 0)) return true;
      let s0 = Math.min(m.index, bash.at());
      while (s0 > 0 && !bash.starts[s0]) s0--;
      for (let from = s0, strict = false; ;) {
        const st = afterArgs(text, from, strict, sink);
        if (st.sep === 'open' || st.sep === 'close') return true;
        used += st.at - from;
        if (used > cap) return true;
        if (st.sep !== 'pipe') break;
        PIPE_WORD.lastIndex = st.after;
        if (!SHOWS_ONLY.test(PIPE_WORD.exec(text)[1])) return true;
        from = PIPE_WORD.lastIndex;
        strict = true;
      }
      continue;
    }
    const depth = bash.open.length;
    if (m.index < doneTo && depth === doneDepth) continue;
    if (!STATEMENT_PREFIX.test(text.slice(lastStart, m.index))) return true; // nohup, time, !, then, do, {, a redirect: not a plain statement
    let lv = depth, strict = false, own = true;
    for (let from = m.index + m[0].length; ;) {
      const s = afterArgs(text, from, strict, sink);
      if (s.sep === 'open') return true;
      used += s.at - from;
      if (used > cap) return true;
      if (own) { doneTo = s.at; doneDepth = depth; }
      let closeAt;
      if (s.sep === 'pipe') {
        PIPE_WORD.lastIndex = s.after;
        const w = PIPE_WORD.exec(text);
        if (!SHOWS_ONLY.test(w[1])) {
          BOARD_ARGS.lastIndex = m.index + m[0].length;
          if (strict || depth || !/^cb[ \t]+(?:tell|log|ask)$/.test(m[0]) || !BOARD_ARGS.test(text) || !literalMessages.has(BOARD_ARGS.lastIndex)) return true;
          MESSAGE_PIPE.lastIndex = BOARD_ARGS.lastIndex;
          BOARD_SINK.lastIndex = s.after;
          if (!MESSAGE_PIPE.test(text) || MESSAGE_PIPE.lastIndex !== s.after || !BOARD_SINK.test(text)) return true;
        }
        from = PIPE_WORD.lastIndex;
        strict = true;
        continue;
      }
      if (s.sep === 'end') {
        if (!lv) break;
        const e = groupEnd(text, s.at); // inside a group: what follows in it is its output too, up to its close
        if (e < 0) return true;
        used += e - s.at;
        closeAt = e - 1;
      } else {
        if (!lv) break; // a ) that closes nothing here
        closeAt = s.at;
      }
      // the ) at closeAt ends the substitution the command is in: its output goes to whatever reads it
      const at = bash.openAt[lv - 1];
      if (text[at] !== '$') return true; // a ( ) group, <( ) or >( ): its output goes on
      const enc = lv >= 2 ? bash.open[lv - 2] : null; // F4
      if ((enc === '"' || enc === 'g') && bash.openAt[lv - 2] !== at - 1) return true; // F4
      const from0 = Math.max(0, at - 200);
      const before = text.slice(from0, at);
      const atStatement = (re) => { // F4: the word the window names starts a statement
        const w = re.exec(before);
        if (!w) return false;
        let p = from0 + w.index;
        while (p < at && /[\s;&|(]/.test(text[p])) p++;
        let k = p;
        while (k > 0 && !bash.starts[k] && /[ \t]/.test(text[k - 1])) k--;
        return bash.starts[k] === 1;
      };
      if (atStatement(OUTPUT_KEPT[2])) break; // an argument of another message command, which is read for itself
      const assigned = atStatement(OUTPUT_KEPT[0]);
      if (!assigned && !atStatement(OUTPUT_KEPT[1])) return true; // eval, sh -c, source, a command word: it runs
      lv--;
      let next = closeAt + 1;
      if (lv && (bash.open[lv - 1] === '"' || bash.open[lv - 1] === 'g')) { // "$( )": the quote ends right after
        if (text[next] !== '"') return true;
        next++;
        lv--;
      }
      if (assigned) { // x=$( ) alone ends it; a command word after it runs with x in its environment
        // #6393: x holds the output, so a later $x or ${x} (eval "$x", $x | sh) runs it wherever that stands: fed
        // fed, unless every later use only prints it (echo "$x", printf '%s\n' "$x", not piped or redirected on)
        const name = /([A-Za-z_]\w*)=["']?$/.exec(before)?.[1];
        if (!name) return true;
        lastUse ??= lastUnprintedUses(text);
        if ((lastUse.get(name) ?? -1) > closeAt) return true;
        dumpAt ??= lastDump(text); // #6994
        if (dumpAt > closeAt) return true;
        BLANKS.lastIndex = next;
        BLANKS.test(text);
        if (!/[;&|\n)]|^$/.test(text[BLANKS.lastIndex] ?? '')) return true;
        break;
      }
      from = next; // echo "$( )": its own words and what it is piped to are read on, as if it were the head
      strict = false;
      own = own && lv === depth;
    }
  }
  return sink.list.length > 0 && fileNamedAgain(text, sink.list, { left: cap - used });
}

// the $( ) and backtick parts of a double-quoted word, alone in quotes; null when they cannot be told apart from its words
// (a quote or a lone backtick inside one, an unclosed one): the whole word is then judged. One pass, linear
// a ) that does not close the substitution (a case arm, a # comment, a heredoc body line, ${x:-)}) cannot be told from one that
// does by counting: a body holding case, #, << or ${ is not read here, and its whole word is judged as before (fail closed)
const SUBSTITUTION_HARD = /\bcase\b|#|<<|\$\{/;
function substitutionsOf(q) {
  let out = '"';
  for (let i = 1; i < q.length - 1;) {
    const c = q[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') {
      const end = q.indexOf('`', i + 1);
      if (end < 0 || end >= q.length - 1 || /["'\\]/.test(q.slice(i, end)) || SUBSTITUTION_HARD.test(q.slice(i, end))) return null;
      out += q.slice(i, end + 1) + ' ';
      i = end + 1;
    } else if (c === '$' && q[i + 1] === '(') {
      let depth = 1, j = i + 2;
      for (; j < q.length - 1 && depth; j++) {
        const d = q[j];
        if (d === '(') depth++;
        else if (d === ')') depth--;
        else if (d === '"' || d === "'" || d === '`' || d === '\\') return null;
      }
      if (depth || SUBSTITUTION_HARD.test(q.slice(i, j))) return null;
      out += q.slice(i, j) + ' ';
      i = j;
    } else i++;
  }
  return out + '"';
}
// #6919: the typed line may be PowerShell ('powershell' or 'unknown'); only an explicit PowerShell hook can hide a here-string.
// a payload fed to another shell and check() or stripMessages() called alone read as before
let stripShell = null;
// A PowerShell here-string (pwsh 7.6, by its parser): @' or @" that starts a word (a blank before the @) and ends its line
// (blanks allowed), up to the first line starting with ' then @ (" then @), at its very start. Where it ends, the
// position after its @; -1 to read the text as before. Fail closed: the first line that starts, after any blanks, with
// any quote (smart ones too, which PowerShell also takes) and @ must be the right end at the start of a line that a \n
// opens (a lone carriage return ends a line for PowerShell, not for bash), and an @" body holding $( or a backtick (it
// runs, or escapes) is not dropped. One pass over the body; a search that found no end is not done again from later on.
const HS_HEADER = /[ \t]*\r?\n/y;
const HS_END = /[\r\n][ \t]*[\x27\x22\u2018-\u201f]@/g;
let hsLast = null; // { text, from, at }: the first end-like line at or after `from` is at `at` (-1: none)
function hereStringEnd(text, i) {
  if (stripShell !== 'powershell') return -1;
  const quote = text[i];
  if ((quote !== "'" && quote !== '"') || text[i - 1] !== '@' || (text[i - 2] !== ' ' && text[i - 2] !== '\t')) return -1;
  HS_HEADER.lastIndex = i + 1;
  if (!HS_HEADER.test(text)) return -1;
  const from = HS_HEADER.lastIndex - 1; // the \n that ends the header: an empty body ends on the next line
  let at;
  if (hsLast && hsLast.text === text && from >= hsLast.from && (hsLast.at < 0 || from <= hsLast.at)) at = hsLast.at;
  else {
    HS_END.lastIndex = from;
    at = HS_END.exec(text)?.index ?? -1;
    hsLast = { text, from, at };
  }
  if (at < 0 || text.slice(at, at + 3) !== `\n${quote}@`) return -1;
  if (quote === '"' && /\$\(|\x60/.test(text.slice(from, at))) return -1;
  return at + 3;
}
// #4774: a message's text is dropped only where the shell reads it as one. The message command, and each quote that opens
// its text, must be code to bashReader: not in a comment, not inside a quoted word, and not past something the reader
// cannot follow (from there the text is judged as commands). docs: the heredocs already read, which it steps over.
function stripMessageArgs(text, docs, inner, shifts, literalMessages) {
  const bash = bashReader(text);
  const cur = { k: 0 };
  const isCode = (at) => {
    readTo(bash, docs, cur, at);
    return !bash.unsure && bash.at() === at && !inQuotes(bash.open.at(-1));
  };
  let out = '', done = 0;
  MESSAGE_AT.lastIndex = 0;
  for (let m; (m = MESSAGE_AT.exec(text));) {
    if (!isCode(m.index)) continue;
    // #4827: how deep the message command is. A quote deeper than this, or past a point where its own level closed, is a
    // word of another command: one in a substitution among the arguments or beside it, which runs
    const depth = bash.open.length;
    bash.low = depth;
    const head = m[0];
    let next = MESSAGE_AT.lastIndex; // the end of the args read so far; the next command is looked for from there
    args: for (;;) {
      const blanks = bashOnly ? ARG_BLANKS_JOINED : ARG_BLANKS;
      blanks.lastIndex = next;
      if (!blanks.test(text)) break;
      let i = blanks.lastIndex;
      const from = i;
      for (let piece; (ARG_PIECE.lastIndex = i, piece = ARG_PIECE.exec(text)); i = next = ARG_PIECE.lastIndex) {
        const q = piece[1];
        if (!q) continue;
        if (!isCode(i)) break args;
        if (bash.open.length !== depth || bash.low < depth) continue;
        // #6615: a PowerShell here-string, only where the hook says the line is PowerShell: dropped whole, its @ too
        const hs = inner ? -1 : hereStringEnd(text, i);
        if (hs > 0) {
          out += text.slice(done, i - 1) + '""';
          done = hs;
          shifts.push([done, out.length - done]);
          bash.skip(done);
          ARG_PIECE.lastIndex = done;
          continue;
        }
        // #6919: PowerShell ends a quote at a smart one of its kind ('x’; then commands, here-strings too), so where the line is
        // PowerShell a piece holding one is not blanked: it is judged as commands
        if (stripShell !== null && PS_QUOTE.test(q)) continue;
        // #6961: nor a double-quoted piece with a \ before a $: PowerShell reads no backslash escape, so "a \$(cmd)" runs cmd
        if (stripShell !== null && q[0] === '"' && /\\\$/.test(q)) continue;
        // kept: a "$(...)" or backtick the shell runs, and a herdr prompt starting with ! (it runs as a shell command there)
        if ((/^herdr/.test(head) && /^["']!/.test(q)) || (inner && substitutes(q, inner))) continue;
        // #6962 (R2): a ${CB_ROLE[1]:=b} in double quotes assigns when bash expands the note: kept whole, for the seat-variable rule to read
        if (q.startsWith('"') && seatExpansionAt(q) >= 0) continue;
        // #4932: a note with a substitution among its words keeps the substitution (it runs), not the words around it
        let shown = '""';
        if (q.startsWith('"') && substitutes(q, false)) {
          shown = substitutionsOf(q);
          if (shown === null) continue;
        }
        if (q.startsWith("'")) literalMessages.add(out.length + i - done);
        out += text.slice(done, i) + shown;
        done = i + q.length;
        shifts.push([done, out.length - done]); // strippedDocs: from here a text position is this far from its place in out
        bash.skip(done);
      }
      if (i === from) break;
    }
    MESSAGE_AT.lastIndex = next;
  }
  return out + text.slice(done);
}

// PowerShell and cmd (#4002): a recursive delete whose target is a root, a drive root or the home folder. The command,
// its recursion flag and its target sit in one command segment (stops at ; & | newline), in any order (Remove-Item ~
// -Recurse). The target is a whole word, quoted or not, so rm -rf *, Remove-Item -Recurse -Force dist, dist/ and
// C:\work\dist pass. Each part is one linear test per segment: a lookahead per command word would be quadratic, and a
// long command must not run past the hook's timeout.
// A backslash before a newline (bash's line continuation) or before ; & | (bash's escaped character: find -exec rm
// -rf {} \;) is the shell's, not a \ root: joined or replaced before the split, as is PowerShell's ` continuation. The
// cost: a PowerShell \ root with more lines after it is not seen (a \ that ends the command still blocks).
// #7199: find's grouping parentheses are escaped too (find /tmp \( -name 'a*' -o -name 'b*' \) -exec rm -rf {} +): a \( with its \) after it is the
// shell's pair, not a \ root followed by ). Only a pair, in one segment (a lone \) stays a root: Remove-Item -Recurse (Get-Item \)); read from
// the innermost pair outwards, a few levels
const ESCAPED_PAIR = /\\\(([^;&|\n()]*?)\\\)/g;
const SHELL_ESCAPES = (text) => {
  let out = text.replace(/[\\`]\r?\n/g, ' ').replace(/\\[;&|]/g, '_');
  for (let k = 0; k < 4 && out.includes('\\('); k++) {
    const next = out.replace(ESCAPED_PAIR, '_$1_');
    if (next === out) break;
    out = next;
  }
  return out;
};
// skip: segments a rule must leave to another (the temp-root rule leaves a find's start path to the find rule: find /tmp -name 'a*' -exec rm -rf {} +)
const inOneSegment = (...parts) => {
  const res = parts.map((p) => new RegExp(p, 'i'));
  return { test: (text) => SHELL_ESCAPES(text).split(/[;&|\n]/).some((seg) => res.every((re) => re.test(seg))) };
};
const FIND_WORD = /(?<![\w.-])g?find(?:\.exe)?(?![\w.-])/i;
const inOneSegmentNoFind = (...parts) => {
  const res = parts.map((p) => new RegExp(p, 'i'));
  return { test: (text) => SHELL_ESCAPES(text).split(/[;&|\n]/).some((seg) => !FIND_WORD.test(seg) && res.every((re) => re.test(seg))) };
};
const ROOT = String.raw`(?:[/\\]\*?|[a-z]:(?:[/\\]\*?)?|(?:~|\$home|\$env:userprofile)(?:[/\\]\*?)?)`;
const ROOT_ARG = String.raw`[ \t,]["']?${ROOT}["']?(?=[\s,)]|$)`;
const DRIVE_ARG = String.raw`[ \t]["']?(?:[a-z]:(?:[/\\]\*?)?|\\\*)["']?(?=[\s)]|$)`;
const RECURSE = String.raw`[ \t](?:-[fvi]*r[fvi]*|-re(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?|--recursive|/{1,2}s)(?::\$true)?(?=[\s)]|$)`;
// cmd's /s, which it also takes written against the command or another switch (#5050: rd/s/q, del/q/s). The lookahead
// finds the /s among the switches, then the run is read once. A command word right after a : is a switch's value
// (del/a:del/a:...), not a command: taken for one, each of them would read the rest of the run again
const CMD_SWITCH = String.raw`/{1,2}[a-z](?::[a-z-]*)?`;
const SLASH_S = String.raw`(?:[ \t]|(?<=(?<![\w.:-])(?:del|erase|rd|rmdir)))(?=(?:${CMD_SWITCH})*?/{1,2}s(?![a-z:]))(?:${CMD_SWITCH})+(?=[\s)"']|$)`;
// a drive: X:, its WSL and Cygwin mounts, and Git Bash's /c to /h (other one-letter root folders are folders)
const DRIVE = String.raw`(?:[a-z]:|\/(?:mnt|cygdrive)\/[a-z]|\/[c-h])`;

// Linear forms of the base rules shaped /first[^;&|\n]*then/ (or /first.*then/, one line): the first match of first in
// each piece, then one search for then after it. Same answer (a later match of first only sees less of its piece), but
// such a regex rescans the piece from every match of first: 4 s on 40,000 "mv" words, minutes on "git push" repeated,
// and a hook that runs past its timeout is the one way a fail-closed guard still fails open.
const SEGMENTS = /[^;&|\n]+/g;
// #6937: PowerShell ends a line at a lone CR too
const STOP_SEGMENTS = /[^;&|\r\n]+/g;
const LINES = /.+/g; // the reach of .* : up to a line terminator
const thenLater = (pieces, first, then) => {
  const a = new RegExp(first, 'i');
  const b = new RegExp(then, 'i');
  return { test: (text) => (text.match(pieces) ?? []).some((s) => { const m = a.exec(s); return m !== null && b.test(s.slice(m.index + m[0].length)); }) };
};
// git ... push in one segment, then after that push main or master and a force flag (or a +refspec naming main/master)
const MAIN_WORD = /\b(?:main|master)\b/i;
const FORCE_FLAG = /--force|[ \t]-[a-z]*f[a-z]*\b/i;
const forcesMain = (rest) => MAIN_WORD.test(rest)
  && (FORCE_FLAG.test(rest) || rest.split(/\s+/).some((t) => t.includes('+') && MAIN_WORD.test(t.slice(t.indexOf('+') + 1))));
const FORCE_PUSH_MAIN = { test: (text) => (text.match(SEGMENTS) ?? []).some((seg) => {
  const g = /\bgit\b/i.exec(seg);
  const p = g && /\bpush\b/i.exec(seg.slice(g.index + 3));
  return !!p && forcesMain(seg.slice(g.index + 3 + p.index + 4));
}) };
// a download, the first | after it in its ; & newline segment, then iex: the parts between pipes
const DOWNLOAD = /(?:Invoke-WebRequest|iwr|Invoke-RestMethod|irm|curl|wget)\b/i;
const TO_IEX = /^[ \t]*(?:Invoke-Expression|iex)\b/i;
const DOWNLOAD_TO_IEX = { test: (text) => text.split(/[;&\n]/).some((seg) => {
  const parts = seg.split('|');
  return parts.some((part, k) => k + 1 < parts.length && TO_IEX.test(parts[k + 1]) && DOWNLOAD.test(part));
}) };
// rm, then its option words (each -[a-z-]+, read one way), one of them recursive, then a / ~ target. The base regex,
// \brm[ \t]+(?:--?[a-z-]+[ \t]+)*(?:-[a-z]*r[a-z]*|--recursive)(?:[ \t]+--?[a-z-]+)*[ \t]+ then the target, read --a two
// ways (rm --a --a ...: 2^n) and retried every rm inside an option run (-rm -rm ...: count x length). Here each run is
// read once: an rm start inside it (-rm) ends at the same word with a subset of its flags, so it cannot match either.
// #6971: bash removes quotes, a backslash and $'' from a word before rm sees it, so "rm" '-rf' -'r'f \-rf $'-rf' are rm
// and its options: an option word may hold them anywhere, and is read with them taken out. One way to split each word
// still: its quote marks come before its one leading -, and no blank is in either part
const RM_RUN = /\brm(?:\.(?:exe|com|bat|cmd))?["']?[ \t]+((?:[$"'\\]*-[a-z$"'\\-]*[ \t]+)*)/gi; // #5120: rm.exe is rm
const RECURSIVE_WORD = /^(?:-[a-z]*r[a-z]*|--recursive)$/i;
const ROOT_TARGET = /["'\\]*(?:\/\*?|~(?:\/\.?\*)?\/?)(?=["'\s;&|)]|$)/iy;
export function rootTargetAt(text, index) {
  ROOT_TARGET.lastIndex = index;
  return ROOT_TARGET.test(text);
}
// #7203: the OS temp root itself, or every entry in it: /tmp, /var/tmp, $TMPDIR, $TEMP, $env:TEMP, %TEMP% (also ${TMPDIR:-/tmp}), bare, with a
// trailing slash or /*. A name under it (/tmp/x, $TMPDIR/build) is not: the delimiter that must follow rules it out. It holds every seat's messaging
// endpoint file and relay state on the host, so one rm -rf of it takes all seats there down.
const TEMP_ROOT = String.raw`(?:/+(?:private/)?(?:var/)?tmp(?:/+\*?)?|\$\{?(?:tmpdir|temp|tmp)(?::?[-=][^}\s]*)?\}?["']?(?:/\*?)?|\$env:(?:temp|tmp)(?:[/\\]\*?)?|%(?:temp|tmp)%(?:[/\\]\*?)?)`;
const TEMP_TARGET = new RegExp(String.raw`["'\\]*${TEMP_ROOT}(?=["'\s;&|)]|$)`, 'iy');
// #7206: a recursive delete whose target the guard cannot read as text. The rules above read the target as written; a target built by a change of
// folder (cd /tmp && rm -rf *), fed through xargs or a pipe, made by a substitution or backtick, held in a variable the command never sets, or spelled
// /./tmp or /tmp/{*,.*} passed. Refused for every role (the guard does not try to resolve a substitution), unless the target is fully literal: a folder
// change and a glob that are both literal and not a root or the temp root (cd /tmp/ihop_x && rm -rf *), an anchored name (build/$x, $TMPDIR/ihop_*), or a
// variable the same command sets to a literal (fillVars reads those first). One pass over the segments; linear.
const DELETE_VERB = /^(?:rm|remove-item|ri|rd|rmdir|del|erase)$/i;
const CD_VERB = /^(?:cd|chdir|pushd|set-location|sl|push-location)$/i;
const RELATIVE_GLOB = /^(?:\.\/)?\.?[*?[{]/; // a glob that starts with a glob character (or a dot and one): every entry of a folder, hidden ones too; ihop_* names an entry
const DOTNET_DELETE_HINT = /IO\.Directory\]::Delete/i;
const DOTNET_DELETE =/\[(?:System\.)?IO\.Directory\]::Delete\(\s*([^,)]*)/gi;
function normalPath(p) {
  const abs = p.startsWith('/'), out = [];
  for (const part of p.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (out.length && out.at(-1) !== '..') out.pop(); else if (!abs) out.push('..'); continue; }
    out.push(part);
  }
  return (abs ? '/' : '') + out.join('/');
}
// a place a delete must not start from: a root, the home folder, a drive, or the temp root
const rootLike = (p) => p === '/' || p === '~' || /^~\/?$/.test(p) || /^[a-z]:\/?$/i.test(p.replace(/\\/g, '/')) || TEMP_WORD.test(p) || /^\$\{?home\}?\/?$/i.test(p) || /^\$env:userprofile[\\/]?$/i.test(p);
// why a target cannot be read: a text, or null when it is fine
// The lead's scope ruling (on #7206, after R2's review): refuse only the forms that can reach the root or the temp root when a variable is empty or
// root-like. The target with each variable and substitution taken out ($x/* is /*, "$x"/ is /, /tmp/$x is /tmp/, $dir/build is /build) is read as a path:
// a root, the home folder, a drive, the temp root or a glob of every entry refuses. A bare variable or substitution is fine ("$x": empty is a no-op,
// $(mktemp -d)), except after a cd to a root or the temp root, or when the substitution names a root (echo /tmp). A xargs or pipe-fed delete refuses
// unless a find with literal start paths that are no root feeds it.
const VAR_PART = String.raw`\$\{[^}]*\}|\$env:\w+|\$\w+|%\w+%|\$\([^)]*\)|\x60[^\x60]*\x60`;
const VAR_ANY = new RegExp(VAR_PART, 'g');
const VAR_BARE = new RegExp(`^(?:${VAR_PART})$`);
const hasVar = (t) => /[$%\x60]/.test(t);
const dotdot = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
function pathOf(t) { // a literal or emptied text as a normalised path
  const p = t.replace(/\\/g, '/');
  return /^[a-z]:/i.test(p) || p === '~' || p.startsWith('~/') ? p : normalPath(p);
}
const rootStart = (p) => p !== '' && (isRootPath(p) || isRootPath(p.replace(/\/+$/, '') || '/'));
const isRootPath = (p) => p === '/' || p === '~' || /^~\/+$/.test(p) || /^[a-z]:\/?$/i.test(p) || TEMP_WORD.test(p) || /^\$env:userprofile[\\/]?$/i.test(p);
const GLOB_ALL = /^\/+(?:private\/)?(?:var\/)?tmp\/+\.?[*?[{]|^\/+\.?[*?[{]/i; // every entry of the temp root or of /
// does a target that starts with a variable climb above it: the components after the variable, with each .. taking one back, go below zero
function climbs(t) {
  if (!dotdot.test(t)) return false;
  const m = new RegExp(`^(?:${VAR_PART})`).exec(t);
  if (!m) return dotdot.test(t.replace(VAR_ANY, ''));
  let depth = 0;
  for (const c of t.slice(m[0].length).split(/[\\/]+/)) {
    if (c === '' || c === '.') continue;
    if (c === '..') { if (--depth < 0) return true; } else depth++;
  }
  return false;
}
// why a target can reach a root: a text, or null when it cannot
function unreadableTarget(raw, cd) {
  const t = raw.replace(/["']/g, '');
  if (t === '') return null;
  if (TEMP_WORD.test(t)) return 'the temp root';
  if (VAR_BARE.test(t)) {
    if (cd === 'root') return 'a variable or substitution in a root or the temp root';
    const inner = /^\$\(([^)]*)\)$/.exec(t)?.[1] ?? /^\x60([^\x60]*)\x60$/.exec(t)?.[1];
    // a substitution that is the whole target is read only when it makes a fresh folder ($(mktemp -d)); any other can print a root (R2 on PR 705)
    if (inner !== undefined && !/^\s*mktemp\b/.test(inner)) return 'a substitution that can name a root';
    return null;
  }
  if (hasVar(t)) {
    if (climbs(t)) return 'a .. that climbs out of a variable'; // $x/.. and $d/../x climb above what $x names; $HOME/work/../tmp-build stays below it
    const emptied = pathOf(t.replace(VAR_ANY, ''));
    const raw2 = t.replace(VAR_ANY, '').replace(/\\/g, '/');
    if (emptied === '' ? /(?:^|\/)$/.test(raw2) && /^[\\/]/.test(t.replace(VAR_ANY, '')) : isRootPath(emptied.replace(/\/+$/, '') || '/') || isRootPath(emptied) || GLOB_ALL.test(raw2)) return 'a variable that can be empty or root-like';
    if (/^[\\/]*$/.test(t.replace(VAR_ANY, '')) && /[\\/]$/.test(t)) return 'a variable with a trailing slash';
    return null;
  }
  const p = pathOf(t);
  const abs = p.startsWith('/') || /^[a-z]:/i.test(p) || p.startsWith('~');
  if (abs && (isRootPath(p.replace(/\/+$/, '') || '/') || isRootPath(p))) return 'a root or the temp root';
  if (GLOB_ALL.test(p)) return 'every entry of the temp root';
  if (cd === 'root' && RELATIVE_GLOB.test(t)) return 'a glob in a root or the temp root';
  return null;
}
// the place a cd leads: 'root' (a root, the temp root, or one the guard cannot read) or 'safe'
function cdKind(target, cwd) {
  if (target === undefined || target === '-') return ['root', null];
  const t = target.replace(/["']/g, '');
  if (VAR_BARE.test(t)) return /^\$\((?:\s*)mktemp\b/.test(t) ? ['safe', null] : ['root', null];
  if (hasVar(t)) { const bad = dotdot.test(t) || unreadableTarget(t, null) !== null; return [bad ? 'root' : 'safe', null]; }
  if (cwd !== null && cwd.length > 2048) return ['root', null]; // a path that long is not read
  const next = t.startsWith('/') || /^[a-z]:/i.test(t) || t.startsWith('~') ? pathOf(t) : cwd === null ? null : normalPath(`${cwd}/${t}`);
  if (next === null) return [/^\.\.(?:[\\/]|$)/.test(t) ? 'root' : 'safe', null];
  return [rootStart(next) ? 'root' : 'safe', next];
}
// #7228: a find whose start path is the folder the shell stands in, or above it, and that deletes: after a cd to a root, the home folder or the temp root it
// deletes everything there unless a positive literal name or path test narrows it (the prefix cleanup). A start is "here" when it is missing, a variable or a
// substitution ($PWD, $(pwd): the folder itself or a place the guard cannot read) or a glob after a root cd, or a relative path that resolves from the cd's own
// path (cd /tmp: . and ..; cd /tmp/x: .. is the temp root). An absolute start is the find rule's.
function startHere(w, cd, cwd) {
  if (hasVar(w)) return cd === 'root';
  if (/^(?:\/|~|[a-z]:)/i.test(w)) return false;
  if (RELATIVE_GLOB.test(w)) return cd === 'root';
  if (cwd !== null) return rootStart(normalPath(`${cwd}/${w}`));
  return cd === 'root' && /^(?:|\.\.(?:\/.*)?)$/.test(pathOf(w));
}
const findAt = (words) => words.findIndex((w) => /^g?find(?:\.exe)?$/i.test(w.replace(/^[({]+/, '').split(/[\\/]/).pop()));
function findStarts(words, at) {
  const starts = [];
  for (const w of words.slice(at + 1)) {
    if (/^(?:-|\\?[(!]|!)/.test(w)) break;
    starts.push(w);
  }
  return starts;
}
function findFromHere(words, cd, cwd) {
  const at = findAt(words);
  if (at < 0) return false;
  const starts = findStarts(words, at);
  const here = starts.length === 0 ? cd === 'root' : starts.some((w) => startHere(w, cd, cwd));
  const deletes = words.some((w) => /^-delete[)}]*$/.test(w)) || (words.some((w) => /^-(?:exec|execdir|ok|okdir)$/.test(w)) && words.some((w) => REMOVER_WORD.test(w)));
  const zeroDepth = words.some((x, k) => x === '-maxdepth' && words[k + 1] === '0');
  return here && deletes && !findNarrowedEverywhere(words, zeroDepth);
}
// does a find with literal start paths that are no root, and none that is the folder a root cd left us in, feed this pipeline: find . -name x -print0 | xargs -0 rm -rf
function findFeeds(words, cd, cwd) {
  const at = findAt(words);
  if (at < 0) return false;
  const starts = findStarts(words, at);
  if (starts.length === 0 && cd === 'root') return findNarrowedEverywhere([...words, '-delete'], false);
  if (starts.length === 0) return false;
  if (starts.some((w) => (!hasVar(w) ? rootStart(pathOf(w)) : false) || (cd !== null && startHere(w, cd, cwd)))) return findNarrowedEverywhere([...words, '-delete'], false) && !starts.some((w) => !hasVar(w) && /^(?:\/|~)/.test(w) && rootStart(pathOf(w)));
  return starts.every((w) => !hasVar(w));
}
// The words of a segment, linear: a $( ) or a backtick pair or a quoted part is kept inside its word. The $( ) pairs are matched once, with a stack
// (an unclosed $( stays plain text, and costs nothing more), a quote that never closes takes the rest of the segment. Over WORD_MAX characters a word is cut off
// (the caller refuses it: no target is that long).
const WORD_MAX = 2048;
function shellWords(seg) {
  const n = seg.length, close = new Map(), stack = [];
  for (let i = 0; i < n; i++) {
    if (seg[i] === '$' && seg[i + 1] === '(') { stack.push(i); i++; }
    else if (seg[i] === ')' && stack.length) close.set(stack.pop(), i);
  }
  const words = [];
  let i = 0;
  while (i < n) {
    while (i < n && /\s/.test(seg[i])) i++;
    if (i >= n) break;
    let w = '';
    while (i < n && !/\s/.test(seg[i])) {
      const c = seg[i];
      let end = -1;
      if (c === '"' || c === "'") { end = seg.indexOf(c, i + 1); if (end < 0) end = n - 1; }
      else if (c === '$' && seg[i + 1] === '(' && close.has(i)) end = close.get(i);
      else if (c === '\x60') { end = seg.indexOf('\x60', i + 1); if (end < 0) end = i; }
      if (end >= 0) { w += seg.slice(i, end + 1); i = end + 1; } else { w += c; i++; }
      if (w.length > WORD_MAX) { while (i < n && !/\s/.test(seg[i])) i++; break; }
    }
    words.push(w);
  }
  return words;
}
const SHELL_LEADER = /(?<![\w.-])(?:ssh|(?:ba|z|da|k)?sh|eval|pwsh|powershell|cmd)(?![\w.-])/gi;
function unquoteShellStrings(text) {
  const drop = new Set();
  let leaders = 0;
  for (const m of text.matchAll(SHELL_LEADER)) {
    if (++leaders > 200) break;
    let q = m.index + m[0].length;
    while (q < text.length && text[q] !== '"' && text[q] !== "'" && text[q] !== '\n') q++; // the first quoted string of that line
    if (text[q] !== '"' && text[q] !== "'") continue;
    const end = text.indexOf(text[q], q + 1);
    if (end > q) { drop.add(q); drop.add(end); }
  }
  if (drop.size === 0) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) if (!drop.has(i)) out += text[i];
  return out;
}
// #7373: a folder the text itself makes. mktemp always makes a new one (-p <dir>, --tmpdir[=<dir>], -t, a template, quoted or not), so a variable set ONCE, by one plain
// substitution of it (no pipe, list, redirect or second command in it), as a statement of its own that runs in this shell, names a new folder: deleting it, or a plain path
// under it (no .., no glob, no second variable), reaches no root and no temp root, and a cd to a root before it changes nothing. Any other binding of the name (a second
// assignment, read, for, printf -v, eval, source, a += ) takes it back
const FRESH_SET = /^\s*(?:(?:export|local|declare|typeset|readonly)[ \t]+(?:-\w+[ \t]+)*)?([A-Za-z_]\w*)=(?:"?\$\([ \t]*mktemp(?:[ \t][^()\x60|;&<>\n]*)?\)"?|\x60[ \t]*mktemp(?:[ \t][^()\x60|;&<>\n$]*)?\x60)[ \t]*$/;
const FRESH_TARGET = /^\$(?:\{(\w+)\}|(\w+))((?:\/[\w.@%+,-]+)*)\/?$/;
const freshTarget = (w, fresh) => {
  const m = FRESH_TARGET.exec(w);
  return m !== null && fresh.has(m[1] ?? m[2]) && !/(?:^|\/)\.\.?(?:\/|$)/.test(m[3]);
};
const DELETE_HINT = /(?<![\w.-])(?:rm|remove-item|ri|rd|rmdir|del|erase)(?![\w.-])|(?<![\w-])-delete(?![\w-])/i; // and a find's -delete (#7228)
const WORK_MAX = 20000; // words a command may hold and still be read; past it a command with a delete verb is refused (no real command is that long)
const UNREADABLE_DELETE = { test: (text) => {
  if (!DELETE_HINT.test(text) && !DOTNET_DELETE_HINT.test(text)) return false;
  if (text.length > 400000) return true;
  // the quote marks of a string a shell runs (ssh h '...', bash -c '...', eval '...') are dropped before the segments are cut, so its && are read; echo '...' stays text
  const filled = unquoteShellStrings(SHELL_ESCAPES(text.includes('$') ? fillVars(text) : text)); // t=build; rm -rf $t reads as rm -rf build. ; ends a find's -exec, no segment
  let work = 0;
  const parts = filled.split(/([;&|\n]+)/);
  let cd = null, cwd = null;
  const fresh = new Set(); // #7373
  // (eval, source, a . file, a nameref or a ${n:=} can bind any name: no folder is known then; read, for, printf -v and the rest are looked for by the name below)
  // (in what is left of the text when its comments and quoted strings are blanked: "a source path" in an echo is no source command, and a quoted string a shell runs binds
  // names of its own subshell only; ${n:=} binds from inside a string, so it is looked for before)
  // R2 on PR 799 (round 2): a quoted name binds too (export 'T=/home', read -r "T", printf -v 'T'), so the name's own bindings are looked for with the quote marks taken out (a word
  // in an echoed string then counts: the name is only not known, which refuses), and a binding command word at the start of a statement is read the same way
  const code = blankComments(filled), bare = code.replace(BLANK_QUOTED, '""'), plain = code.replace(/["'\\]/g, ''); // (bash drops a backslash too: export T\=/home, declare T\[0]=/home)
  // R2 on PR 799: also a trap (its quoted text runs as code), a function, alias or hash entry named mktemp, a PATH or IFS word anywhere (a mktemp that is not the tool; a split target)
  const bound = SH_DEFAULT_SET.test(code) || /(?<![\w.-])(?:eval|source|trap|alias|hash|enable)(?![\w.-])|(?<![\w.$-])(?:IFS|PATH)\+?=|(?<![\w.$\/\\-])\.[ \t](?![ \t]*<\()|(?<![\w.-])(?:declare|typeset|local)[ \t]+-\w*n|(?<![\w.-])function[ \t]+mktemp|(?<![\w.-])mktemp[ \t]*\(/.test(bare)
    || /(?:^|[;&|\n({]|(?<![\w.-])(?:then|do|else))[ \t]*(?:eval|source|trap|alias|hash|enable)(?![\w.-])/.test(plain);
  // The lead's rule (on PR 799, to end the rounds): the name may stand in the text, quotes taken out, only as its one assignment and as $name or ${name}. Any other word that
  // is the name (read T, export T, T[0]=, printf -v T, a loop, a second assignment, ${T:=x}, ${T:-x}) leaves it unknown, whatever command it is in. At most 16 are looked at
  const nameUses = (name) => {
    let n = 0;
    for (const m of plain.matchAll(new RegExp(String.raw`(?<![\w.-])${name}(?!\w)`, 'g'))) {
      const before = plain.slice(Math.max(0, m.index - 2), m.index);
      if (before.endsWith('$') || (before === '${' && plain[m.index + name.length] === '}')) continue;
      n++;
    }
    return n;
  };
  let candidates = 0;
  const loops = new Map(); // for t in a b c; do ...: t -> its items (a list the guard cannot read is left out: allowed, as the ruling says)
  for (const m of filled.matchAll(/(?:^|[;&|\n(]\s*)for[ \t]+(\w+)[ \t]+in[ \t]+([^;\n]{0,2000}?)[ \t]*[;\n][ \t]*do\b/g)) loops.set(m[1], m[2].match(/(?:"[^"]*"|'[^']*'|\S)+/g)?.map((w) => w.replace(/["']/g, '')) ?? []);
  const wordsOf = (seg) => { const ws = shellWords(seg); work += ws.length; return ws.map((w) => w.replace(/["']/g, '')); };
  for (let s = 0; s < parts.length; s += 2) {
    const words = wordsOf(parts[s]);
    if (work > WORK_MAX || words.some((w) => w.length > WORD_MAX)) return true;
    const piped = s > 0 && /\|/.test(parts[s - 1]) && !/\|\|/.test(parts[s - 1]);
    const set = bound || piped || /(?<!\|)\|(?!\|)|(?<!&)&(?!&)/.test(parts[s + 1] ?? '') ? null : FRESH_SET.exec(parts[s]);
    if (set !== null && !fresh.has(set[1]) && ++candidates <= 16 && nameUses(set[1]) === 1) fresh.add(set[1]);
    // a find's own -exec rm -rf {} ; and -delete are the find rule's (it reads the start path and what narrows it): not read here
    const inFind = words.some((w) => /^g?find(?:\.exe)?$/i.test(w.replace(/^[({]+/, '').split(/[\\/]/).pop()));
    if (inFind && cd !== null && findFromHere(words, cd, cwd)) return true; // #7228
    for (let i = 0; i < words.length; i++) {
      const name = words[i].replace(/^[({]+/, '').replace(/\.(?:exe|com|bat|cmd)$/i, '').split(/[\\/]/).pop(); // (cd /tmp && rm -rf *): the word is "(cd"
      if (CD_VERB.test(name)) {
        [cd, cwd] = cdKind(words.slice(i + 1).find((w) => !/^-/.test(w)), cwd);
        continue;
      }
      if (!DELETE_VERB.test(name) || inFind) continue;
      const rest = words.slice(i + 1);
      const flags = rest.filter((w) => /^-/.test(w) || /^\/[a-z]{1,3}$/i.test(w));
      const bsd = /^(?:rd|rmdir|del|erase)$/i.test(name);
      const recursive = bsd ? flags.some((f) => /^\/[a-z]*s[a-z]*$/i.test(f)) : /^rm$/i.test(name) ? flags.some((f) => /^-[a-z]*r[a-z]*$/i.test(f) || f === '--recursive') : flags.some((f) => /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?$/i.test(f));
      if (!recursive) continue;
      const operands = rest.filter((w) => !/^-/.test(w) && !(bsd && /^\/[a-z]{1,3}$/i.test(w)));
      const xargs = words.slice(0, i).some((w) => /^xargs$/i.test(w.split(/[\\/]/).pop()));
      if (xargs || (piped && operands.length === 0)) {
        // fed by stdin: only a find with literal start paths that are no root is read
        const producer = xargs && !piped ? null : wordsOf(parts[s - 2] ?? '');
        if (!(producer && findFeeds(producer, cd, cwd))) return true;
        continue;
      }
      if (operands.some((w) => !freshTarget(w, fresh) && unreadableTarget(w, cd) !== null)) return true;
      for (const w of operands) {
        const v = /^\$\{?(\w+)\}?$/.exec(w)?.[1];
        if (v !== undefined && loops.has(v) && loops.get(v).some((item) => !hasVar(item) && unreadableTarget(item, cd) !== null)) return true;
      }
    }
  }
  for (const m of filled.matchAll(DOTNET_DELETE)) if (unreadableTarget((m[1] ?? '').trim(), null) !== null) return true;
  return false;
} };
const RM_TEMP = { test: (text) => {
  for (const m of text.matchAll(RM_RUN)) {
    if (!m[1] || !m[1].split(/[ \t]+/).some((x) => RECURSIVE_WORD.test(x.replace(/[$"'\\]/g, '')))) continue;
    TEMP_TARGET.lastIndex = m.index + m[0].length;
    if (TEMP_TARGET.test(text)) return true;
  }
  return false;
} };
const RM_ROOT = { test: (text) => {
  for (const m of text.matchAll(RM_RUN)) {
    if (!m[1] || !m[1].split(/[ \t]+/).some((x) => RECURSIVE_WORD.test(x.replace(/[$"'\\]/g, '')))) continue;
    if (rootTargetAt(text, m.index + m[0].length)) return true;
  }
  return false;
} };

// #5075: find deletes by itself (-delete, or a remover that -exec runs), from the starting points that come before its
// first expression. A root, a drive or the home folder among them is destructive. One pass over a segment's words: find
// opens the starting points, its leading options stay in them (GNU's -H -L -P -D -O, and BSD's -E -X -d -s -x and -f,
// whose path follows as a starting point), and any other option, ( or ! ends them (so the \) of an expression is not
// read as a \ root)
const FIND_CALL = /(?<![\w.-])g?find(?:\.exe)?["']?$/i;
const FIND_GLOBAL = /^(?:--|-[HLPEXdsxf]+|-D|-O\d*)$/;
const FIND_EXPRESSION = /^(?:-|\\?[()!,])/;
// / and /*, a drive (DRIVE, as in PR 289), the home folder by its names; each further part is one slash, so nothing
// backtracks
const FIND_ROOT = new RegExp(String.raw`^(?=.)(?:~|\$(?:home(?!\w)|\{home\}|env:(?:userprofile|home)(?!\w)|\{env:(?:userprofile|home)\})|%userprofile%|${DRIVE})?(?:[\\/]\.?\*?)*$`, 'i');
const FIND_DELETE_WORD = /(?<![\w-])-delete(?![\w-])/i;
// what -exec runs, up to its end: a remover anywhere in it, behind any launcher (sudo, env, busybox, xargs) or inside a
// shell string, unless it starts with a program that only reads or prints its words. That program is known by its bare
// name: a path may name anything. A remover's name that a / or \ follows is a folder or a sed script
const FIND_ROOT_EXEC = /^-(?:exec|execdir|ok|okdir)$/i;
const FIND_READER = /^(?:grep|egrep|fgrep|rg|echo|printf|ls|cat|head|tail|wc|file|stat)$/i;
const REMOVER_WORD = /(?<![\w.-])(?:rm|rmdir|unlink|shred|srm|rimraf|remove-item)(?:\.(?:exe|com|bat|cmd))?(?![\w.\\/-])/i;
// PowerShell's and cmd's other names for it count once what runs has started either shell; cmd takes its switches written
// against them
const WINDOWS_SHELL = /^(?:cmd|pwsh|powershell)(?:\.exe)?$/i;
const SHELL_REMOVER = /(?<![\w.:-])(?:ri|del|erase|rd|rmdir)(?:\/[a-z](?::[a-z-]*)?)*(?![\w.\\/-])/i;
const FIND_END = '\x01';
// the temp root as a find starting point (/tmp, /tmp/, /tmp/*, /var/tmp, /private/tmp, $TMPDIR, quoted), and the tests that narrow a find to named entries
const TEMP_WORD = new RegExp(String.raw`^["']*${TEMP_ROOT}["']*$`, 'i');
const FIND_NARROW = /^-(?:i?name|i?path|i?wholename|i?regex|i?lname)$/i;
// A find over the temp root is the prefix cleanup only when what it deletes is narrowed to named entries (R2 on PR 701): a positive, unnegated
// name, path or regex test whose pattern starts with a literal (not * ? [), and that does not cover the whole root ('/tmp/*', '.*'). With -o
// (OR) every branch that deletes needs one: find /tmp -name 'a*' -o -delete deletes everything the first test does not select. -maxdepth 0
// makes the root itself the target, which no name narrows
const FIND_DELETES = /^-(?:delete|exec|execdir|ok|okdir)$/;
const FIND_NEGATION = /^(?:!|\\!|-not)$/;
function findPatternNarrows(option, pattern) {
  const p = (pattern ?? '').replace(/^["']+|["']+$/g, '');
  if (p === '' || /^[*?[]/.test(p) || p.startsWith('-')) return false;
  if (/^-(?:i?path|i?wholename|i?regex)$/i.test(option)) {
    const rest = p.replace(/^\/+(?:private\/)?(?:var\/)?tmp\/*/i, '');
    if (rest === '' || /^(?:\.?[*+]+|\*+)$/.test(rest)) return false;
  }
  return true;
}
function findNarrowedEverywhere(words, zeroDepth) {
  if (zeroDepth) return false;
  const branches = [[]];
  for (const raw of words) {
    const w = raw.replace(/^['"]+|['"]+$/g, ''); // a find inside a quoted ssh command: 'find ... -delete'
    if (w === '-o' || w === '-or') branches.push([]);
    else branches.at(-1).push(w);
  }
  const deleting = branches.filter((b) => b.some((w) => FIND_DELETES.test(w) && (w !== '-exec' && w !== '-execdir' && w !== '-ok' && w !== '-okdir' ? true : b.some((x) => REMOVER_WORD.test(x)))));
  if (deleting.length === 0) return false;
  return deleting.every((b) => b.some((w, k) => FIND_NARROW.test(w.replace(/["']/g, '')) && !FIND_NEGATION.test(b[k - 1] ?? '') && findPatternNarrows(w.replace(/["']/g, ''), b[k + 1])));
}
function findRemovesRoot(segment) {
  let starts = false, root = false, temp = false, running = false, windows = false, removes = false;
  const words = segment.split(/\s+/);
  // #7203: a temp root as a starting point counts unless a name or path test narrows the find (the prefix cleanup), or -maxdepth 0 makes the root itself the target
  const zeroDepth = words.some((x, k) => /^-maxdepth$/.test(x) && words[k + 1] === "0");
  for (let k = 0; k < words.length; k++) {
    if (running) {
      if (words[k] === FIND_END || (words[k] === '+' && words[k - 1] === '{}')) running = false;
      else {
        windows ||= WINDOWS_SHELL.test(words[k].replace(/["']/g, '').split(/[\\/]/).pop());
        removes ||= REMOVER_WORD.test(words[k]) || (windows && SHELL_REMOVER.test(words[k]));
      }
    }
    if (FIND_CALL.test(words[k])) { starts = true; continue; }
    const word = words[k].replace(/["')]/g, '');
    if (FIND_ROOT_EXEC.test(word)) {
      running = !FIND_READER.test((words[k + 1] ?? '').replace(/["']/g, ''));
      windows = false;
    }
    if (!starts) continue;
    if (FIND_GLOBAL.test(word)) { if (word === '-D') k++; continue; }
    if (FIND_EXPRESSION.test(words[k].replace(/["']/g, ''))) { starts = false; continue; }
    root ||= FIND_ROOT.test(word);
    temp ||= TEMP_WORD.test(word); // #7203
  }
  const deletes = removes || FIND_DELETE_WORD.test(segment);
  return deletes && (root || (temp && !findNarrowedEverywhere(words, zeroDepth)));
}
// \; or a quoted ; ends an -exec, not the command. The text is read a second time with the separators inside quotes
// blanked, so a shell string with a ; in it stays with its find
const FIND_ROOT_DELETE = { test: (text) => {
  if (!/find/i.test(text)) return false; // FIND_CALL requires this literal substring in a word.
  const marked = text.replace(/\\;|';'|";"/g, ` ${FIND_END} `);
  const joined = marked.replace(/"[^"]*"|'[^']*'/g, (quoted) => quoted.replace(/[;&|\n]/g, ' '));
  return (joined === marked ? [marked] : [marked, joined]).some((t) => SHELL_ESCAPES(t).split(/[;&|\n]/).some(findRemovesRoot));
} };

const PATTERNS = [
  // recursive rm (any flag order, -r/-R/--recursive, with or without -f; a non-TTY rm -r never prompts);
  // the target is a bare / /* ~ ~/ ~/* ~/.* (also quoted), not ~/tmp/x
  ['rm -rf /', RM_ROOT],
  ['recursive delete whose target the guard cannot read as text (a glob after a cd to a root or the temp root, a target from xargs or a pipe, a substitution, a variable the command does not set, /./tmp, /tmp/{*,.*}): write the target out', UNREADABLE_DELETE],
  ['recursive delete of the temp root itself or everything in it (/tmp, /tmp/*, $TMPDIR, $env:TEMP: it holds every seat\'s relay state on this host; name the entries: /tmp/<prefix>*)', RM_TEMP],
  ['find that deletes under a root, drive or home folder (name a folder under it instead: find ~/w ... works)', FIND_ROOT_DELETE],
  ['mkfs.', String.raw`\bmkfs\.`],
  ['dd of=/dev/', thenLater(LINES, String.raw`\bdd[ \t]+if=`, String.raw`\bof=/dev/`)], // was \bdd[ \t]+if=.*\bof=/dev/
  ['fork bomb', String.raw`:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`],
  ['chmod -R 777 /', String.raw`\bchmod[ \t]+-R[ \t]+777[ \t]+/`],
  // one command segment: "git mv a b && x > /dev/null" is fine (was \bmv[ \t][^;&|\n]*[ \t]/dev/null)
  ['mv to /dev/null', thenLater(SEGMENTS, String.raw`\bmv[ \t]`, String.raw`[ \t]/dev/null`)],
  // was \b(?:wget|curl)[ \t].*\|[ \t]*(?:sudo[ \t]+)?(?:ba)?sh\b
  ['pipe to shell', thenLater(LINES, String.raw`\b(?:wget|curl)[ \t]`, String.raw`\|[ \t]*(?:sudo[ \t]+)?(?:ba)?sh\b`)],
  // a power-off word as a command or argument, not inside a file name (graceful-shutdown.ts, shutdown.test.ts)
  // (a trailing dot is a file name unless it is .exe or .target: shutdown.exe, reboot.target)
  ['shutdown', String.raw`(?<![\w.-])shutdown(?![\w/-])(?!\.(?!(?:exe|target)\b))`],
  ['reboot', String.raw`(?<![\w.-])reboot(?![\w/-])(?!\.(?!(?:exe|target)\b))`],
  ['init 0/6', String.raw`\binit[ \t]+[06]\b`],
  ['format c:', String.raw`\bformat[ \t]+c:`],
  ['del c:', String.raw`\bdel[ \t]+/f[ \t]+/s[ \t]+/q[ \t]+c:`],
  // one segment only (was \bgit\b[^;&|\n]*\bpush\b(?=[^;&|\n]*(?:--force|[ \t]-[a-z]*f[a-z]*\b|\+\S*\b(?:main|master)\b))
  // (?=[^;&|\n]*\b(?:main|master)\b))
  ['git push --force main', FORCE_PUSH_MAIN],
  ['git reset --hard', thenLater(SEGMENTS, String.raw`\breset\b`, String.raw`--hard\b`)], // was \breset\b[^;&|\n]*--hard\b
  ['> /dev/sda', String.raw`>[ \t]*/dev/sd[a-z]`],
  ['--no-preserve-root', String.raw`--no-preserve-root`],
  ['drop database', String.raw`\bdrop[ \t\n]+database\b`],
  ['drop table', String.raw`\bdrop[ \t\n]+table\b`],
  // PowerShell and cmd (#4002)
  ['cmd del/rd /s on a drive root', inOneSegment(String.raw`(?<![\w.-])(?:del|erase|rd|rmdir)(?![\w.-])`, SLASH_S, DRIVE_ARG)],
  ['recursive delete of the temp root itself or everything in it (/tmp, /tmp/*, $TMPDIR, $env:TEMP: it holds every seat\'s relay state on this host; name the entries: /tmp/<prefix>*)',
    inOneSegmentNoFind(String.raw`(?<![\w.-])(?:remove-item|ri|rd|rmdir|del|erase|rm)(?:\.(?:exe|com|bat|cmd))?(?![\w.-])`, `(?:${RECURSE}|${SLASH_S})`, String.raw`[ \t,]["']?${TEMP_ROOT}["']?(?=[\s,)]|$)`)],
  ['recursive Remove-Item on a root, drive or home folder',
    inOneSegment(String.raw`(?<![\w.-])(?:remove-item|ri|rd|rmdir|del|erase|rm)(?:\.(?:exe|com|bat|cmd))?(?![\w.-])`, `(?:${RECURSE}|${SLASH_S})`, ROOT_ARG)],
  ['Stop-Computer', String.raw`(?<![\w-])stop-computer(?![\w-])`],
  ['Restart-Computer', String.raw`(?<![\w-])restart-computer(?![\w-])`],
  ['disk wipe (Format-Volume, Clear-Disk, Initialize-Disk, Remove-Partition)', String.raw`(?<![\w-])(?:format-volume|clear-disk|initialize-disk|remove-partition)(?![\w-])`],
  // was (?:Invoke-WebRequest|iwr|Invoke-RestMethod|irm|curl|wget)\b[^;&|\n]*\|[ \t]*(?:Invoke-Expression|iex)\b
  ['download piped to Invoke-Expression', DOWNLOAD_TO_IEX],
].map(([name, re]) => [name, typeof re === 'string' ? new RegExp(re, 'i') : re]);

// Returns the name of the matched pattern, or null when the command is fine.
export function check(command) {
  const text = stripMessages(String(command ?? ''));
  return PATTERNS.find(([, re]) => re.test(text))?.[0] ?? (killByName(text) ? KILL_BY_NAME : null);
}

// Kill by process name (#3809): a name stops every process that has it, other sessions' too. On 24 Nov one session's
// Get-Process node | Stop-Process killed the PC's job runner, its supervisor and every session's relay, twice.
// (pwsh 7.6 preview on the PC cannot load CIM, so its list and port commands run in Windows PowerShell or netstat)
const KILL_BY_NAME = `kill by process name: it stops every process with that name on this machine, other sessions' too (node: the board runner, supervisor and relays). A lookup by name (Get-Process node, pgrep, ps | grep, Win32_Process) feeding a stop counts too. Stop only yours, by PID: note it when you start the process (Start-Process -PassThru, or $! in bash), or list them with their command lines and pick yours (Git Bash: powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='node.exe'\\" | Format-List ProcessId, CommandLine"; in Windows PowerShell the inner command alone; from pwsh wrap it in powershell -NoProfile { ... }; Mac: pgrep -fl node), then stop it in the next command: Stop-Process -Id <pid> (Git Bash: taskkill //PID <pid>; Mac: kill <pid>). Or by the port it listens on: netstat -ano | findstr :<port> (the PID ends the LISTENING line), or on the Mac kill $(lsof -t -iTCP:<port> -sTCP:LISTEN); a port Docker publishes belongs to Docker: stop the container instead`;
// a command word as a name: no quotes, no path, lower case, no .exe (C:\Windows\System32\taskkill.exe is taskkill)
// (a leading ! too: herdr agent prompt w1 "!pkill node" runs pkill in that session)
// #6926: a backslash-newline that continues the line: one with an even run (none included) of backslashes before it, kept as $1.
// An escaped backslash before a line end (echo x \\<LF>) ends the line there, so the next line is a command of its own, not
// arguments of this one
const EOL_JOIN = /(?<!\\)((?:\\\\)*)\\\r?\n/g;
// Rules scan the same words repeatedly. Cache only these pure string conversions during one evaluation.
let nameCache, unquoteCache;
// #7267: one evaluate's caches of pure word conversions (cmdName, unquote) hold at most this many words: a script of 13 KB has some 3,000 distinct
// ones and the old cap of 256 made every later word a miss
const WORD_CACHE_MAX = 20000;
const cmdName = (raw) => {
  const cached = nameCache?.get(raw);
  if (cached !== undefined) return cached;
  const base = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
  const name = base.replace(/["']/g, '').toLowerCase().replace(/\.(?:exe|com|bat|cmd)$/, '').replace(/^!/, '');
  if (nameCache && nameCache.size < WORD_CACHE_MAX) nameCache.set(raw, name);
  return name;
};
const KILL_WORDS = new Set(['stop-process', 'spps', 'kill', 'taskkill', 'killall', 'pkill', 'remove-ciminstance', 'terminate',
  'get-process', 'gps', 'ps', 'pgrep', 'pidof', 'tasklist', 'win32_process', 'wmic', 'lsof']);
const OTHER_TOOL = new Set(['docker', 'podman', 'nerdctl', 'kubectl', 'compose', 'pm2']); // docker ps, docker kill
const PS_BEFORE = new Set(['sudo', '$', 'xargs', 'exec', 'command', 'nohup', 'time', 'env']); // ps as the command
const NOT_RUN = new Set(['which', 'man', 'type', 'whereis', 'where', 'get-command', 'gcm', 'get-help', 'help', 'tldr']); // which pkill
const ARGS = 64; // a command's arguments are read this far: one pass over the words, not one per word
// pkill / pgrep limited to this shell's processes: a pid file (-F) or a parent PID (-P $$). A pattern is not enough:
// pkill -f relay.ts matches every session's relay, and the killer's own shell holds the pattern too.
// (-P 1 is not narrow: detached processes, relays among them, have parent 1)
const parentOk = (p) => p === '$$' || (/^\d+$/.test(p ?? '') && p !== '1');
const narrow = (args) => args.some((a, k) => /^(?:-F|--pidfile)(?:=|$)/.test(a)
  || (/^(?:-P|--parent)$/.test(a) && parentOk(args[k + 1])) || parentOk(/^(?:-P|--parent=)(.+)$/.exec(a)?.[1]));
// options whose next word is their value, not a PID: PowerShell's common ones (-ea 0, -ErrorAction SilentlyContinue,
// -OutBuffer 1), -InputObject, kill -s 9 / -n 9, taskkill /S /U /P
const VALUE_OPT = /^(?:-(?:ea|ev|wa|wv|ov|ob|pv|iv|infa|proga|erroraction|errorvariable|warningaction|warningvariable|outvariable|outbuffer|pipelinevariable|informationaction|informationvariable|progressaction|inputobject|s|n)|(?:\/\/?|-)(?:s|u|p))$/i;
// a stop that names its PIDs (Stop-Process -Id 1234 -ErrorAction SilentlyContinue, -Id:1234, kill -s TERM 1234,
// taskkill /PID 1234 /F): option values skipped, every other word a PID or a switch, at least one PID
function literalPids(args) {
  let pids = 0;
  for (let k = 0; k < args.length; k++) {
    const x = args[k];
    if (/^-id:\d+(?:,\d*)*$/i.test(x)) pids++;
    else if (x === '@') continue; // -Id @(1234,5678)
    else if (VALUE_OPT.test(x)) k++;
    else if (/^(?:-|\/\/?[a-z])/i.test(x)) continue; // a switch: -Force, -9, /F
    else if (/^\d+(?:,\d*)*$/.test(x)) pids++;
    else return false;
  }
  return pids > 0;
}

// Fails closed like the patterns: a command word anywhere counts, and a quoted command (powershell "...", ssh host '...',
// "$(pgrep node)") is read as a command too. Blocks a kill that names the image (Stop-Process -Name, taskkill /IM or a
// filter other than PID eq, killall, pkill), and a by-name lookup feeding a stop that does not name its PIDs: the lookup
// earlier in the command (Get-Process node | Stop-Process, $p = Get-Process node; $p | Stop-Process) or inside the
// stop's arguments (kill $(pgrep node), Stop-Process -Id (Get-Process node).Id). A lookup after the stop is a check
// (kill $PID; ps aux | grep mock). Get-Process -Id and ps -p are not by-name lookups. text has had its messages
// stripped already (check).
function killByName(text) {
  const joined = text.replace(/`\r?\n/g, ' ').replace(EOL_JOIN, '$1 ').replace(/`/g, ' $ ');
  return scanKills(joined, { lookup: false, stop: false }, false);
}

// a single-clause ProcessId filter names one process: -Filter "ProcessId=1234", where processid=1234 (not "... OR ProcessId=1")
const oneProcess = (w) => w.some((x) => /^\s*processid\s*=\s*\S+\s*$/i.test(x))
  || (/\bprocessid\s*=\s*\d+\b/i.test(w.join(' ')) && !/\b(?:or|and)\b/i.test(w.join(' '))); // where ProcessId = 1234
// a segment for kills also ends at a brace: a stop's arguments never run into the next block (if/else, try/catch)
const KILL_SEGMENT = new RegExp(String.raw`(?:${QUOTED}|\\.|[^;&|\n{}"'\\])+`, 'g');
// cmd /c "taskkill" ..., bash -c, pwsh -Command: after a shell, the next word runs (grep -c "kill" is grep's)
const RUNS_NEXT = new Set(['c', 'k', '-c', '-command']);
const SHELLS = new Set(['cmd', 'bash', 'sh', 'zsh', 'pwsh', 'powershell']);
const TERMINATE_AFTER = new Set(['-methodname', '-name', 'call', '=', 'methodname']); // Invoke-CimMethod -Name Terminate, splats
// -InputObject and its abbreviations down to -Inp (-In is ambiguous), colon-bound too: -Inp (...), -InputObject:(...)
const INPUT_OBJECT = /^-inp(?:u(?:t(?:o(?:b(?:j(?:e(?:c(?:t)?)?)?)?)?)?)?)?:?$/;
// built-in cmdlets whose -InputObject only reads or shows it (Format-Table -InputObject (Get-Process node) after a stop
// is a check). Any other cmdlet's -InputObject after a stop fails closed: ForEach-Object, Where-Object, Start-Job and
// Measure-Command run a block on it ($sb = { $input | Stop-Process }; Start-Job -ScriptBlock $sb -InputObject (...)).
// Names, not wildcards: function Out-Kill { ... } is a user's. Several run a -Property / -GroupBy block or an @{e=...}
// calculated property, so readsInput also needs no $ word in the arguments and no { right after the segment.
const READS_INPUT = /^(?:format-(?:table|list|wide|custom)|f[tlwc]|out-(?:file|string|null|host|default|gridview|printer)|measure-object|measure|select-object|select|get-member|gm|sort-object|sort|group-object|group|convertto-(?:json|csv|xml|html)|export-(?:csv|clixml)|write-output|write|echo|write-host|tee-object|tee|compare-object|compare)$/;
// a segment after a block's closing brace that starts another branch, or a do loop's condition: its words are not that
// block's arguments (Stop-Process -Id $id; do { Start-Sleep 1 } while (Get-Process node))
const DEFINES = new Set(['function', 'filter', 'set-alias', 'new-alias', 'sal', 'nal']);
const BRANCH = new Set(['else', 'elseif', 'catch', 'finally', 'while', 'until']);

// a stop's arguments end at a redirection
const stopArgs = (rest) => { const cut = rest.findIndex((x) => /^\d*[<>&]/.test(x)); return cut >= 0 ? rest.slice(0, cut) : rest; };
const dryRun = (rest) => rest.some((x) => /^-whatif(?::\$true)?$/i.test(x));
// a stop's options that name the image: Stop-Process -Name, kill -n node (PowerShell's kill is Stop-Process; bash's kill
// -n takes a signal number), taskkill /IM or a filter other than PID eq <number>, $name or ${name}; kill -9 -1,
// kill -- -1: every process you own (kill -1 1234 is SIGHUP to 1234)
function namesImage(n, rest) {
  if ((n === 'stop-process' || n === 'spps') && rest.some((x) => /^-(?:n|processn)[a-z]*(?::|$)/i.test(x))) return true;
  if (n === 'kill' && rest.some((x, k) => /^-(?:name|processname)(?::|$)/i.test(x) || (/^-n[a-z]*$/i.test(x) && !/^\d+$/.test(rest[k + 1] ?? '')))) return true;
  if (n === 'taskkill' && rest.some((x, k) => /^(?:\/\/?|-)im$/i.test(x)
    || (/^(?:\/\/?|-)fi$/i.test(x) && !/^\s*pid\s+eq\s+(?:\d+|\$\w+|\$\{\w+\})\s*$/i.test(rest[k + 1] ?? '')))) return true;
  return n === 'kill' && rest.some((x, k) => k > 0 && x === '-1' && !/^-[sn]$/.test(rest[k - 1]));
}

// seen.lookup / seen.stop: a by-name lookup, or a stop, came earlier in the command; seen.splat: a Terminate named in a
// hashtable (@{ MethodName = 'Terminate'; Query = ... }), whose query can come after it; inArgs: this text is inside a
// stop's arguments
function killWords(seg) {
  const raw = seg.match(WORD) ?? [];
  const w = raw.map(unquote), name = raw.map(cmdName), actions = [];
  let fed = false;
  for (let i = 0; i < w.length; i++) {
    fed ||= i > 0 && (((w[i - 1] === '<' || w[i - 1] === '<<<') && (w[i - 2] === '<' || name[i - 2] === 'done'))
      || (name[i - 1] === 'done' && w[i].startsWith('<<<')));
    const n = name[i], shell = SHELLS.has(n), defines = DEFINES.has(n);
    const nested = /["']/.test(raw[i]) && /[\s;&|]/.test(w[i]);
    const term = /^(?:-(?:method)?name:|methodname=)terminate$/.test(n);
    const kill = KILL_WORDS.has(n) || /\.(?:kill|terminate|foreach)$/.test(n) || n.includes('getprocessesbyname');
    if (shell || defines || nested || term || kill) actions.push({ i, shell, defines, nested, term, kill, fed });
  }
  return { raw, w, name, actions };
}
function scanKills(text, seen, inArgs) {
  // the } that closes a ${...}, and whether the text before that ${ was a block's arguments or a stop's, and which stop
  // (they carry past the ${...})
  let dollarClose = -1, dollarAfter = false, lastAfter = false, dollarArgs = false, lastArgs = false;
  let dollarStop = null, lastStop = null;
  for (const m of text.matchAll(KILL_SEGMENT)) {
    const { raw, w, name, actions } = scriptPart(killWords, m[0]);
    let argsEnd = -1; // the last word of a stop's arguments in this segment
    let openStop = null; // the stop those arguments are for
    // once per segment, not once per word (#4002: per word, both re-read the whole segment: 200 KB took 7 to 16 s)
    let one; // oneProcess(w): the segment's ProcessId filter names one process
    const isOne = () => (one ??= oneProcess(w));
    // the segment's command, past an assignment ($r = Measure-Object ...), only reads its -InputObject
    let reads;
    const readsInput = () => (reads ??= (() => {
      const k = name.findIndex((x) => !x.startsWith('$') && x !== '=');
      return k >= 0 && !seen.defines && READS_INPUT.test(name[k]) && !w.slice(k + 1).some((x) => x.includes('$')) && text[m.index + m[0].length] !== '{';
    })());
    // right after a block's closing brace, not another branch: & { Stop-Process -Id $args } (Get-Process node).Id,
    // Invoke-Command { ... } -ArgumentList (...), ForEach-Object { ... } -InputObject (...). The } of a parameter
    // expansion is no block (echo "stopped ${pid}, left: $(pgrep -c node)"): after it, the text before its ${ decides
    // (& { Stop-Process -Id $ids } ${x} (Get-Process node).Id; & { Stop-Process -Id $ids; ${x}} (Get-Process node).Id)
    const afterDollar = text[m.index - 1] === '}' && m.index - 1 === dollarClose;
    const afterBlock = afterDollar ? dollarAfter : text[m.index - 1] === '}' && !BRANCH.has(name[0]);
    const inDollar = text[m.index - 1] === '{' && text[m.index - 2] === '$'; // this segment is the inside of ${...}
    if (inDollar) {
      dollarClose = text[m.index + m[0].length] === '}' ? m.index + m[0].length : -1;
      dollarAfter = lastAfter;
      dollarArgs = lastArgs;
      dollarStop = lastStop;
    }
    lastAfter = afterBlock;
    // a stop's arguments run on through a ${...} and past it (#4436): kill -9 ${MAIN_PID} $(pgrep -f relay),
    // Stop-Process -Id ${pid}, (Get-Process node).Id, kill ${x:-$(pgrep node)}. Only the single-segment ${name} counts
    // as closed (above); bash and PowerShell end a nested one differently, so any other } stays a block's close.
    const segArgs = inArgs || ((inDollar || afterDollar) && dollarArgs);
    const segStop = inDollar || afterDollar ? dollarStop : null;
    // ... its options too: taskkill //PID ${PID} //IM node.exe, Stop-Process -Id ${pid} -Name node, kill -s ${SIG} -1
    if (afterDollar && segStop) {
      const rest = stopArgs(['$', ...w.slice(0, ARGS)]);
      if (!dryRun(rest) && namesImage(segStop, rest)) return true;
    }
    let shell = false; // an earlier word of the segment is a shell: powershell -NoProfile -ExecutionPolicy Bypass -Command
    for (const action of actions) {
      const { i, fed } = action;
      const args = segArgs || i <= argsEnd;
      // a quoted here-string of a lookup is fed to the loop's earlier stop: done <<< "$(pgrep node)"
      if (action.nested && scanKills(stripMessages(w[i], true), seen, args || (fed && seen.stop))) return true;
      const n = name[i], prev = name[i - 1];
      // CIM/WMI Terminate, quoted or not: Invoke-CimMethod -MethodName "Terminate", -Name Terminate, @{ MethodName = 'Terminate' }
      // (-MethodName:Terminate too); its arguments, like any stop's, hold its source: -MethodName Terminate -Query "..."
      if ((n === 'terminate' && TERMINATE_AFTER.has(prev)) || action.term) {
        if (seen.lookup) return true;
        seen.stop = true;
        if ((prev === '=' && name[i - 2] === 'methodname') || n === 'methodname=terminate') seen.splat = true;
        argsEnd = Math.max(argsEnd, Math.min(w.length - 1, i + ARGS));
        continue;
      }
      // a quoted word is an argument (Select-String "kill"), unless it is the command: & 'taskkill' /IM node.exe, or
      // the word after a shell's -c / -Command / /c, with the shell's options between (cmd /d /c "taskkill" /IM node.exe)
      if (/^["']/.test(raw[i]) && i > 0 && !PS_BEFORE.has(prev) && !(RUNS_NEXT.has(prev) && shell)) { shell ||= action.shell; continue; }
      shell ||= action.shell;
      if (action.defines) seen.defines = true; // function Format-Table { ... }, Set-Alias ft Stop-Process
      if (!action.kill) continue;
      if (NOT_RUN.has(prev) || (prev === '-v' && name[i - 2] === 'command')) continue; // which pkill, command -v pkill
      const rest = stopArgs(w.slice(i + 1, i + 1 + ARGS));
      if (/^--(?:help|version)$/.test(rest[0] ?? '') || dryRun(rest)) continue;
      if (namesImage(n, rest)) return true;
      if (n === 'killall' || (n === 'pkill' && !narrow(rest))) return true;
      const byId = rest.some((x) => /^(?:-id|-p|--pid|-q)(?::|=|$)/i.test(x) || (n === 'ps' && /^-[a-zA-Z]*p\d*$/.test(x))); // ps -fp $PID
      const lookup = ((n === 'get-process' || n === 'gps' || (n === 'ps' && (prev === undefined || PS_BEFORE.has(prev)))) && !byId)
        || (n === 'pgrep' && !narrow(rest)) || n === 'pidof' || n === 'tasklist'
        || (n === 'win32_process' && !isOne()) || (n === 'wmic' && /^process$/i.test(rest[0] ?? '') && !isOne())
        || (n === 'lsof' && rest.some((x) => /^-c/.test(x))) // lsof -c node
        || n.includes('getprocessesbyname');
      // inside a stop's arguments, or fed to an earlier stop's input: xargs kill < <(pgrep node), done < <(pgrep node);
      // after the closing brace of a block that stops; the -InputObject of a cmdlet that may run a block on it
      // ($sb = { Stop-Process ... }; ForEach-Object $sb -InputObject (Get-Process node)), not of one that only reads it
      if (lookup) {
        if (args || (seen.stop && (fed || afterBlock || (INPUT_OBJECT.test(prev ?? '') && !readsInput())))) return true;
        if (seen.splat && n === 'win32_process') return true; // @{ MethodName = 'Terminate'; Query = "... Win32_Process ..." }
        seen.lookup = true;
      }
      const stop = ((n === 'stop-process' || n === 'spps' || n === 'taskkill' || n === 'remove-ciminstance'
        || (n === 'kill' && !OTHER_TOOL.has(prev))) && !literalPids(rest))
        || /\.(?:kill|terminate)$/.test(n)
        || (/\.foreach$/.test(n) && /^(?:kill|terminate)$/i.test(w[i + 1] ?? '')) // (Get-Process node).ForEach('Kill')
        || (n === 'wmic' && rest.some((x) => /^delete$/i.test(x)))
        // a pid file or parent the shell fills in: pkill -F <(pgrep node); its arguments run to the segment's end
        || (n === 'pkill' && w.slice(i + 1, i + 1 + ARGS).some((x) => x === '<' || (x.includes('$') && x !== '$$')));
      if (stop) {
        if (seen.lookup) return true;
        seen.stop = true;
        // to the window's end, past a redirection: kill 2>/dev/null $(pgrep node)
        argsEnd = Math.max(argsEnd, n === 'pkill' ? w.length : Math.min(w.length - 1, i + ARGS));
        openStop = n;
      }
    }
    const endsInArgs = argsEnd >= 0 && argsEnd >= w.length - 1; // the segment ends inside a stop's arguments
    lastArgs = segArgs || endsInArgs;
    lastStop = endsInArgs && openStop ? openStop : segStop;
  }
  return false;
}

// Protected branches (#3746): a squad session's pane carries CB_PROTECTED_BRANCHES (cb squad up), and a git push whose
// destination is one of them is blocked. Unset or empty: no check at all.
const GIT_OPT_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source']); // git -C <path> push
const PUSH_OPT_ARG = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']); // git push -o ci.skip ...
// a list entry with * is a glob: * is any run of characters, / included; the rest is literal; the whole name must match
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const globRe = (e) => new RegExp(`^${e.split('*').map(literal).join('.*')}$`);

// Shell-ish splitting, quote-aware: a quoted run (with \" inside "...") never ends a command or a word.
// Segments end at ; & | newline and at a brace outside quotes (#4002: a PowerShell script block { ... } is read on its
// own, so a push's arguments never run into the next block); words end at whitespace and ( ) { } outside quotes.
const SEGMENT = KILL_SEGMENT;
const WORD = new RegExp(String.raw`(?:${QUOTED}|\\.|[^\s(){}"'\\])+`, 'g');
// one layer of quoting off, as the shell does: "..." (\" \\ \$ \` inside unescaped), '...' as is, \x outside quotes.
// The regex is built once, and a word with no quote or backslash is returned as is (the replace would change nothing):
// every scan unquotes every word, so this is most of a scan's cost on a long command.
const UNQUOTE = new RegExp(String.raw`"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)`, 'g');
const unquote = (w) => {
  if (!/["'\\]/.test(w)) return w;
  const cached = unquoteCache?.get(w);
  if (cached !== undefined) return cached;
  const word = w.replace(UNQUOTE, (_all, dq, sq, esc) => (dq !== undefined ? dq.replace(/\\(["\\$`])/g, '$1') : sq ?? esc));
  if (unquoteCache && unquoteCache.size < WORD_CACHE_MAX) unquoteCache.set(w, word);
  return word;
};

// Which quoted words (holding a space or a separator) a scan reads as commands, one layer of quotes off.
// EVERY_QUOTED, for the dangerous and protected-branch scans and the role rules' main/master check: all of them (fail
// closed: echo "git push origin development" blocks). runnerArg, for the other role rules (#4002): only what a shell
// runs, so grep -rn "git push" docs and git log --grep "git commit" are text to a reviewer or a builder:
// - the argument of bash, sh, zsh or su -c; cmd /c or /k;
// - what script or flock -c (--command) takes, and any quoted text after watch, each in command position (#5116);
// - anything after pwsh or powershell (-c, -Command or a positional script), ssh, eval, xargs, iex or Invoke-Expression;
// - a herdr prompt starting with ! (it runs there);
// - any quoted text in a pipeline stage whose output goes on to a shell or iex (| sh, | sudo bash, | pwsh -, | cmd, | iex);
// - a double-quoted string the shell expands ("$(...)", `...`).
// Each is built once per segment (the earlier words' names become prefix flags, so a long segment stays linear) and
// answers for word i.
// (#6972: a man or apt option's value is a command whichever scan reads it, so every one of them can say where it starts)
const EVERY_QUOTED = (_raw, w, name) => {
  const every = () => true;
  let cut;
  every.cut = (i) => (cut ??= optionCutter(w, name))(i);
  return every;
};
// R2 round 4 (a DEBUG trap runs echo's text): no deny list of ways to change what echo does is complete, so the text reading
// needs a line that does nothing else. Every command at its top level (outside quotes and $( ), whose bodies run in a subshell
// and are read as commands anyway) is echo or printf, after shell words (do, then, !, ...) and bare assignments (h=$(...)); for
// is followed by its name and list. A backtick, a # outside double quotes, a ( or ) outside a $( ), or a quote left open ends the
// reading. One pass
const PRINT_PREFIX = /^(?:do|done|then|else|elif|if|fi|while|until|!|\{|\}|true|:|[A-Za-z_]\w*=\S*)$/;
function onlyPrints(text) {
  let bare = '';
  const stack = []; // '"' or '(' (a $( ) body)
  for (let i = 0; i < text.length; i++) {
    const c = text[i], top = stack.at(-1);
    if (c === '`' || (c === '#' && top !== '"')) return false;
    if (c === '\\') { bare += '__'; i++; continue; }
    if (top === '"') {
      if (c === '"') stack.pop();
      else if (c === '$' && text[i + 1] === '(') { stack.push('('); i++; bare += '_'; }
      bare += '_';
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return false;
      bare += '_'.repeat(end - i + 1);
      i = end;
    } else if (c === '"') { stack.push('"'); bare += '_'; }
    else if (c === '$' && text[i + 1] === '(') { stack.push('('); i++; bare += '__'; }
    else if (c === '(') { if (!top) return false; stack.push('('); bare += '_'; }
    else if (c === ')') { if (top !== '(') return false; stack.pop(); bare += '_'; }
    else bare += top ? '_' : c;
  }
  if (stack.length) return false;
  for (const seg of bare.split(/[;&|\n\r]+/)) {
    const words = seg.trim().split(/[ \t]+/).filter(Boolean);
    let k = 0;
    while (k < words.length && PRINT_PREFIX.test(words[k])) k++;
    if (k === words.length || words[k] === 'echo' || words[k] === 'printf' || words[k] === 'for') continue;
    return false;
  }
  return true;
}
// and a line that may make echo or printf something else (a function, an alias, enable -n with hash -p, a sourced file, an
// exported function) takes no text reading (R2 round 3): one bounded regex, fail closed
const REDEFINES_PRINT = /\b(?:alias|enable|hash|function|source|BASH_ALIASES|BASH_CMDS|BASH_FUNC\w*|(?:export|declare|typeset|local|readonly)[ \t]+-\w*f\w*)\b|(?:^|[\s;&|({])\.[ \t]|(?:echo|printf)[ \t]*\(/;
const SHELL_C = new Set(['bash', 'sh', 'zsh', 'su']);
const RUNS_REST = new Set(['ssh', 'eval', 'xargs', 'iex', 'invoke-expression', 'pwsh', 'powershell']);
const STRING_RUNNERS = new Set(['script', 'flock']); // -c and --command hand their string to a shell
const SCRIPT_NAMERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx']); // pnpm run watch is not watch
// script takes any prefix of --command (getopt), so each one is the option
const STRING_FLAG = /^(?:-[a-z]*c|--c(?:o|om|omm|omma|omman|ommand)?)$/;
const ATTACHED_STRING = /^(?:--c(?:o|om|omm|omma|omman|ommand)?=|-[a-z]*c(?=["']))/; // the option's string written on to it
// #5131: the same on the word with its quotes and backslashes taken out (script '-qcgit push x', -q'c''git push', -qcgit\ push,
// '--command=git push'): the first c of the cluster is the option, the rest is the string
const ATTACHED_UNQUOTED = /^(?:--c(?:o|om|omm|omma|omman|ommand)?=|-[a-z]*?c(?=[\s\S]))/;
const gluedLength = (raw, word) => (ATTACHED_STRING.exec(raw) ?? ATTACHED_UNQUOTED.exec(word))?.[0].length ?? 0;
// the same option as a word the shell has unquoted, with what is written on to it; and watch's options that take a value
const STRING_OPTION = /^(?:-[A-Za-bd-z]*c|--c(?:o|om|omm|omma|omman|ommand)?(?:=|$))([\s\S]*)$/;
const WATCH_OPT_ARG = /^(?:-[A-Za-z]*[nqs]|--interval|--equexit|--shotsdir)$/;
const PIPE_RUNNERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd', 'iex', 'invoke-expression']);
// #5131: bash, sh and zsh take the first word that is not an option after a -c as the command string: past option words (-x,
// +x, clusters), the argument of each o and O (-o posix, -coO a b, +o posix), -- and a lone -. A word holding an expansion
// ($e, ${e:+-v}, $(...)) before the string makes the string unknown: every later word is then read as the string, so the command
// is refused when any of them would be
const SHELL_PLAIN = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const SHELL_LONG_FLAGS = /^--(?:posix|norc|noprofile|login|verbose|restricted|noediting|debugger|help|version|dump-strings|dump-po-strings|no-rcfile|pretty-print)$/;
function shellStrings(w, name) {
  const at = new Array(w.length).fill(false);
  // c: a -c was seen; args: option values still to come (each o or O in a cluster takes its own word); end: -- or - was seen;
  // unknown: a word with an expansion ($ or a backtick, alone or glued into an option word, before or after the c) stood from the
  // shell's name on, so which word is the string cannot be told: every later word is
  let opt = null;
  for (let k = 0; k < w.length; k++) {
    if (opt) {
      const x = w[k];
      if (opt.unknown) at[k] = true;
      else if (/[$\x60]/.test(x)) { opt.unknown = true; at[k] = true; } // any word with an expansion, alone or inside an option word
      else if (opt.args > 0) opt.args--;
      else if (!opt.end && (x === '--' || x === '-')) opt.end = true;
      else if (!opt.end && /^[-+][A-Za-z]+$/.test(x)) {
        if (x[0] === '-' && x.includes('c')) opt.c = true;
        opt.args += (x.match(/[oO]/g) ?? []).length;
      } else if (!opt.end && x.startsWith('--') && SHELL_LONG_FLAGS.test(x)) { /* no value */ }
      else if (!opt.end && /^--(?:rcfile|init-file)$/.test(x)) opt.args++;
      else { if (opt.c) at[k] = true; opt = null; }
      if (opt && opt.end && opt.c && x !== '--' && x !== '-') { at[k] = true; opt = null; }
    }
    if (SHELL_PLAIN.has(name[k])) opt = { c: false, args: 0, end: false, unknown: false };
  }
  return at;
}
// #6972: options whose value the program runs as a command. man's pager and browser (-P, -H, -B, --pager, --html, --browser, any unambiguous
// prefix of a long one, the value glued on or in the next word), and apt's -o / --option Key=Value (APT::Update::Pre-Invoke::=cmd, DPkg::
// Pre-Invoke, Acquire::..::ProxyCommand: apt runs a value through sh -c, so every value is read as a command). A single-dash cluster
// ends at the option that takes the rest (-aP cmd, -qqo Key=cmd)
const MAN_OPT =/^-[A-Za-z]*[PHB]$|^--(?:pa|pag|page|pager|ht|htm|html|br|bro|brow|brows|browse|browser)$/;
const MAN_GLUED = /^(?:-[A-Za-z]*?[PHB]|--(?:pa|pag|page|pager|ht|htm|html|br|bro|brow|brows|browse|browser)=)(?=[\s\S])/;
const APT_NAMES = new Set(['apt', 'apt-get', 'apt-cache', 'apt-mark', 'apt-config', 'apt-file', 'aptitude']);
const APT_OPT = /^-[A-Za-z]*o$|^--option$/;
const APT_GLUED = /^(?:-[A-Za-z]*?o|--option=)(?=[\s\S])/;
const APT_KEY = /^[^=]*=/; // the Key= before an apt option's value
// where the command starts inside word i when it is the value of a man or apt option that runs one (the option written on to it, or
// the word after it), else -1
function optionCutter(w, name) {
  const man = [], apt = []; // man[k]: a word before k names man
  let m = false, a = false;
  for (const n of name) { man.push(m); apt.push(a); m ||= n === 'man'; a ||= APT_NAMES.has(n); }
  return (i) => {
    const x = w[i];
    if (man[i]) {
      const g = MAN_GLUED.exec(x);
      if (g) return g[0].length;
      if (i > 0 && man[i - 1] && MAN_OPT.test(w[i - 1])) return 0;
    }
    if (apt[i]) {
      const g = APT_GLUED.exec(x);
      if (g) return g[0].length + (APT_KEY.exec(x.slice(g[0].length))?.[0].length ?? 0);
      if (i > 0 && apt[i - 1] && APT_OPT.test(w[i - 1])) return APT_KEY.exec(x)?.[0].length ?? 0;
    }
    return -1;
  };
}
const PRINTERS = new Set(['echo', 'printf', 'write-host', 'write-output']);
// #6375 review: whether no $( ) and no backtick in the whole text can expand: each stands inside '...', read as bash and
// PowerShell both read it. Anything this plain scan cannot read for both shells answers false (read as on main): a backslash,
// $' or a # outside '...', a backtick, $( or ${ outside '...' (inside "${...}" bash opens a new "..." whose ' is literal:
// "${x:-"'$(y)'"}" runs y), a curly quote (PowerShell's quote too), a heredoc or here-string (<<, whose body quotes nothing),
// or a quote left open. One pass.
function substitutionsQuoted(text) {
  if (/[\u2018-\u201F]|<</.test(text)) return false;
  let single = false, double = false;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (single) { if (c === "'") single = false; continue; }
    if (c === '\\' || c === '`' || c === '#' || (c === '$' && /['({\s]/.test(text[k + 1] ?? ' '))) return false;
    if (c === '"') double = !double;
    else if (c === "'" && !double) {
      if (k && !/[\s;&|(=]/.test(text[k - 1])) return false;
      single = true;
    }
  }
  return !single && !double;
}
function runnerArg(raw, w, name, piped, quiet = false) {
  const stringAt = shellStrings(w, name);
  const seen = []; // seen[k]: which runners are among the names of words 0 .. k-1
  let s = { shellC: false, cmd: false, herdr: false, rest: false, string: false, watch: false };
  let lead = true, launched = false; // where a command may stand, as isCommandWord reads it, in one pass
  const prints = []; // prints[k]: word k is an argument of a command that only prints its words (#6375)
  let printer = false, head = null;
  const heads = []; // heads[k]: the command word k is an argument of, where the guard knows it (no launcher before it)
  for (const [k, n] of name.entries()) {
    seen.push(s);
    const placed = lead || launched;
    if (lead && !SHELL_KEYWORD.has(n) && !ASSIGNMENT.test(raw[k]) && raw[k] !== '!') { printer = PRINTERS.has(n) && !launched; head = launched ? null : n; }
    else if (launched) { printer = false; head = null; }
    prints.push(printer && !lead);
    heads.push(lead ? null : head);
    const bare = raw[k].includes('\\') ? cmdName(w[k]) : n; // bash drops the backslash of w\atch (a Windows path keeps n)
    if (placed && bare === 'trap') stringAt[k + (w[k + 1] === '--' ? 2 : 1)] = true;
    const runner = STRING_RUNNERS.has(n) || STRING_RUNNERS.has(bare), watch = n === 'watch' || bare === 'watch';
    s = { shellC: s.shellC || SHELL_C.has(n), cmd: s.cmd || n === 'cmd', herdr: s.herdr || n === 'herdr', rest: s.rest || RUNS_REST.has(n),
      string: s.string || (placed && runner), watch: s.watch || (placed && watch) };
    const launches = runner || watch || RUNS_REST_SHELL.has(n) || (LAUNCHERS.has(n) && !SCRIPT_NAMERS.has(n));
    launched ||= launches;
    // raw: cmdName takes the ! off, so SHELL_KEYWORD never sees a lone one (#4823)
    lead = /^[({`]$/.test(raw[k]) || (lead && (launches || raw[k] === '!' || SHELL_KEYWORD.has(n) || ASSIGNMENT.test(raw[k])));
  }
  let cut;
  const optionCut = (i) => (cut ??= optionCutter(w, name))(i);
  const onlyAssignments = raw.every((x) => ASSIGNMENT.test(x)); // M='text' alone; FOO='text' cmd hands the value to a program
  const isCommand = (i) => {
    if (piped) return true;
    const flag = (w[i - 1] ?? '').toLowerCase();
    const before = seen[Math.max(0, i - 1)]; // the words before the flag
    // 'code' (#4844): a shell's own command string, which runs for certain
    if (/^-(?:[a-z]*c[a-z]*|co|com|comm|comma|comman|command)$/.test(flag) && before.shellC) return 'code'; // #5131: -cv, -ce too
    if (stringAt[i]) return 'code'; // #5131: past the options that follow a -c
    if (/^\/\/?[ck]$/.test(flag) && before.cmd) return 'code';
    // 'shell' (#5116): a string handed to a shell that no walk of the whole command reads
    if ((STRING_FLAG.test(flag) && before.string) || (seen[i].string && gluedLength(raw[i], w[i]) > 0) || seen[i].watch || optionCut(i) >= 0) return 'shell';
    const runsAll = seen[i].rest || (/^["']!/.test(raw[i]) && seen[i].herdr);
    // " $ " is a backtick substitution (scanCommands). #6375: a string printed by echo or printf only expands: it runs its $( )
    // substitutions alone, so 'expands' tells scanCommands the text before the first is no command ("$r: $(gh ...)" holds no
    // program $r:). Never for a code string (python3 -c, node -e), a program the guard does not know, or a backtick, which the
    // reading here cannot pair: those are read whole, as before
    if (raw[i].includes('"') && /\$\(| \$ /.test(w[i]) && !runsAll) {
      if (expandsIn(raw[i], true) || expandsIn(raw[i], false)) return prints[i] && !/ \$ /.test(raw[i]) ? 'expands' : true;
      // only inside '...', which the shell keeps as written: a printer prints it, and code that can start no process keeps it as
      // text (python3 -c 'x="```"'). Any other program may hand it to a shell (os.system("git $(echo push) ...")): read whole
      // #7102: the value of an assignment alone (M='text') is data too: nothing runs it here, and where it is used is judged there
      return !(onlyAssignments || (quiet && (prints[i] || codeRunsNothing(heads[i], flag, w[i]))));
    }
    return runsAll;
  };
  isCommand.cut = optionCut;
  return isCommand;
}
// #6375: whether a $( or a backtick (" $ " by now) in a raw word stands where a shell expands it: not inside '...', which
// bash and PowerShell both keep as written (python3 -c 'x="```"+y'). Read once with \ as bash's escape and once without
// (PowerShell's): either reading that finds one says so. One pass each
function expandsIn(word, escapes) {
  let quote = '';
  for (let k = 0; k < word.length; k++) {
    const c = word[k];
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if (escapes && c === '\\') { k++; continue; }
    if (c === '"') quote = quote ? '' : '"';
    else if (c === "'" && !quote) quote = "'";
    else if ((c === '$' && word[k + 1] === '(') || (c === ' ' && word[k + 1] === '$' && word[k + 2] === ' ')) return true;
  }
  return false;
}
// #6375: a backtick pair with only blanks inside (`` in "```text") runs nothing and leaves no text, so it is dropped before
// backticks are read as substitutions. Pairs are taken as bash takes them: outside '...', from an opening backtick to the next one
// not after a \. One pass
function dropEmptyTicks(text) {
  if (!text.includes('``') && !/`\s+`/.test(text)) return text;
  let out = '', from = 0, quote = '';
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (quote === "'") { if (c === "'") quote = ''; continue; }
    if (c === '\\') { k++; continue; }
    if (c === '"') { quote = quote ? '' : '"'; continue; }
    if (c === "'" && !quote) { quote = "'"; continue; }
    if (c !== '`') continue;
    let end = k + 1;
    while (end < text.length && (text[end] !== '`' || text[end - 1] === '\\')) end++;
    if (end >= text.length) break;
    if (!/\S/.test(text.slice(k + 1, end))) { out += text.slice(from, k); from = end + 1; }
    k = end;
  }
  return out + text.slice(from);
}

// A segment with more than this many words naming the scanned command (git, gh, az) is blocked, not read: each one's
// arguments run to the segment's end, so reading them all costs (count x length), and a check that runs past the hook's
// timeout lets the command through. No hand-typed command comes near it; the block tells the agent to split it.
const MAX_COMMANDS_PER_SEGMENT = 16;

// A word's command name in a scan for names: cmdName of the raw word, which reads a backslash as a path separator, or,
// when that is none of them, of the unquoted word: bash drops a backslash before an ordinary letter, so g\it is git (#4729)
function scannedName(raw, names) {
  const name = cmdName(raw);
  if (names.has(name) || !raw.includes('\\')) return name;
  const escaped = cmdName(unquote(raw));
  return names.has(escaped) ? escaped : name;
}

// #4836: PowerShell writes `. to end a variable's name before a dot ("$name`.txt"). Read as a substitution, that backtick
// cut a redirect's file name into two filled words, "a command and its first argument". Only a whole double-quoted word
// right after a > is spared: path text, one variable, `. and path text. SHELL_PARTS takes escapes and quoted strings in
// order, so a > inside another string starts no match
const SHELL_PARTS = new RegExp(String.raw`\\.|(>[ \t]*)?(${QUOTED})`, 'g');
const DOT_TARGET = /^"[\w.:\\/-]*\$(?:env:)?\w+`\.[\w.-]*"$/;
const TARGET_END = /^(?:[\s;|&)]|$)/;
// #7187: the substitutions ($( ), backtick pairs) of a word that has a double-quoted string in it, whole or a part (a"..", --x="..", "a"'b'".."),
// read from the word as written: a single quote in a string is a plain character, so '$(gh pr merge 5)' inside "..." is run by the shell, while the same text read one layer deeper
// as a command line takes the apostrophes for quotes. One pass; a body is followed by counting parentheses past quotes, strings and backticks
// (to DQ_DEPTH levels, then the rest of the word is one body: fail closed). Only a word that holds an apostrophe and a substitution is read
const DQ_DEPTH = 32;
const backtickEnd = (t, k) => { for (k++; k < t.length; k++) { if (t[k] === '\\') k++; else if (t[k] === '`') return k + 1; } return t.length; };
function dqEnd(t, k, depth) {
  for (; k < t.length; k++) {
    if (t[k] === '\\') k++;
    else if (t[k] === '"') return k + 1;
    else if (t[k] === '`') k = backtickEnd(t, k) - 1;
    else if (t[k] === '$' && t[k + 1] === '(') k = substEnd(t, k + 2, depth + 1) - 1;
  }
  return t.length;
}
function substEnd(t, k, depth) {
  if (depth > DQ_DEPTH) return t.length;
  for (let open = 1; k < t.length; k++) {
    const c = t[k];
    if (c === '\\') k++;
    else if (c === "'") { const e = t.indexOf("'", k + 1); if (e < 0) return t.length; k = e; }
    else if (c === '"') k = dqEnd(t, k + 1, depth) - 1;
    else if (c === '`') k = backtickEnd(t, k) - 1;
    else if (c === '(') open++;
    else if (c === ')' && --open === 0) return k + 1;
  }
  return t.length;
}
function dqSubstitutions(raw, value) {
  return !value.includes("'") || !/\$\(| \$ /.test(value) || !raw.includes('"') ? null : wordSubstitutions(raw);
}
function wordSubstitutions(raw) {
  // one walk over the word's quote state (the part of a word that is a double-quoted string too, a--x="..", "a"'b'"c"): a single-quoted part
  // is skipped whole, a substitution outside it is collected, in a string or not
  const spans = [];
  for (let k = 0, dq = false; k < raw.length; k++) {
    const c = raw[k];
    if (c === '\\') k++;
    else if (c === '"') dq = !dq;
    else if (c === "'" && !dq) { const e = raw.indexOf("'", k + 1); if (e < 0) break; k = e; }
    // scanCommands has turned every backtick into " $ " by now: a pair of them is one backtick substitution
    else if (c === ' ' && raw.startsWith(' $ ', k)) { const e = raw.indexOf(' $ ', k + 3); spans.push(`$(${raw.slice(k + 3, e < 0 ? raw.length : e)})`); if (e < 0) break; k = e + 2; }
    else if (c === '$' && raw[k + 1] === '(') { const e = substEnd(raw, k + 2, 1); spans.push(raw.slice(k, e)); k = e - 1; }
  }
  return spans.length ? spans.join('\n') : null;
}
// #7196: word i of a segment is NAME="..." in a statement of assignments alone, no other word of the command text names NAME (the text is
// message-stripped: --body "$M" is gone from it) and no set -a / allexport exports it, so nothing can run the string's text as code
const ASSIGN_NAME = /^([A-Za-z_]\w*)=/;
// (the one use it may have: "$NAME" or "${NAME}" as the quoted argument of a message command (MESSAGE_ARG), which only posts it)
// R1 on PR 699: it must be used at least once so (a variable no message command reads keeps the old reading), the text holds no ${! or $! (a prefix
// listing reaches a variable without its name), and the name is none a program runs as code when it is already exported (GIT_EDITOR, PAGER,
// LESSOPEN, BASH_ENV ...: the guard cannot see the environment, so the names it knows are refused whole)
const RUNS_AS_CODE = /^(?:GIT_|BASH|LESS|SHELL$|ENV$|PAGER|MANPAGER|EDITOR|VISUAL|BROWSER|PROMPT_|PS[0-4]$|IFS$|PATH$|HOME$|SSH_|LD_|DYLD_|PYTHON|NODE_|PERL|RUBY|ZDOTDIR$|XDG_|TERM|MAIL|CDPATH$|FCEDIT$|HISTFILE|TMOUT$|FUNCNEST$|COMP|PROMPT)/i;
// A string printed by echo (kind 'expands') is text alone only where the output goes to the terminal: no redirect or pipe, no function (its output
// can be captured and run), no process substitution anywhere in the command, and not inside a nested read, where it may be captured
// (printf -v stores the string in a variable instead: PROMPT_COMMAND and the like run it)
const printsToTerminal = (text) => !/[>|]|\(\s*\)|\bfunction\b|\bcoproc\b|<\(|printf[^;\n|&]{0,256}[ \t]-v/.test(text);
// (uses of the name are read in the command as typed (cmd): the stripped text drops a "$M" argument when its output is piped on)
const storedText = (raw, i, text, cmd) => {
  const name = ASSIGN_NAME.exec(raw[i])?.[1];
  // (each assignment reads the text once: a long command is read whole, as before, so the work stays linear)
  if (name === undefined || RUNS_AS_CODE.test(name) || text.length > 16384 || /\$\{?!/.test(cmd) || !raw.every((x) => ASSIGN_NAME.test(x)) ||
    /\bset[ \t]+-\w*a\b|allexport/.test(text)) return false;
  // a command that could run its standard input, or a file, may be fed the text by a message command that prints it (#6276): read whole
  if (COULD_RUN_STDIN.test(text.replace(raw[i], '').replace(/["'\\`]/g, ''))) return false;
  const rest = cmd.replace(raw[i], '');
  let used = false;
  for (const m of rest.matchAll(new RegExp(String.raw`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'g'))) {
    used = true;
    const open = rest[m.index - 1] === '$' ? m.index - 1 : rest[m.index - 1] === '{' && rest[m.index - 2] === '$' ? m.index - 2 : -1;
    const end = m.index + name.length; // after the name: "}" then the quote for ${NAME}, the quote for $NAME
    if (open < 1 || rest[open - 1] !== '"' || (rest[open + 1] === '{' ? rest.slice(end, end + 2) !== '}"' : rest[end] !== '"')) return false;
    const head = rest.slice(0, open);
    if (!MESSAGE_ARG.test(head.slice(head.lastIndexOf('\n') + 1))) return false;
  }
  return used;
};
const dotTargets = (text) => (!text.includes('`.') ? text : text.replace(SHELL_PARTS, (all, redirect, quoted, at, whole) =>
  (redirect && DOT_TARGET.test(quoted) && TARGET_END.test(whole.charAt(at + all.length)) ? redirect + quoted.replace('`', '') : all)));

// Calls fn(w, i) for every word i whose command name (cmdName of the raw word: C:\...\git.exe, GIT.EXE, !git) is in
// names; returns its first non-null. Message text is ignored (stripMessages); a line continuation joins its lines (bash
// \ and PowerShell `, #4002); a backtick substitution counts as $ (and its inner command stays a command); a quoted
// command (bash -c "...", ssh host '...') is read as a command too when quoted says so. Throws past
// MAX_COMMANDS_PER_SEGMENT (evaluate turns that into a block). isHit(w, name, i) says whether word i is one: by its name,
// unless the caller reads more words as the command (gitOrFilled, #4815). nested: cmd is the inside of a quoted word.
const byName = (names) => (_w, name, i) => names.has(name[i]);
// fed (#6353): the string is the inside of a word whose command's output goes to a shell (eval '..' | sh, { bash -c '..'; } | sh), so
// what it prints runs: its quoted words are read as code, as they are where a message command stands bare before the pipe
const COULD_RUN_STDIN = /sh|ksh|zsh|pwsh|powershell|cmd|iex|invoke-expression|script|source|(?:^|[\s;&|(){}])\.(?=\s|$)/i;
let lastSegments, scriptGitSegments;
let scriptParts;
function scriptPart(read, text) {
  if (!scriptText || !scriptParts || text.length > 2048) return read(text);
  let cache = scriptParts.get(read);
  if (!cache) { cache = new Map(); scriptParts.set(read, cache); }
  const cached = cache.get(text);
  if (cached !== undefined) return cached;
  const result = read(text);
  if (cache.size < 1024) cache.set(text, result);
  return result;
}
function scanCommands(cmd, names, fn, quoted = EVERY_QUOTED, isHit = byName(names), nested = false, fed = false, checkedSegments, hitCache) {
  const typed = dropEmptyTicks(dotTargets(stripMessages(String(cmd ?? ''), nested)));
  // Only runnerArg's double-quoted operand check uses quiet. Read before backticks become $.
  const quiet = quoted === runnerArg && typed.includes('"') && substitutionsQuoted(typed);
  const text = typed.replace(EOL_JOIN, '$1 ').replace(/`\r?\n/g, ' ').replace(/`/g, ' $ ');
  // #6937: after PowerShell's --% a quote opens nothing, so the lines after it are statements of their own: a text with the word is cut at every
  // ; & | and newline, quotes or not, as the flat reading of the fresh-environment rules does
  const matches = lastSegments?.text === text ? lastSegments.matches : [...text.matchAll(STOP_WORD.test(text) ? STOP_SEGMENTS : SEGMENT)];
  if (nameCache && text.length >= 4096) lastSegments = { text, matches };
  const shared = scriptText && names === GIT && scriptGitSegments;
  const parsed = shared || new Map();
  // The direct push scan always follows every quoted argument, independent of its neighbours.
  let terminal; // printsToTerminal(text), read once per scan, not once per word
  const active = checkedSegments ? matches.filter((m) => !checkedSegments.has(m[0])) : matches;
  const segs = active.map((m) => {
    const cached = parsed.get(m[0]);
    if (cached) return cached;
    const raw = m[0].match(WORD) ?? [], grouped = new Set();
    // #6928: a word right after a ( is (the start of) a PowerShell expression, whose value the shell passes: the words drop the ( so it
    // is marked here, in one pass (only the blanks between a word and the ( before it are read again), when the segment has a (
    if (m[0].includes('(')) {
      let n = 0;
      for (const x of m[0].matchAll(WORD)) {
        let b = x.index - 1;
        while (b >= 0 && (m[0][b] === ' ' || m[0][b] === '\t')) b--;
        if (m[0][b] === '(') grouped.add(n);
        n++;
      }
    }
    const plain = raw.map(unquote);
    const quotes = [];
    for (let i = 0; i < raw.length; i++) if (/["'\\]/.test(raw[i]) && /[\s;&|]/.test(plain[i])) quotes.push(i);
    const segment = { raw, plain, quotes, grouped, name: raw.map((x) => scannedName(x, names)) };
    if (shared ? m[0].length <= 2048 && parsed.size < 1024 : parsed.size < 128) parsed.set(m[0], segment);
    return segment;
  });
  // #6353 round 2: every statement before a stage that a shell runs on a pipe is fed to it, whatever group, loop or branch holds it
  // ({ eval '..';} | sh, if .. fi | sh, a CRLF), so no spelling of a closer decides it; the same reading the bare message command gets
  // (only when some word could be a shell, script or source: stdinFed reads every segment again, and scanCommands runs once per rule, so
  // a long command with no shell in it must not pay for it, #6353 round 3. The test is on the text with quotes and backslashes off, a
  // superset of every spelling cmdName and handedOn read: it can only say yes too often)
  const feeds = quoted !== EVERY_QUOTED && (text.includes('|') || text.includes('<<<')) && COULD_RUN_STDIN.test(text.replace(/["'\\`]/g, '')) ? stdinFed(text, matches) : () => false;
  // piped[k]: segment k's output goes on, through | or |& (not ||), to a stage a shell or iex runs.
  // into[k]: what is piped into segment k reaches one: ANY word of k names one (so env bash, command bash, sudo -u x bash,
  // exec, nohup and xargs bash -c all count, with no wrapper list; one pass over the words), or k is blank and a newline carries the pipeline on
  // (a pipe may end a line; a CRLF or trailing blanks leave a blank segment). An & right after > or < is a redirection
  // (2>&1), not a new command, so the segment before it shares the next one's flag.
  const piped = segs.map(() => false);
  const into = segs.map(() => false);
  for (let k = quoted === EVERY_QUOTED ? -1 : segs.length - 1; k >= 0; k--) {
    const m = matches[k];
    const gap = k + 1 < segs.length ? text.slice(m.index + m[0].length, matches[k + 1].index) : null;
    into[k] = segs[k].name.some((n) => PIPE_RUNNERS.has(n)) || (segs[k].raw.length === 0 && /^\n+$/.test(gap ?? '') && into[k + 1]) ||
      // a brace ends a segment, not the stage: xargs -I{} bash -c {}
      (/^[{}]+$/.test(gap ?? '') && into[k + 1]);
    if (gap === null) continue;
    if (/^\|&?\n*$/.test(gap)) piped[k] = into[k + 1] || piped[k + 1];
    else if (gap === '&' && /[<>]$/.test(m[0])) piped[k] = piped[k + 1];
  }
  let printLine, redefines; // #6927: asked of the whole text once a call, not once a word (linear)
  const misses = [new Set(), new Set()];
  for (const [k, segment] of segs.entries()) {
    if (checkedSegments?.has(active[k][0])) continue;
    const { raw, plain, quotes, name, grouped } = segment;
    let found = hitCache?.get(segment);
    if (found?.length === 0 && !quotes.length) continue;
    const w = plain.slice();
    if (grouped.size) w.grouped = grouped; // #6928 (only then: most segments have none)
    w.raw = raw; // #6972: the words as written, where a backslash is a path separator and unquote has dropped it
    if (!found) {
      found = [];
      for (let i = 0; i < w.length; i++) if (isHit(w, name, i)) found.push(i);
      if (found.length > MAX_COMMANDS_PER_SEGMENT) {
        throw new Error(`${found.length} ${[...names].join('/')} commands in one command segment are more than the guard reads (${MAX_COMMANDS_PER_SEGMENT}): split the command`);
      }
      hitCache?.set(segment, found);
    }
    let isCommand;
    for (const i of quotes) {
      // #7187: the substitutions of a double-quoted word, whatever apostrophes stand around them, are code the shell runs
      const subs = dqSubstitutions(raw[i], w[i]);
      if (subs) {
        const hit = scanCommands(subs, names, fn, quoted, isHit, true, piped[k] || fed || feeds(k));
        if (hit) return hit;
      }
      isCommand ??= quoted(raw, w, name, piped[k] || fed || feeds(k), quiet);
      const kind = isCommand(i);
      if (kind) {
        // (the string glued to its flag, script -qc'git push', is what runs: not the flag with it)
        // (#6972: a man or apt option's value is cut at its own start, past the option and apt's Key=)
        const cut = isCommand.cut?.(i) ?? -1;
        let runs = w[i].slice(cut >= 0 ? cut : gluedLength(raw[i], w[i]));
        // #6927: a whole double-quoted word that only expands, on a line that only prints (onlyPrints: no trap, function, alias or
        // other command beside the echo or printf), with no redirect, backslash or backtick: its substitutions alone are read, each
        // as a ( ) group, so a $ before them is no filled word ("$p $h | $(head -1 f)"). substitutionsOf: null when they cannot be
        // told apart; then the reading below
        const parts = kind === 'expands' && /^"(?:\\[\s\S]|[^"\\])*"$/.test(raw[i]) && !/[\\\x60]/.test(raw[i]) && !w[i].includes(' $ ')
          && (printLine ??= !/[<>]/.test(cmd) && !REDEFINES_PRINT.test(cmd) && onlyPrints(cmd)) // once a call: linear
          && !w.some((x) => /^-\w*v/.test(x)) // (printf -v stores the text)
          ? substitutionsOf(raw[i]) : null;
        if (parts !== null) runs = parts.slice(1, -1).replace(/\$\(/g, '(').replace(/\x60([^\x60]*)\x60/g, '($1)');
        // #6375: an argument that only expands ('expands') runs its substitutions alone: the text before the first is cut and a plain
        // word _ stands in its place, so the substitution keeps its place as an argument ("$r: $(gh ...)" holds no program $r:).
        // A word glued to the substitution ("$name`.txt", "$p-$(x)") stays, so the cut is at the start of that word. A string
        // that starts its segment is the command word itself: read whole, as before. (#6927: not on a line that may redefine echo
        // or printf: there the whole word is read)
        let at = parts === null && kind === 'expands' && i > 0 && !(redefines ??= REDEFINES_PRINT.test(cmd)) ? runs.search(/\$\(| \$ /) : -1;
        if (at > 0 && /\S/.test(runs[at - 1])) at = Math.max(runs.lastIndexOf(' ', at - 1), runs.lastIndexOf('\t', at - 1)) + 1;
        if (at > 0) runs = `_ ${runs.slice(at)}`;
        // #7196: the text around a substitution is no command line: a string that is only printed, or one stored by a statement of assignments
        // alone to a variable the rest of the command never names (so its text is no message's argument that stripMessages left, no
        // command, no export, no child's environment), is read for its substitutions alone (the same walk as #7187's, from the word as written)
        // (not in a nested read: there the output of a print can be captured, and a variable can leave an eval)
        if (!nested && (kind === 'expands' ? (terminal ??= printsToTerminal(text) && !REDEFINES_PRINT.test(cmd) && onlyPrints(String(cmd))) : kind === true && storedText(raw, i, text, String(cmd)))) runs = wordSubstitutions(raw[i]) ?? runs;
        const innerFed = piped[k] || fed || feeds(k);
        // The same quoted script in this scan has the same words. Reuse only a walk that never called the rule.
        const missed = misses[innerFed ? 1 : 0];
        if (missed.has(runs)) continue;
        let matched = false;
        const inner = scanCommands(runs, names, (words, index) => {
          matched = true;
          return fn(words, index);
        }, quoted, isHit, true, innerFed, undefined, hitCache);
        if (inner) return inner;
        if (!matched && missed.size < 64) missed.add(runs);
      }
    }
    // the segment as written, for a rule that must see what the words drop (#6635: a ( before a word)
    w.seg = active[k][0];
    for (const i of found) {
      const hit = fn(w, i, raw);
      if (hit) return hit;
    }
    if (checkedSegments && active[k][0].length <= 2048 && checkedSegments.size < 1024) checkedSegments.add(active[k][0]);
  }
  return null;
}
const GIT = new Set(['git']);
// The exec path (#5251, the lead's ruling): the helpers and the plumbing live in the folder git --exec-path names, and a variable, a
// listing, a glob, a join or a quote can spell any of them, so nothing is read for where a program starts, and git's own reading of
// the flag (any word that starts with --exec-path is the flag) is not followed either.
// (1) a word ANYWHERE that starts with --exec (any case), read after dropping quotes, backslashes, ${...}, $(...), backticks and braces,
//     refuses the command for every role, unless the whole command is the plain print (git --exec-path alone, with global options or an
//     output redirect). --exec-path=<dir> is not exempt. A word that only holds it later (-S--exec-path, a quoted message) is no hit.
// (2) any word that names a git-core or libexec/git folder (either slash, any case) refuses the command, wherever it sits, an
//     assignment's value included. A search pattern (grep, egrep, fgrep, rg, git grep) and a quoted cb message are data (#7014):
//     the name there is not a program. A file operand, an echo, an assignment or ls of the folder still is.
// (3) a path whose last part starts with git- and holds a variable, a backtick or a glob refuses (git-r*te-https, git-$n-pack).
// The accepted cost, named in the PR body: echo, cb log or man text with a word that starts --exec, git grep -- --exec-path, and ls or
// reading of git-core. Each test is over one word, or over the text once: linear
// the text with what a word's spelling can hide taken out, so --exec-pa${e}th, --exec-{path,}, --exec-pa$('th') and --exec-pat`h` read
// as the words they can be
function plainWords(command) {
  let text = command.replace(EOL_JOIN, '$1').replace(/\$\{IFS\}|\$IFS(?!\w)/g, ' '); // ($IFS is a blank)
  // expansions and backticks come out whole (innermost first, a bounded number of times), then quotes, backslashes and braces
  for (let pass = 0; pass < 4 && /\$\(|\$\{|`/.test(text); pass++) {
    text = text.replace(/\$\([^()]*\)|\$\{[^{}]*\}|`[^`]*`/g, '');
  }
  // (a backtick left over, with no partner, is dropped too: pwsh --e`xec-path)
  return text.replace(/["'\\{},`]/g, '').split(/[\s;&|()<>]+/);
}
// the same words with the expansion markers taken out and what they hold kept (the words inside $(git --exec-path) are read too)
function plainWordsKept(command) {
  return command.replace(EOL_JOIN, '$1').replace(/\$\{IFS\}|\$IFS(?!\w)/g, ' ').replace(/\$[({]|[`)}]/g, ' ').replace(/["'\\{},]/g, '').split(/[\s;&|()<>]+/);
}
// a third reading (round eight): ${...} dropped whole, then the marks of $( ) and backticks, quotes, backslashes, braces and commas REMOVED, not
// blanked, so a flag spelled inside a substitution (p=$(git -{-,}exec-path), $(git --ex${e}ec-path), pwsh git --e`xec-pat`h) reads as one word
// (round nine) over k = 0..3: the innermost $( ), ${ } and backtick pair dropped k times first (an empty substitution inside an outer one:
// p=$(git --e$(true)xec-path), --e$(:;)xec-path, pwsh $(git --e$(@())xec-path)), then the marks removed. Four readings, each linear
const GONE_INNER = /\$\((?:[^()$`]|\$(?![({])|\([^()]*\))*\)|\$\{[^{}]*\}|`[^`]*`/g;
function plainWordsGone(command) {
  let text = command.replace(EOL_JOIN, '$1').replace(/\$\{IFS\}|\$IFS(?!\w)/g, ' ');
  const words = [];
  for (let k = 0; k < 4; k++) {
    words.push(...text.replace(/\$\(|[)(`"'\\{},]/g, (m) => (m === '(' ? ' ' : '')).split(/[\s;&|<>]+/));
    const next = text.replace(GONE_INNER, '');
    if (next === text) break;
    text = next;
  }
  return words;
}
// the whole command is git, global options (-c and -C take a value) and --exec-path, then at most an output redirect
function isExecPathPrint(plain) {
  const words = plain.trim().split(/\s+/);
  if (!/^git(?:\.exe)?$/i.test(words[0] ?? '')) return false;
  let i = 1;
  while (i < words.length && words[i].toLowerCase() !== '--exec-path') {
    if (!/^-/.test(words[i])) return false;
    i += words[i] === '-c' || words[i] === '-C' ? 2 : 1;
  }
  if (i >= words.length) return false;
  const rest = words.slice(i + 1);
  return rest.length === 0 || (rest.length === 1 && /^[12]?>>?\S+$|^2>&1$/.test(rest[0])) || (rest.length === 2 && /^[12]?>>?$/.test(rest[0]));
}
const PLUMBING_NAME = /git-(?:remote-|receive-pack|http-push|send-pack|daemon|svn|lfs)|remote-(?:https?|ftps?|ext|fd)|(?:receive|send)-pack|http-push/i;
// #7014: a search tool's pattern is data. Only a pattern we can see is dropped; a pattern the shell fills in, a file operand
// and an option we do not know stay, so a program path there is still refused. One pass over the words.
const SEARCH_TOOL = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const GREP_FLAG = new Set('EFGPivwxnHhrRlLcoqszaIVZUby');
const GREP_ARG = new Set('efmABCDd');
const RG_FLAG = new Set('ivnHhlcoqszaIFNLSwxSuz.');
const RG_ARG = new Set('efgtTMmABCdr');
const GIT_GREP_FLAG = new Set('EFivwxnHhrRlLcoqszaIPG');
const GIT_GREP_ARG = new Set('efABCO');
const GIT_LONG_FLAG = new Set(['--no-pager', '--paginate', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--version', '--help']);
const GIT_LONG_ARG = new Set(['--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--exec-path', '--super-prefix', '--list-cmds']);
const SEARCH_LONG_ARG = new Set(['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--include', '--exclude', '--exclude-dir', '--exclude-from', '--label', '--binary-files', '--devices', '--directories', '--group-separator', '--color', '--colour', '--glob', '--iglob', '--type', '--type-not', '--max-columns', '--max-depth', '--replace', '--encoding', '--threads', '--open-files-in-pager']);
const SEARCH_LONG_FLAG = new Set(['--ignore-case', '--invert-match', '--word-regexp', '--line-regexp', '--fixed-strings', '--basic-regexp', '--extended-regexp', '--perl-regexp', '--line-number', '--with-filename', '--no-filename', '--recursive', '--files-with-matches', '--files-without-match', '--count', '--only-matching', '--quiet', '--silent', '--no-messages', '--null', '--text', '--binary', '--heading', '--no-heading', '--smart-case', '--case-sensitive', '--column', '--hidden', '--no-ignore', '--follow', '--json', '--vimgrep', '--pcre2', '--multiline', '--version', '--help', '--passthru', '--stats', '--files', '--untracked', '--cached', '--no-index', '--full-name', '--null']);
const BARE_WORDS = (text) => text.replace(EOL_JOIN, '$1').replace(/["']/g, '').split(/[\s;&|()]+/);
// a pattern whose text cannot run: a single-quoted word, or one with no $ ` or (
const patternIsData = (raw) => raw.startsWith("'") ? raw.endsWith("'") && raw.indexOf("'", 1) === raw.length - 1
  : raw.startsWith('"') ? raw.endsWith('"') && !/[$`\\]/.test(raw.slice(1, -1))
  : !/[$`(]/.test(raw);
function commandWords(text) {
  const words = [];
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === ';' || c === '\n' || c === '(' || c === ')' || c === '|' || c === '&') {
      let end = i + 1;
      if ((c === '|' && text[end] === '|') || (c === '&' && text[end] === '&')) end++;
      words.push({ sep: true, at: i, end });
      i = end;
      continue;
    }
    const at = i;
    if (c === "'") { const end = text.indexOf("'", i + 1); i = end < 0 ? text.length : end + 1; }
    else if (c === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue; }
        if (text[i] === '"') { i++; break; }
        i++;
      }
    } else while (i < text.length && !/[\s;&|\n()'"]/.test(text[i])) i++;
    words.push({ sep: false, at, end: i, raw: text.slice(at, i) });
  }
  return words;
}
function gitGrepAt(words, i) {
  for (let j = i + 1; j < words.length && !words[j].sep; j++) {
    const bare = unquote(words[j].raw);
    if (bare === '--') continue;
    if (bare.startsWith('-')) {
      const eq = bare.indexOf('='), long = bare.startsWith('--') ? bare.slice(0, eq < 0 ? undefined : eq) : null;
      if (long) {
        if (!GIT_LONG_FLAG.has(long) && !GIT_LONG_ARG.has(long)) return -1;
        if (GIT_LONG_ARG.has(long) && eq < 0) j++;
      } else if (GIT_OPT_ARG.has(bare)) j++;
      else if (!/^-[A-Za-z]+$/.test(bare)) return -1;
      continue;
    }
    return bare === 'grep' ? j : -1;
  }
  return -1;
}
// spans of pattern words to drop (null: an option this reading does not know, so blank nothing), and the first word
// not read. The caller continues there, so a segment is walked once (#7014 review)
function searchPatterns(words, j, flagL, argL) {
  const spans = [];
  let positional = true;
  for (; j < words.length && !words[j].sep; j++) {
    const w = words[j], bare = unquote(w.raw);
    if (bare === '--') continue;
    if (bare.startsWith('-') && bare !== '-') {
      if (bare.startsWith('--')) {
        const eq = bare.indexOf('='), name = eq < 0 ? bare : bare.slice(0, eq);
        if (name === '--regexp' && eq >= 0) { if (patternIsData(bare.slice(eq + 1))) spans.push(w); positional = false; continue; }
        if (!SEARCH_LONG_FLAG.has(name) && !SEARCH_LONG_ARG.has(name)) return { spans: null, at: j };
        if (SEARCH_LONG_ARG.has(name) && eq < 0) {
          j++;
          if (j >= words.length || words[j].sep) break;
          if (name === '--regexp' && patternIsData(words[j].raw)) spans.push(words[j]);
          positional = name === '--regexp' ? false : positional;
        }
        if (name === '--regexp') positional = false;
        continue;
      }
      let take = null;
      for (let k = 1; k < bare.length; k++) {
        const c = bare[k];
        if (argL.has(c)) { take = { letter: c, rest: bare.slice(k + 1) }; break; }
        if (!flagL.has(c)) return { spans: null, at: j };
      }
      if (!take) continue;
      if (take.letter === 'e') positional = false;
      if (take.rest) { if (take.letter === 'e' && patternIsData(take.rest) && !/["']/.test(w.raw)) spans.push({ at: w.end - take.rest.length, end: w.end }); continue; }
      j++;
      if (j >= words.length || words[j].sep) break;
      if (take.letter === 'e' && patternIsData(words[j].raw)) spans.push(words[j]);
      continue;
    }
    if (positional) {
      positional = false;
      if (patternIsData(w.raw)) spans.push(w);
    }
  }
  return { spans, at: j };
}
function blankSearchPatterns(text) {
  if (!/grep|\brg\b/i.test(text)) return text;
  const words = commandWords(text), spans = [];
  let i = 0;
  while (i < words.length) {
    if (words[i].sep) { i++; continue; }
    const name = cmdName(words[i].raw);
    let tool = SEARCH_TOOL.has(name) ? (name === 'rg' ? 'rg' : 'grep') : null, from = i;
    if (name === 'git') {
      const sub = gitGrepAt(words, i);
      if (sub < 0) { i++; continue; }
      tool = 'gitgrep';
      from = sub;
    }
    if (!tool) { i++; continue; }
    const found = searchPatterns(words, from + 1, tool === 'rg' ? RG_FLAG : tool === 'gitgrep' ? GIT_GREP_FLAG : GREP_FLAG, tool === 'rg' ? RG_ARG : tool === 'gitgrep' ? GIT_GREP_ARG : GREP_ARG);
    if (found.spans) spans.push(...found.spans);
    i = found.at;
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a.at - b.at);
  let out = '', at = 0;
  for (const s of spans) { out += text.slice(at, s.at) + "''"; at = s.end; }
  return out + text.slice(at);
}
function execPathProgram(command) {
  {
    // (the print is the plain spelling only: git -""-exec-path is the same print, but a quote or a backslash in the flag is how the helper is spelled)
    const plain = command.replace(EOL_JOIN, '$1');
    if ((plainWords(command).some((w) => w.toLowerCase().startsWith('--exec')) || plainWordsKept(command).some((w) => w.toLowerCase().startsWith('--exec')) || plainWordsGone(command).some((w) => w.toLowerCase().startsWith('--exec'))) && !isExecPathPrint(plain)) return '--exec-path';
  }
  if (/git-core|libexec[\\/]git|git-/i.test(command)) {
    // one test per word, each over that word alone: linear. The folder name is read with message text and search patterns
    // taken out (#7014); a git-* glob is read on the command as written, so a pattern cannot hide one
    const folder = BARE_WORDS(blankSearchPatterns(stripMessages(command)));
    for (const word of folder) {
      if (word.length < 5) continue;
      if (/git-core|libexec[\\/]git/i.test(word)) return word.slice(0, 60);
    }
    for (const word of BARE_WORDS(command)) {
      if (word.length < 5) continue;
      const last = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1);
      if (/^git-/i.test(last) && /[$`*?\[]/.test(last)) return word.slice(0, 60);
    }
  }
  return null;
}
const GIT_PROGRAMS = new Set(['git-http-push', 'git-send-pack', 'git-receive-pack', 'git-daemon', 'git-svn', 'git-lfs', 'git-remote-*']);
// the index of git's subcommand: past git's own options (git -C <path> -c k=v push)
function gitSub(w, i) {
  let j = i + 1;
  while (j < w.length && w[j].startsWith('-')) j += GIT_OPT_ARG.has(w[j]) ? 2 : 1;
  return j;
}
// #4815: a command word the shell fills in ($G, "$GIT", ${GIT:-git}, %GIT%, & $git) can be git, and the rules that stop
// a push read only the word git. Such a word is read as git when what follows it can push: push; send-pack, http-push,
// subtree or a config write of an alias; an alias set for the call (-c, --config-env, GIT_CONFIG_* before it); or a
// subcommand that is filled in too. It must stand as the command, except that an alias set for the call, or push,
// send-pack, http-push or subtree with words after it, count anywhere (echo $HOME push is no push). Only git's own
// options may come between, as the file fence reads such a word (filledWrites); past MAX_FILLED_OPTS of them the
// command is refused. The command position is looked for in the first FILLED_REACH words only, so a long command stays
// linear; past them a filled word counts as the command (fail closed).
// The subcommand's index, or -1: not read as git (the word git itself, quoted or with a path, is gitSub's)
const FILLED_REACH = 64;
const CONFIG_REACH = 8; // the words after config read for an alias key
const PAST_PUSH = new Set(['push', 'send-pack', 'http-push', 'subtree']);
const filledPart = (x) => isFilled(x) || /[$`%]/.test(x);
// the program's name is what the shell fills in: not a path that ends in a literal name ($HOME/bin/tool); a default in
// braces (${GIT:-/x/y}) says nothing about what the variable holds
const filledName = (x) => isFilled(x) && !x.endsWith(',') && cmdName(x) !== 'git' && (/[$%]/.test(cmdName(x)) || x.includes(':-'));
function filledOptions(w, i) {
  let j = i + 1;
  let aliased = false;
  for (let n = 0; j < w.length && w[j].startsWith('-'); n++) {
    const o = w[j];
    if (!GIT_GLOBAL_OPTS.has(o.split('=')[0]) && !/^-C./.test(o)) return -1;
    if (n === MAX_FILLED_OPTS) throw new Error(`more git options than the guard reads after ${w[i].slice(0, 40)}, a command the shell fills in: write the command's own name`);
    const cfg = o === '-c' || o === '--config-env' ? (w[j + 1] ?? '') : o.startsWith('--config-env=') ? o.slice(13) : '';
    if (ALIAS_KEY.test(cfg)) aliased = true;
    j += GIT_OPT_ARG.has(o) ? 2 : 1;
  }
  return { j, aliased };
}
function filledGit(w, i) {
  if (!filledName(w[i])) return -1;
  const read = filledOptions(w, i);
  if (read === -1) return -1;
  const { j, aliased } = read;
  const word = w[j];
  if (word === undefined) return -1;
  if (aliased) return j;
  const atCommand = i >= FILLED_REACH || isCommandWord(w, i);
  if (PAST_PUSH.has(word)) return atCommand || w.length > j + 1 ? j : -1;
  if (!atCommand) return -1;
  const acts = filledPart(word) || (word === 'config' && w.slice(j + 1, j + 1 + CONFIG_REACH).some((x) => ALIAS_KEY.test(x)))
    || (i < FILLED_REACH && w.slice(0, i).some(configEnvAlias));
  return acts ? j : -1;
}
// the filled word is the program the line runs: before it stand only assignments, shell words, launchers and their
// options (an option's value, a count or a time too). Past FILLED_REACH words it counts as the program (fail closed)
const beforeProgram = (x, k, w) => ASSIGNMENT.test(x) || SHELL_KEYWORD.has(x) || LAUNCHERS.has(cmdName(x)) || RUNS_REST_SHELL.has(cmdName(x))
  || x.startsWith('-') || /^\/\/?[ck]$/i.test(x) || /^\d+(?:\.\d+)?[smhd]?$/.test(x) || (k > 0 && w[k - 1].startsWith('-'));
const isProgram = (w, i) => i >= FILLED_REACH || /(?:^|=)\$$/.test(w[i - 1] ?? '') || w.slice(0, i).every(beforeProgram);
// in a seat, a program and its first argument both filled in may be git push, and the guard can read neither
const bothFilled = (word, first) => `${word.slice(0, 40)} ${first.slice(0, 40)}: the command and its first argument are both filled in by the shell, so the guard cannot tell it is not a git push: write the command's own name`;
// In a PowerShell foreach over literal strings, a body made solely of these operands builds a value.
const PS_VARIABLE = String.raw`\$[A-Za-z_]\w*`;
const PS_STATUS_STRING = String.raw`"(?:[\w .:=/-]|${PS_VARIABLE}(?!\w)|\$\(${PS_VARIABLE}(?:\.\w+)+\))*"`;
const PS_STATUS_TERM = `(?:${PS_STATUS_STRING}|${PS_VARIABLE})`;
const PS_LITERAL_LIST = String.raw`'[\w ./:-]*'(?:[ \t]*,[ \t]*'[\w ./:-]*')*`;
const PS_FOREACH_VALUE = new RegExp(String.raw`^[ \t]*foreach[ \t]*\([ \t]*${PS_VARIABLE}[ \t]+in[ \t]+${PS_LITERAL_LIST}[ \t]*\)[ \t]*\{[ \t]*${PS_STATUS_STRING}(?:[ \t]*\+[ \t]*${PS_STATUS_TERM})*[ \t]*\}[ \t]*$`, 'i');
// #6933: $ast=[Parser]::ParseInput($t,[ref]$tok) is PowerShell's $ast = [Parser]::ParseInput(...), read so (blanks put around
// the =). To bash the ( glued to that word is a syntax error and nothing runs, so either reading is safe there. Only with the
// ( glued: $G=[x]::y $p stays a filled command
const STATIC_ASSIGN = /(^|[\s;&|({])(\$[A-Za-z_][\w:]*)=(?=(\[[\w.]+\]::\w+)\()/g;
const spacedStaticAssign = (text) => text.replace(STATIC_ASSIGN, (_m, before, name) => `${before}${name} = `);
// #7012: git dispatches on argv[0] when its base name is git-<command> (exec -a, os.execv, perl's exec with a block,
// or the program's own name). The words after the program are that command's arguments, not git's global options.
// The lookback is capped: exec's own options are a few words, and a long line stays linear.
function execArgv0(w, at) {
  const from = Math.max(0, at - 8);
  let e = -1;
  for (let k = at - 1; k >= from; k--) {
    if (cmdName(w[k]) === 'exec' && isCommandWord(w, k)) { e = k; break; }
  }
  if (e < 0) return undefined;
  let argv0 = null, saw = false, k = e + 1;
  while (k < at) {
    const o = w[k];
    if (o === '--') { k++; break; }
    if (o === '-a') {
      if (k + 1 >= at) return undefined;
      argv0 = w[k + 1]; saw = true; k += 2; continue;
    }
    if (/^-a.+/.test(o)) { argv0 = o.slice(2); saw = true; k++; continue; }
    if (/^-[cl]+$/.test(o)) { k++; continue; }
    return undefined;
  }
  if (k !== at || !saw) return undefined;
  return argv0 ?? '';
}
function gitArgvSub(program, argv0) {
  const prog = cmdName(String(program ?? '')), arg = cmdName(String(argv0 ?? ''));
  const m = /^git-([\w.-]+)$/.exec(arg);
  // the git binary, or a helper invoked under its own dashed name (argv[0] defaults to that name)
  if (!m || (prog !== 'git' && prog !== arg)) return null;
  return m[1];
}
function dashedGitWords(w, i) {
  if (w[i - 1] === '-a') return null; // exec -a's argv[0]; the program word carries the dispatch
  const argv0 = execArgv0(w, i);
  if (argv0 !== undefined) {
    const sub = gitArgvSub(w[i], argv0);
    return sub ? ['git', sub, ...w.slice(i + 1)] : null;
  }
  // the program's own name (git-push …). A plain git word is not this: its argv[0] is git.
  if (!/^git-[\w.-]+$/.test(cmdName(w[i])) || !isCommandWord(w, i)) return null;
  const sub = gitArgvSub(w[i], w[i]);
  return sub ? ['git', sub, ...w.slice(i + 1)] : null;
}
const gitOrFilled = (w, name, i) => GIT.has(name[i]) || filledGit(w, i) >= 0 || /^git-[\w.-]+$/.test(name[i]);
// what the block adds for such a word, and the mark protectedPush puts on its branch so pushReason can add it
const filledNote = (word) => ` (${word.slice(0, 40)} is filled in by the shell and read as git: write the command's own name)`;
const FILLED_MARK = '\u0002';
// a push's words (remote, then refspecs) and options, from the word after push
function pushArgs(w, j) {
  const words = [], opts = [];
  let del = false, grouped;
  for (j++; j < w.length; j++) {
    const x = w[j];
    if (grouped === undefined && w.grouped?.has(j)) grouped = x; // #6928: a PowerShell expression: its value is not this word
    if (/^\d*[<>]/.test(x)) { if (/^\d*[<>]+$/.test(x)) j++; continue; } // a redirection, and its file when apart
    if (!x.startsWith('-')) { words.push(x); continue; }
    opts.push(x);
    if (x === '--delete' || /^-\w*d\w*$/.test(x)) del = true;
    else if (PUSH_OPT_ARG.has(x)) j++; // -o <value>; --push-option=<value> is one word
  }
  return { words, opts, del, grouped };
}
// each refspec's destination: dst of src:dst (:dst too), a bare src itself, and under --delete the word as given
const destination = (r, del) => { const s = r.replace(/^\+/, ''); return del || !s.includes(':') ? s : s.slice(s.lastIndexOf(':') + 1); };

// A literal command with no arguments cannot name a push destination. An open $( starts another such command.
const PUSH_FREE_STATEMENT = /^[ \t]*(?:\$\([ \t]*)?[\w./-]+[ \t]*$/;
// The protected branch a git push in cmd writes to, or null. A git ... push anywhere in a segment counts, like the
// patterns above, so it fails closed (echo git push origin development blocks). A branch the shell fills in ($B, $(...),
// backticks) cannot be checked: that word is returned, so it blocks too. So is a wildcard destination (refs/heads/*,
// develop*): it can write a protected branch.
export function protectedPush(cmd, list) {
  return checkProtectedPush(cmd, list);
}
function checkProtectedPush(cmd, list, checkedSegments) {
  if (!list.length) return null;
  const hit = (b) => list.some((e) => (e.includes('*') ? globRe(e).test(b) : e === b));
  const text = unbrace(cmd); // #4661: once, for both scans
  // #6303: the word reader above pairs a quote inside a $( ) with the one outside it, so bash -c "$(echo "git push origin main")"
  // reads as the word $(echo git and no git. Each $( ) body (quotes inside start afresh, as substitutionBodies reads them) is
  // read as a command of its own, nested ones in turn, to the depth and the size the seat-variable rule reads (below)
  const budget = { left: 8 * text.length + 4000 };
  const walk = (t, depth) => {
    const simple = depth > 0 && t.split(';').every((s) => !s || PUSH_FREE_STATEMENT.test(s));
    const found = simple ? null : pushIn(t, hit, list, checkedSegments);
    if (found) return found;
    const bodies = /\$\(|\x60/.test(t) ? substitutionBodies(simple ? t : stripMessages(runsBody(t))) : [];
    if (depth >= SUBSTITUTION_DEPTH) return bodies.length ? '$' : null; // left unread: the branch is unknown, refused
    let lastLeaf = null;
    for (const body of bodies) {
      budget.left -= body.length;
      if (budget.left < 0) return '$';
      if (body === lastLeaf || checkedSegments?.leaves.has(body)) continue; // A checked leaf consumes only the budget charged above.
      const inner = walk(body, depth + 1);
      if (inner) return inner;
      lastLeaf = /\$\(|\x60/.test(body) ? null : body;
      if (lastLeaf !== null && checkedSegments && body.length <= 2048 && checkedSegments.leaves.size < 1024) checkedSegments.leaves.add(body);
    }
    return null;
  };
  return walk(text, 0);
}
function pushIn(text, hit, list, checkedSegments) {
  const pushed = (w, j) => {
    const { words, del, grouped } = pushArgs(w, j);
    // the shell fills in a $ word: the branch is unknown here. The remote too: an unquoted $R can split into two words
    const filled = words.find((x) => x.includes('$'));
    if (filled) return filled;
    if (grouped !== undefined) return `$(${grouped.slice(0, 40)})`; // #6928: git push origin ('ma'+'in') pushes main
    // the first word is the remote; each refspec's destination without a leading + or refs/heads/ (or heads/, which git
    // reads the same)
    for (const r of words.slice(1)) {
      const to = destination(r, del);
      if (to.includes('*')) return to; // a wildcard refspec writes every branch it matches: protected ones too (C11)
      const dst = to.replace(/^(?:refs\/)?heads\//, '');
      if (hit(dst)) return dst;
    }
    return null;
  };
  return scanCommands(text, GIT, (w, i) => {
    const syn = dashedGitWords(w, i); // #7012: argv[0] of git-<command> is that command
    if (syn) return syn[1] === 'push' ? pushed(syn, 1) : syn[1] === 'subtree' ? subtreePush(syn, 1, hit) : null;
    if (/^git-[\w.-]+$/.test(cmdName(w[i]))) return null; // a dashed name that is not the program git runs
    const filled = filledGit(w, i); // #4815
    const j = filled < 0 ? gitSub(w, i) : filled;
    if (filled < 0) return w[j] === 'push' ? pushed(w, j) : subtreePush(w, j, hit); // #4661 S1
    let branch;
    if (w[j] === 'push') branch = pushed(w, j);
    else if (w[j] === 'subtree') branch = subtreePush(w, j, hit);
    else if (filledPart(w[j])) { // the subcommand is filled in too: only a protected branch named later says it
      const named = namesBranch(stopArgs(w.slice(j + 1)), hit);
      branch = named && `${ALIAS_MARK}${w[j]}${ALIAS_MARK}${named}`;
    } else branch = aliasPush(w, i, j, hit); // an alias set for the call
    return branch ? `${FILLED_MARK}${w[i]}${FILLED_MARK}${branch}` : null;
  }, EVERY_QUOTED, gitOrFilled, false, false, checkedSegments?.direct) ?? hiddenPushes(runsBody(text), hit, list, checkedSegments?.hidden); // #4661 S1: git $S / an alias naming the branch; B1: a setting's command
}
// #6375: the command without the body of its quoted script heredoc when that script can start no process (scriptRunsNothing),
// else the command: a git word in such a body (markdown's `git lg` ... main) is text no shell or git ever runs
const runsBody = (command) => { const split = scriptBody(command, false, true); return split && scriptRunsNothing(split) ? split.outside : command; };

// The block reason for a protectedPush hit.
function pushReason(branch) {
  if (branch.startsWith(FILLED_MARK)) { // #4815
    const [, word, inner] = branch.split(FILLED_MARK);
    return pushReason(inner) + filledNote(word);
  }
  if (branch.startsWith(ALIAS_MARK)) return aliasReason(branch); // #4661
  return branch.includes('$')
    ? `git push to a branch the shell fills in (${branch}) while branches are protected: name the branch literally, e.g. git push -u origin feat/my-card`
    : branch.includes('*')
      ? `git push to a wildcard destination (${branch}) while branches are protected: push one branch by name, e.g. git push -u origin feat/my-card`
      : `git push to protected branch ${branch}: push your own branch and open a PR; the lead merges it`;
}

// Role rules (#4002), the same for every agent (they replace the push globs in kit/permissions/*.json):
// every role: main/master are protected; no force push, --mirror/--all, HEAD or @ as the destination, or a push that
// names no branch. Every role but the lead: no PR merges (gh pr merge; az repos pr complete, auto-complete or
// bypass-policy). Read-only roles: no commits and no pushes at all (and no edits, in evaluate).
const FORCE_OPT = /^(?:-[a-zA-Z]*f[a-zA-Z]*|--force(?:-with-lease|-if-includes)?(?:=.*)?)$/;
const EVERY_BRANCH_OPT = /^--(?:mirror|all|branches)$/;
// #6972: a copy, move or link of git, gh or az under another name. Every rule above and below names the program, so the copy
// (cp /usr/bin/gh g; g pr merge 5) runs past them: the copy is refused, not what it is called later. Judged on the operands as a
// set, in any order (PowerShell's -Destination may come first): the program's names must be one name, and every other operand
// must be a folder (ends in / or \, or is . .. ~), which keeps it. A command substitution that names one counts as a name
const RENAMERS = new Set(['ln', 'cp', 'mv', 'install', 'rsync', 'ditto', 'copy', 'copy-item', 'cpi', 'move', 'move-item', 'mi', 'mklink', 'new-item', 'ni']);
const RENAMER_WORD = new RegExp(String.raw`\b(?:${[...RENAMERS].join('|')})\b`, 'i');
const RENAME_LINKS = new Set(['mklink', 'new-item', 'ni']);
const RENAMABLE = /^(?:git|gh|az)$/;
const MENTIONS_RENAMABLE = /(?<![\w.-])(?:git|gh|az)(?![\w.-])/;
const RENAME_LINK_TYPE = /^(?:symboliclink|symlink|hardlink|junction)$/i;
const RENAME_REDIR = /^\d*(?:>>?|<<?<?|&>>?)/;
const RENAME_REDIR_BARE = /^\d*(?:>>?|<<?<?|&>>?)&?$/;
const RENAMED = 'a copy or link of git, gh or az under another name runs it past the rules that name the program: keep its name, or copy it into a folder (cp /usr/bin/gh /tmp/); a folder named like the program takes a trailing slash (cp -r infra/az/ backup); the lead handles anything else';
// PR 586 review: the shell makes the name after the guard reads it, so an operand is read as the shell will: a brace group written
// out (gh{,2}: gh and gh2; at most 16 names), a glob that can match git, gh or az (g?, g[h], *: the pattern names one), and a
// variable the line sets to a text naming one ($P after P=$(which gh)). A folder named az, git or gh is told from the program
// by its trailing slash only (cp -r infra/az/ backup, #7091): the guard reads no file system
function expandBraces(x, out = [], budget = { n: 16 }) {
  const m = /^([^{]*)\{([^{}]*)\}([\s\S]*)$/.exec(x);
  if (!m || !m[2].includes(',')) { if (budget.n-- > 0) out.push(x); return out; }
  for (const alt of m[2].split(',')) expandBraces(m[1] + alt + m[3], out, budget);
  return out;
}
// The word splitter ends a word at `{`, so `gh{,2}` never reaches expandBraces. Write a flat group out in one forward
// pass (outside quotes, not ${...}): each `{` looks only as far as the next `}`, blank, quote or nested `{`. A blank or
// shell operator first ends the word, so bash expands nothing there ({ cmd; }, f() { ... }) and it stays as written. A
// group this cannot expand (nested, a quote, unclosed, or past 16 names) is closed: false, and the caller refuses the copy.
function expandBraceWords(text) {
  const s = String(text ?? '');
  if (!s.includes('{')) return { text: s, closed: true };
  let out = '', i = 0, budget = 16, quote = '', closed = true;
  while (i < s.length) {
    const c = s[i];
    if (quote) {
      out += c;
      if (c === '\\' && quote === '"' && i + 1 < s.length) { out += s[++i]; }
      else if (c === quote) quote = '';
      i++;
      continue;
    }
    if (c === '"' || c === '\'') { quote = c; out += c; i++; continue; }
    if (c !== '{' || s[i - 1] === '$') { out += c; i++; continue; }
    let j = i + 1, comma = false, stop = false, ends = false;
    while (j < s.length) {
      const d = s[j];
      if (d === '}') break;
      if (/[\s;|&<>()]/.test(d)) { ends = true; break; }
      if (d === '{' || d === '"' || d === '\'') { stop = true; break; }
      if (d === ',') comma = true;
      j++;
    }
    if (ends || stop || j >= s.length || !comma || budget <= 0) {
      if (!ends && (stop || comma)) return { text: s, closed: false };
      out += c;
      i++;
      continue;
    }
    let p = out.length;
    while (p > 0 && !/[\s;|&<>()]/.test(out[p - 1])) p--;
    let e = j + 1;
    while (e < s.length && !/[\s;|&<>(){}"']/.test(s[e])) e++;
    const alts = s.slice(i + 1, j).split(',');
    if (alts.length > budget) { closed = false; out += c; i++; continue; }
    budget -= alts.length;
    out = out.slice(0, p) + alts.map((a) => out.slice(p) + a + s.slice(j + 1, e)).join(' ');
    i = e;
  }
  return { text: out, closed };
}
const GLOB_CHARS = /[*?[]/;
function globNamesProgram(base) {
  if (!GLOB_CHARS.test(base) || base.length > 100) return false;
  let re = '';
  for (let k = 0; k < base.length; k++) {
    const c = base[k];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') { const e = base.indexOf(']', k + 2); if (e < 0) return true; re += '[' + base.slice(k + 1, e).replace(/^!/, '^').replace(/[\\\]]/g, '\\$&') + ']'; k = e; }
    else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  try { return ['git', 'gh', 'az', 'git.exe', 'gh.exe', 'az.exe'].some((n) => new RegExp(`^${re}$`).test(n)); } catch { return true; } // an odd class: fail closed
}
// the variables a line sets to a text that names git, gh or az (P=$(which gh), P=/usr/bin/gh, P="$(command -v gh)")
function programVariables(command) {
  const vars = new Set();
  for (const m of String(command ?? '').matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=((?:"[^"]*"|'[^']*'|\$\([^)]*\)|`[^`]*`|[^\s;&|"'`()])*)/g)) {
    if (MENTIONS_RENAMABLE.test(m[2])) vars.add(m[1]);
  }
  return vars;
}
// a substitution's opener (or && || ; | inside it) and the command it runs: $(git ls-files) and $(cd sub && git rev-parse ...)
// run git and name files, while what is left of $(which gh), $(printf /usr/bin/gh) or $(realpath "$(which gh)") names the program
const SUB_COMMAND = /(?:\$\(|[$\x60;]|&&|\|\|?)\s*[\w./-]*/g;
function renamedProgram(w, i, vars = new Set()) {
  if (!isCommandWord(w, i)) return null; // apt-get install git gh names packages
  const maker = RENAME_LINKS.has(cmdName(w[i])), install = cmdName(w[i]) === 'install';
  const ops = [];
  let folder = false;
  for (let k = i + 1; k < w.length; k++) {
    const x = w[k];
    if (RENAME_REDIR.test(x)) { if (RENAME_REDIR_BARE.test(x)) k++; continue; }
    if (!maker && /^(?:-[a-z]*t|--target-directory(?:=.*)?)$/.test(x)) folder = true; // cp -t DIR: the copies keep their names
    if (install && /^-[A-Za-z]*[mogSt]$/.test(x)) { k++; continue; } // install -m 755 -o root -g root -t DIR: the value is no operand
    if (x.startsWith('-') || (maker && /^\/[a-z]$/i.test(x))) continue;
    ops.push(k);
  }
  if (maker && cmdName(w[i]) !== 'mklink' && !ops.some((k) => RENAME_LINK_TYPE.test(w[k]))) return null; // New-Item makes files and folders too
  const names = new Set(), rest = [];
  // #7091: the guard reads no file system, so a source whose last part is git, gh or az is the program (a folder link made by an earlier
  // command, ln -s /usr/bin u, makes u/gh the binary): it counts however the copy is made. Only a trailing slash (cp -r infra/az/ backup)
  // names a folder, since a trailing slash on a file fails
  // cp x src/*: the last operand of a POSIX copy, move or link is the new name, never the program copied
  const dest = !folder && ops.length > 1 && /^(?:ln|cp|mv|install|rsync|ditto)$/.test(cmdName(w[i])) ? ops.at(-1) : -1;
  for (const k of maker ? ops.filter((o) => !RENAME_LINK_TYPE.test(w[o])) : ops) {
    for (const alt of expandBraces(w[k])) {
      const x = alt, base = cmdName(alt === w[k] ? w.raw?.[k] ?? x : x), bare = cmdName(x); // g\h is gh to bash, C:\t\gh.exe a path
      if (k === dest) { if (!names.has(base)) rest.push(base); } // cp /usr/bin/git /tmp/git keeps the name
      // the splitter writes $(git ls-files) as $ git ls-files: the word after an unquoted $ is run there, not copied
      else if ((w.raw?.[k - 1] ?? w[k - 1]) === '$') continue;
      else if (RENAMABLE.test(base) || RENAMABLE.test(bare)) names.add(RENAMABLE.test(base) ? base : bare);
      else if (/[$\x60]/.test(x) && MENTIONS_RENAMABLE.test(x.replace(SUB_COMMAND, ' '))) names.add(x); // "$(which gh)", "`echo /usr/bin/gh`"
      else if ([...vars].some((v) => new RegExp(`^\\$\\{?${v}\\}?$`).test(x))) names.add(x); // P=$(which gh); ln -s $P g
      else if (globNamesProgram(bare)) names.add(`glob:${bare}`);
      else if (dest < 0 && (!folder || maker)) rest.push(base);
    }
  }
  if (!names.size) return null;
  // a folder (or any destination under -t) keeps the name: "" for a trailing slash, . .. ~ for a folder
  const renames = rest.some((b) => b !== '' && !/^(?:\.{1,2}|~)$/.test(b));
  return names.size > 1 || renames ? RENAMED : null;
}
// #7081: git, gh or az copied by a reader and a file write, not by a copier (cat /usr/bin/gh > g; tee g < /usr/bin/gh; dd if=/usr/bin/gh of=g)
const COPY_READERS = new Set(['cat', 'head', 'tail', 'tee', 'dd', 'sed', 'base64', 'xxd']);
// the line writes a file: a stdout redirect, &>, tee or dd's of= (not /dev/null, not stderr: 2> and >&)
const COPY_WRITE = /(?:&>>?|(?<![&>])(?<!(?:^|[\s;&|(])[2-9])>>?(?![&(]))\s*(?!\/dev\/null(?![\w./-]))\S|\btee\b|\bof=/;
const COPIED = 'a copy of git, gh or az made with a reader and a file write (cat or tee or dd, a redirect) runs it under another name past the rules that name the program: keep its name, or copy it into a folder (cp /usr/bin/gh /tmp/); the lead handles anything else';
function copiedByReader(w, i, vars) {
  if (!isCommandWord(w, i)) return null;
  const name = cmdName(w[i]);
  // what x names, as renamedProgram reads an operand; a word after an unquoted $ is run there ($(git ls-files)), not read
  // shortcut: a glob names the program only with a slash in it (cat /usr/bin/g? > g), so cat * > all stays allowed; cd /usr/bin && cat g? > g is not caught
  const names = (x, k) => {
    if ((w.raw?.[k - 1] ?? w[k - 1]) === '$') return false;
    const base = cmdName(w.raw?.[k] ?? x), bare = cmdName(x);
    return RENAMABLE.test(base) || RENAMABLE.test(bare)
      || (/[$\x60]/.test(x) && MENTIONS_RENAMABLE.test(x.replace(SUB_COMMAND, ' ')))
      || [...vars].some((v) => new RegExp(`^\\$\\{?${v}\\}?$`).test(x))
      || (/[/\\]/.test(x) && globNamesProgram(bare));
  };
  for (let k = i + 1; k < w.length; k++) {
    let x = w[k];
    if (RENAME_REDIR.test(x)) {
      const input = /^\d*<(?!<)/.test(x);
      const rest = x.replace(RENAME_REDIR, '');
      if (RENAME_REDIR_BARE.test(x)) k++;
      if (!input) continue;
      x = rest || (w[k] ?? '');
    } else if (x.startsWith('-') || name === 'tee') continue; // tee's operands are what it writes
    else if (name === 'dd') { if (!x.startsWith('if=')) continue; x = x.slice(3); }
    if (names(x, k)) return COPIED;
  }
  return null;
}
const GH = new Set(['gh']);
const GH_OPT_ARG = /^(?:-R|--repo|--hostname)$/;
const AZ = new Set(['az']);
const AZ_OPT_ARG = /^(?:-o|--output|--query|--subscription)$/;
// options whose value cannot complete a pull request: a filled value there is text or a number (long names only: fail closed)
const AZ_FREE_VALUE = /^--(?:title|description|id|org|organization|project|repository|merge-commit-message)$/i;
const AZ_FREE_VALUE_SET = /^--(?:title|description|id|org|organization|project|repository|merge-commit-message)=/i;
const MERGES_PR = (x) => /^(?:--status=)?completed?$/i.test(x) || /^--(?:auto-complete|bypass-policy)(?:=|$)/i.test(x);
const NAME_IT = 'e.g. git push -u origin feat/my-card';
const LEAD_MERGES = 'only the lead merges pull requests: open the PR and tell the lead (cb tell)';
const readsOnly = (role) => `a ${role} session reads and reports; post what you found on the board (cb log, cb tell)`;
// past a command's options (skipping the values of the ones in valueOpt) from index j
function pastOpts(w, j, valueOpt) {
  while (j < w.length && w[j].startsWith('-')) j += valueOpt.test(w[j]) ? 2 : 1;
  return j;
}

// #4638 (PR 99 review): spellings past the commit, push and merge rules, which read git's subcommand and gh pr merge.
// An alias renames a subcommand, so git -c alias.c=commit c commits and git -c alias.p=push p origin main pushes main
// unseen: every role, an alias or include (a file that can hold one) set for the call (-c, --config-env, GIT_CONFIG_*
// before git) or written to git config is blocked. send-pack and http-push push past git push's branch rules. A read-only
// role also writes no commit or ref by plumbing (commit-tree, update-ref, mktree, mktag, write-tree, fast-import,
// hash-object -w), and runs git only by its subcommands' own names where git is the command: an alias from a config
// file the guard cannot see (git ci) or a subcommand the shell fills in (git $SUB) blocks.
const ALIAS_KEY = /^(?:alias|include|includeif)\./i;
const CONFIG_NULL = /^(?:\/dev\/null|nul|\$null)$/i;
const RO_GIT_WRITES = new Set(['commit', 'commit-tree', 'update-ref', 'mktree', 'mktag', 'write-tree', 'fast-import']);
const ALIASES = 'an alias renames a git subcommand past the commit, push and merge rules: run git with the subcommand\'s own name';
const CONFIG_READ = /^(?:--get(?:-all|-regexp|-urlmatch)?|--unset(?:-all)?|--list|-l)$/;
// an assignment before git that sets an alias or include for the call: GIT_CONFIG_KEY_<n> or GIT_CONFIG_PARAMETERS naming
// one, or GIT_CONFIG / _GLOBAL / _SYSTEM pointing at a config file (other than the null device), which can hold one
function configEnvAlias(x) {
  const m = /^(GIT_CONFIG\w*|XDG_CONFIG_HOME)=(.*)$/is.exec(x);
  if (!m) return false;
  const k = m[1].toUpperCase();
  if (k === 'XDG_CONFIG_HOME') return true; // #4661 B3: git reads $XDG_CONFIG_HOME/git/config, which can hold an alias
  if (k === 'GIT_CONFIG_PARAMETERS' || /^GIT_CONFIG_KEY_\d+$/.test(k)) return /(?:^|['"\s])(?:alias|include|includeif)\./i.test(m[2]);
  return (k === 'GIT_CONFIG' || k === 'GIT_CONFIG_GLOBAL' || k === 'GIT_CONFIG_SYSTEM') && !CONFIG_NULL.test(m[2]);
}
// #5251: a git remote helper (remote-http, remote-https, remote-ftp, remote-ftps, remote-ext, any remote-*) takes a push on its
// stdin; receive-pack writes refs without git push's branch rules; daemon with receive-pack enabled serves pushes; svn dcommit
// pushes to a server; lfs push uploads objects (no ref moves: refused for the read-only roles only). name: the program's name
// without git- and in lower case; args: the words after it. The reason, or null
const SVN_WRITES = new Set(['dcommit', 'commit-diff', 'set-tree', 'branch', 'tag']);
const PUSH_WHY = 'it pushes past the role rules (the branch rules of git push do not read it): push with git push, naming a feature branch';
function pushProgram(name, args, role) {
  if (/^remote-[\w.-]+$/.test(name)) return `a remote helper takes a push on its stdin: ${PUSH_WHY}`;
  if (name === 'receive-pack') return `receive-pack writes refs: ${PUSH_WHY}`;
  if (name === 'http-push' || name === 'send-pack') return `${name} pushes past the branch rules: ${PUSH_WHY}`;
  // no seat needs a git server, and receive-pack can be switched on by an option, -c daemon.receivepack or a config write: git daemon
  // is refused in every form, which makes those routes moot
  if (name === 'daemon') return `git daemon serves a repository (and pushes, if receive-pack is switched on by an option or a setting): no seat needs a git server; ${PUSH_WHY}`;
  if (name === 'svn') {
    // the subcommand is the first word that is not an option: git svn log --grep branch only reads
    const sub = args.find((x) => !x.startsWith('-'))?.toLowerCase();
    if (sub && SVN_WRITES.has(sub)) return `git svn ${sub} writes to the server: ${PUSH_WHY}`;
  }
  if (name === 'lfs' && readOnlySeat(role) && args.find((x) => !x.startsWith('-'))?.toLowerCase() === 'push') return `git lfs push uploads objects: ${readsOnly(role)}`;
  return null;
}
// git's words w, git at i, its subcommand at j: the reason this call gets past the rules, or null
// #5141: what makes git read another folder of settings and hooks, or run code, from a place the call itself does not show: an
// earlier export, assignment or PowerShell $env: in the same command, a computed -c key, include.path and the like.
// A tripwire on the text, for every role seat. Only text outside quotes is read for a setter (a quoted word is a message or a
// search pattern; the -c strings are read as layers by peeledGitEnv), names are case-sensitive in a shell and not in
// PowerShell, and a setting the guard cannot read is refused (fail closed). An ordinary setting (user.name, a switch, an empty
// value), the null device for a config file and this repository's own git folder are left alone.
const GIT_WORD_ANY = /(?<![\w.-])git(?:\.exe)?(?![\w-])/i;
const GIT_ENV_NAMES = 'GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG|GIT_TEMPLATE_DIR|GIT_EXEC_PATH'; // (GIT_CONFIG_PARAMETERS is read by its keys below)
const HOME_ENV_NAMES = 'HOME|USERPROFILE|XDG_CONFIG_HOME';
const ENV_NAMES = GIT_ENV_NAMES + '|' + HOME_ENV_NAMES;
const SH_ASSIGN = new RegExp(String.raw`(?<![\w.$-])(${ENV_NAMES})\+?=`, 'g');
const SH_BRACE_ASSIGN = new RegExp(String.raw`\{[^}\n]{0,80}\b(?:${ENV_NAMES})\b[^}\n]{0,80}\}=`);
// (export NAME=v is an assignment, read above.) PR 349 round four: the verb is looked for from the name, not the name from the verb
// (a scan to the segment end from each `read ` is quadratic): printf -v is anchored; read and mapfile are found once per segment
const SH_PRINTF_V = new RegExp(String.raw`\bprintf[ \t]+-v[ \t]+(?:-\w+[ \t]+)*[\x22\x27]?(?:${GIT_ENV_NAMES}|HOME|USERPROFILE)(?![\w])`);
const SH_SET_NAME = new RegExp(String.raw`[ \t][\x22\x27]?(?:${GIT_ENV_NAMES}|HOME|USERPROFILE)(?![\w])`, 'g');
const SH_READ_VERB = /\b(?:read|mapfile|readarray)\b/;
const PS_SET_VERB = /\b(?:Set-Item|New-Item|Set-Content|Add-Content|Set-ItemProperty|Clear-Item|si|ni|sc|ac)\b/i;
const PS_ENV_NAME = new RegExp(String.raw`\benv:\\?(${ENV_NAMES})\b`, 'gi');
const PS_ENV = new RegExp(String.raw`\$\{?env:(${ENV_NAMES})\}?[ \t]*[+.]?=|SetEnvironmentVariable\(\s*[\x22\x27](${ENV_NAMES})[\x22\x27]|\bsetx?[ \t]+[\x22]?(${ENV_NAMES})\b`, 'gi');
const LASTING = /\b(?:export|declare|typeset|readonly|setx)\b|\$\{?env:|\bsetx?[ \t]+\w|SetEnvironmentVariable|\benv:/i;
// a value that moves nothing: the null device as a config file, and this repository's own git folder
const NULL_DEVICE_VALUE = /^[\x22\x27]?(?:\/dev\/null|nul|NUL|\$null|\$\{?null\}?)[\x22\x27]?$/;
const OWN_GIT_DIR = /^[\x22\x27]?(?:\.git|(?![^\x22\x27]*\.\.)(?:[A-Za-z]:)?[\w.~:\\/-]*[\\/]\.git|\$PWD\/\.git|\$\(pwd\)\/\.git|\$\((?:git[ \t]+(?:-C[ \t]+\S+[ \t]+)?)rev-parse[ \t]+(?:--[\w=-]{1,40}[ \t]+)*--(?:git-dir|git-common-dir|absolute-git-dir)[^)]{0,40}\))[\x22\x27]?\/?$/;
const harmless = (name, value) => (/^GIT_CONFIG_(?:GLOBAL|SYSTEM)$/i.test(name) && NULL_DEVICE_VALUE.test(value)) || (/^GIT_DIR$/i.test(name) && OWN_GIT_DIR.test(value));
// the word after = at i in the original text
const valueAt = (text, i) => /^[\x22\x27]?\$\([^)]*\)[^\s;&|]*|^[\x22\x27][^\x22\x27]*[\x22\x27]|^[^\s;&|)]*/.exec(text.slice(i).replace(/^[ 	]+/, ''))?.[0] ?? '';
// what may stand before an assignment for it to be one: only assignments, export-like words and openers since the segment began
const ASSIGN_PREFIX = /^(?:[\s({]|\b(?:export|env|declare|typeset|local|readonly|command|exec|time|nohup|sudo)\b|-[uC][ \t]+\S+|[\x22\x27]?-\w+|\w+=\S*)*$/;
const HOOK_OR_INCLUDE = (key) => HOOKS_SETTING.test(key) || /^(?:include\.path|includeif\..*\.path)$/i.test(key);
const NON_LITERAL = /[$\x60]|\bprintf\b|\becho\b/;
// PR 349 round three: env keys that run code (alias too), a PARAMETERS value that is not a plain literal, one filled by a builtin
const ENV_KEY_RUNS = (key) => HOOK_OR_INCLUDE(key) || /^alias\./i.test(key);
const PARAM_NON_LITERAL = /[$\x60(<]|\b(?:printf|echo|cat|Get-Content|gc|type)\b|[ \t]-f\b/i;
// (the name is found first and the verb looked for before it in its segment, as for SH_SET_NAME: no scan from each verb)
const PARAM_PRINTF_V = /\bprintf[ \t]+-v[ \t]+(?:-\w+[ \t]+)*[\x22\x27]?GIT_CONFIG_(?:PARAMETERS|KEY_\w*)(?![\w])/;
const PARAM_NAME = /[ \t][\x22\x27]?GIT_CONFIG_(?:PARAMETERS|KEY_\w*)(?![\w])/g;
// names in quotes are blank in `outside`: export "GIT_DIR=x", env "GIT_DIR=x" git, env -S "GIT_DIR=x git", SetEnvironmentVariable("GIT_DIR", ..)
const QUOTED_ASSIGN = new RegExp(String.raw`\b(?:export|declare|typeset|readonly|local|env)(?:[ \t]+(?:-[uC][ \t]+\w+|-\w+|\w+=\S*))*[ \t]+[\x22\x27](${ENV_NAMES})\+?=`, 'gi');
const GIT_ENV_SPLIT = /\benv[ \t]+[^;&|\n]{0,300}?(?:-S|--split-string)[ \t=]*([\x22\x27])([^\x22\x27]*)\1/gi;
const SET_ENV_QUOTED = new RegExp(String.raw`SetEnvironmentVariable\(\s*[\x22\x27](${ENV_NAMES})[\x22\x27]`, 'gi');
const GIT_ENV_KEY_SET = /GIT_CONFIG_KEY_(\w*)[\x22\x27\s]{0,3}(?:\+?=|,|-Value|\))[\x22\x27\s]{0,3}([^\s;&|\x22\x27)]*)/gi;
const PARAM_PIECE = /\x27([^\x27]*)\x27/g; // each 'key=value' of GIT_CONFIG_PARAMETERS: its key is read up to the = (or the closing quote)
const GIT_CALL = /(?:\(\s*(?:Get-Command|gcm)\s+git(?:\.exe)?\s*\)|(?<![\w.-])git(?:\.exe)?(?=[ \t]))([^;&|\n]*)/gi;
const GIT_OPTION_VALUE = /^(?:-c|-C|--namespace|--config-env|--git-dir|--work-tree|--exec-path|--super-prefix|--attr-source)$/;
const blankKeep = (t) => replaceQuoted(t, (s) => s[0] + ' '.repeat(Math.max(0, s.length - 2)) + s[s.length - 1]);
function gitEnvOne(command) {
  if (!/GIT_|HOME|USERPROFILE|XDG_CONFIG|\bgit\b|Get-Command|gcm/i.test(command)) return null;
  const text = unhide(stripMessages(command).replace(URL_WORD, ' '));
  const outside = blankKeep(text); // (same offsets, a quoted string's inside blank)
  const refuse = (what) => `${what}: a squad seat never points git at another folder of settings or hooks, or sets a setting that runs code, from a place the call does not show (#5141). A change there is Ahmed's: cb ask`;
  // the segment around an offset, read once: its text and the rule tests on it, cached by where it starts (a command of many
  // assignments is one pass over the text, not one scan of it per match)
  let seps = null, gitLast = null;
  const segs = new Map();
  const segmentInfo = (at) => {
    seps ??= Array.from(outside.matchAll(/[;&|\n]/g), (x) => x.index);
    let lo = 0, hi = seps.length; // the first separator at or after at
    while (lo < hi) { const mid = (lo + hi) >> 1; if (seps[mid] < at) lo = mid + 1; else hi = mid; }
    const start = lo > 0 ? seps[lo - 1] + 1 : 0, end = lo < seps.length ? seps[lo] : outside.length;
    let info = segs.get(start);
    if (!info) {
      const seg = outside.slice(start, end);
      segs.set(start, info = { start, seg, git: GIT_WORD_ANY.test(seg), lasting: LASTING.test(seg), standalone: null, valid: null, lastAt: -1 });
    }
    return info;
  };
  // does git stand as a word at or after this offset
  const gitFrom = (at) => {
    gitLast ??= Array.from(outside.matchAll(new RegExp(GIT_WORD_ANY.source, 'gi')), (x) => x.index).pop() ?? -1;
    return gitLast >= at;
  };
  // an assignment that stands alone (or is exported) lasts for what follows; one in front of a command is for that command only
  const standalone = (info) => info.standalone ??= LASTING.test(info.seg) || !/\S/.test(info.seg.replace(/^[ \t({]*(?:(?:export|env)[ \t]+)?(?:\$\{?env:)?\w+\}?[ \t]*[+.]?=[ \t]*(?:["'][^"']*["']|\S*)/, ''));
  const moves = (name, value, at, lasting = false) => {
    if (!lasting && harmless(name, value)) return null; // (setx persists: no own-folder or null-device exemption)
    // the home folders only where git is called in the same segment or the assignment lasts
    if (new RegExp(`^(?:${HOME_ENV_NAMES})$`, 'i').test(name)) {
      // (XDG_CONFIG_HOME alone may be exported: the fence reads the paths under it; HOME and USERPROFILE too only where git is called or the assignment lasts)
      const info = segmentInfo(at);
      return info.git || (standalone(info) && gitFrom(at)) || (!/^XDG_CONFIG_HOME$/i.test(name) && info.lasting) ? refuse('a home folder git reads settings from') : null;
    }
    return refuse(`${name} moves git's folder or settings`);
  };
  for (const m of outside.matchAll(SH_ASSIGN)) {
    // a word of some other command (echo GIT_DIR=x) is no assignment: the words before the first match in its segment are read
    // once, then only the span from the earlier match (a segment that failed once stays failed)
    const info = segmentInfo(m.index);
    const ok = info.valid === null ? ASSIGN_PREFIX.test(outside.slice(info.start, m.index)) : info.valid && ASSIGN_PREFIX.test(outside.slice(info.lastAt, m.index));
    info.valid = ok;
    info.lastAt = m.index;
    if (!ok) continue;
    const why = moves(m[1], valueAt(text, m.index + m[0].length), m.index);
    if (why) return why;
  }
  // the first verb of a kind in a segment, read once; a name hit after it is the verb's operand
  const verbBefore = (info, key, re, at) => {
    if (info[key] === undefined) { const x = re.exec(info.seg); info[key] = x ? info.start + x.index : -1; }
    return info[key] >= 0 && info[key] < at;
  };
  const BUILTIN = 'an environment variable that moves git\'s folder or settings, set by a builtin or a brace list';
  if (SH_BRACE_ASSIGN.test(outside) || SH_PRINTF_V.test(outside)) return refuse(BUILTIN);
  for (const m of outside.matchAll(SH_SET_NAME)) if (verbBefore(segmentInfo(m.index), 'readAt', SH_READ_VERB, m.index)) return refuse(BUILTIN);
  for (const m of outside.matchAll(PS_ENV_NAME)) if (verbBefore(segmentInfo(m.index), 'psVerbAt', PS_SET_VERB, m.index)) return refuse(BUILTIN);
  for (const m of outside.matchAll(PS_ENV)) {
    const name = m[1] ?? m[2] ?? m[3];
    const why = moves(name.toUpperCase(), valueAt(text, m.index + m[0].length), m.index, /^setx/i.test(m[0]));
    if (why) return why;
  }
  for (const m of text.matchAll(QUOTED_ASSIGN)) {
    const why = moves(m[1].toUpperCase(), valueAt(text, m.index + m[0].length), m.index);
    if (why) return why;
  }
  for (const m of text.matchAll(GIT_ENV_SPLIT)) {
    for (const a of m[2].matchAll(SH_ASSIGN)) {
      const why = moves(a[1].toUpperCase(), valueAt(m[2], a.index + a[0].length), m.index);
      if (why) return why;
    }
  }
  for (const m of text.matchAll(SET_ENV_QUOTED)) {
    const why = moves(m[1].toUpperCase(), '', m.index);
    if (why) return why;
  }
  if (PARAM_PRINTF_V.test(outside) || Array.from(outside.matchAll(PARAM_NAME)).some((m) => verbBefore(segmentInfo(m.index), 'readAt', SH_READ_VERB, m.index))) return refuse('GIT_CONFIG_PARAMETERS or GIT_CONFIG_KEY the shell fills in, which the guard cannot read');
  // GIT_CONFIG_KEY_n: its value, from the original text; a key the shell fills in, or built by a command, cannot be read
  for (const m of text.matchAll(GIT_ENV_KEY_SET)) {
    const value = m[2].replace(/^-Value[\s]*/i, '');
    if (value === '' || NON_LITERAL.test(value) || /^[\x22\x27]?$/.test(value)) { if (NON_LITERAL.test(value) || m[1] === '' || /\D/.test(m[1])) return refuse('GIT_CONFIG_KEY the shell fills in, which the guard cannot read'); continue; }
    if (ENV_KEY_RUNS(value)) return refuse(`GIT_CONFIG_KEY (${value})`);
  }
  for (const m of text.matchAll(/GIT_CONFIG_PARAMETERS[\x22\x27\s]{0,3}(?:\+?=|,|-Value)[\x22\x27\s]{0,3}([^;&|\n]{0,300})/gi)) {
    if (PARAM_NON_LITERAL.test(m[1])) return refuse('GIT_CONFIG_PARAMETERS the shell fills in, which the guard cannot read');
  }
  if (/GIT_CONFIG_PARAMETERS/i.test(text)) for (const m of text.matchAll(PARAM_PIECE)) { const key = m[1].split('=')[0]; if (ENV_KEY_RUNS(key)) return refuse(`GIT_CONFIG_PARAMETERS (${key})`); }
  for (const call of text.matchAll(GIT_CALL)) {
    const tail = call[1], words = tail.trim().split(/\s+/).map((w) => w.replace(/^[\x22\x27]|[\x22\x27]$/g, ''));
    let k = 0, at = 0;
    for (; k < words.length && words[k].startsWith('-'); k++) {
      const w = words[k], flag = w.replace(/=.*/, '');
      at = tail.indexOf(w, at);
      if (/^--(?:git-dir|work-tree|exec-path|super-prefix)$/.test(flag) && !(flag === '--exec-path' && !w.includes('='))) { // (--exec-path alone only prints the folder)
        const value = valueAt(tail, w.includes('=') ? at + flag.length + 1 : at + w.length + (/^\s*/.exec(tail.slice(at + w.length))?.[0].length ?? 0));
        if (!(flag === '--git-dir' && OWN_GIT_DIR.test(value))) return refuse(`git ${flag}`);
      }
      if (w === '-c' || /^-c.+/.test(w)) {
        const cfg = w === '-c' ? words[k + 1] ?? '' : w.slice(2);
        const eq = cfg.indexOf('='), key = eq < 0 ? cfg : cfg.slice(0, eq), value = eq < 0 ? '' : cfg.slice(eq + 1);
        if (/[$\x60]/.test(key)) return refuse('a git -c key the shell fills in, which the guard cannot read');
        if (/^(?:include\.path|includeif\..*\.path)$/i.test(key) && !SWITCH.test(value)) return refuse(`git -c ${key}`);
      }
      if (GIT_OPTION_VALUE.test(w) && !w.includes('=')) k++;
    }
    if (words[k] === 'config') {
      const rest = words.slice(k + 1);
      if (rest.some((x) => /^--(?:get|get-all|get-regexp|get-urlmatch|unset|unset-all|list|show-origin)$|^-l$/.test(x))) continue;
      const pos = rest.filter((x) => !x.startsWith('-'));
      for (let n = 0; n + 1 < pos.length; n++) {
        if (/^(?:include\.path|includeif\..*\.path)$/i.test(pos[n]) && !SWITCH.test(pos[n + 1])) return refuse(`git config ${pos[n]}`);
      }
    }
  }
  return null;
}
const gitEnv = (raw) => rawAndJoined(gitEnvOne)(raw);
// the layers of -c strings (PR 323's reading), each judged by gitEnv as if typed
function peeledGitEnv(raw) {
  if (!HAS_C_FLAG.test(raw)) return null;
  const { found, over } = layeredCommands(raw);
  if (over && /GIT_|HOME|USERPROFILE|git/i.test(raw)) return GIT_ENV_REFUSED;
  for (const inner of found) {
    const why = gitEnv(ansiRead(inner)) ?? gitEnv(inner);
    if (why) return why;
  }
  return null;
}
const GIT_ENV_REFUSED = 'a -c string nested deeper than the guard reads, in a command that sets what git reads (#5141): write the command out';
function gitHides(w, i, j, role, text) {
  for (let k = 0; k < i; k++) if (configEnvAlias(w[k])) return `${w[k].split('=')[0]} before git: ${ALIASES}`;
  for (let k = i + 1; k < j; k++) {
    const o = w[k];
    const cfg = o === '-c' || o === '--config-env' ? (w[k + 1] ?? '') : /^--config-env=/.test(o) ? o.slice(13) : null;
    if (cfg !== null && ALIAS_KEY.test(cfg)) return `git ${o.split('=')[0]} ${cfg.split('=')[0]}: ${ALIASES}`;
  }
  const runs = gitRuns(w, i, j, role, text); // #4661 L1: a setting or variable that runs a command
  if (runs) return runs;
  const sub = w[j];
  if (sub === undefined) return null;
  // #5251: the external programs that push or serve pushes, in any case (an external program runs by any case on a case-insensitive
  // file system)
  const external = pushProgram(sub.toLowerCase(), w.slice(j + 1), role);
  if (external) return `git ${sub}: ${external}`;
  if (sub === 'config') {
    // git config [--global] alias.x <value>, git config set alias.x <value>: a key followed by a value is a write
    const args = stopArgs(w.slice(j + 1)); // to a redirection: --get alias.c 2>/dev/null reads
    const pos = args.filter((x) => !x.startsWith('-'));
    if (pos.some((x, k) => ALIAS_KEY.test(x) && pos[k + 1] !== undefined)) return `git config writing an alias or include: ${ALIASES}`;
    // #5111: core.hooksPath has every later git call run its hooks from the folder named (a read or a removal may name it)
    const reading = args.some((x) => CONFIG_READ.test(x)) || /^(?:get|list|unset)$/.test(pos[0] ?? '');
  }
  if (sub === 'send-pack' || sub === 'http-push') return `git ${sub} pushes past the branch rules: push with git push, ${NAME_IT}`;
  // #4847: git's own subcommands are case-sensitive, but an external git-<name> program runs by any case on a case-insensitive file
  // system (Windows, the Mac's default): git HTTP-PUSH runs git-http-push.exe
  if (sub.toLowerCase() === 'http-push') return `git ${sub} pushes past the branch rules: push with git push, ${NAME_IT}`;
  // #4661 S1: a subcommand the shell fills in can be push (S=push; git $S origin $B), for every role
  if ((isFilled(sub) || /[$`%]/.test(sub)) && isCommandWord(w, i)) return `git ${sub}: a subcommand the shell fills in can push past the branch rules: name the subcommand`;
  if (!readOnlySeat(role)) return null;
  if (RO_GIT_WRITES.has(sub) || (sub === 'hash-object' && w.slice(j + 1).some((x) => /^-[^-]*w/.test(x)))) return `git ${sub}: ${readsOnly(role)}`;
  // git as the command: first in its segment, or after assignments, launchers (sudo git ci) and $( (x=$(git ci))
  if (isCommandWord(w, i) && !GIT_COMMANDS.has(sub)) { // as written (#4833): git's own names are case-sensitive
    return `git ${sub} is not a git command (an alias, or a word the shell fills in): a ${role} runs git subcommands by their own names; ${readsOnly(role)}`;
  }
  return null;
}

// gh api (#4638): a call that writes, by an explicit method other than GET or HEAD or by a body (-f, -F, --field,
// --raw-field, --input make gh send POST), merges (pulls/<n>/merge, merges), moves refs (git/refs) or commits (contents,
// update-branch) past gh pr merge: every role but the lead. A graphql query given inline with no mutation in it is a read.
// gh alias set / import renames a command (gh m for pr merge) the same way.
// gh api's options: the long ones taking a value, the boolean ones; a short flag bundles as pflag reads it (-iX PUT,
// -iXPUT, -X=PUT). An option it does not know is judged a write (fail closed: it may take a value and shift the endpoint).
const GH_API_LONG_VALUE = new Set(['--header', '--jq', '--template', '--hostname', '--cache', '--preview']);
const GH_API_LONG_BOOL = new Set(['--paginate', '--slurp', '--include', '--silent', '--verbose', '--allow-escape-sequences', '--help']);
const GH_WRITES = 'gh api that writes (a method other than GET, or -f/-F/--input fields, which make gh POST) can merge, move a branch or commit past the merge rule: read with GET, comment with gh pr comment or gh pr review, and ' + LEAD_MERGES;
function ghApiWrites(w, j) {
  let method = null, body = false, unseen = false, endpoint = null;
  const fields = [];
  for (let k = j + 1; k < w.length; k++) {
    const x = w[k];
    if (/^\d*[<>]/.test(x)) continue; // a redirection
    if (x.startsWith('--')) {
      const eq = x.indexOf('='), name = eq < 0 ? x : x.slice(0, eq);
      const val = () => (eq < 0 ? (w[++k] ?? '') : x.slice(eq + 1));
      if (name === '--method') method = val();
      else if (name === '--field' || name === '--raw-field') { body = true; fields.push(val()); }
      else if (name === '--input') { body = true; unseen = true; val(); }
      else if (GH_API_LONG_VALUE.has(name)) val();
      else if (!GH_API_LONG_BOOL.has(name)) return true;
      continue;
    }
    if (x.startsWith('-') && x.length > 1) {
      for (let c = 1; c < x.length; c++) {
        const letter = x[c];
        if (letter === 'i') continue; // --include, the one boolean short flag
        const rest = x.slice(c + 1).replace(/^=/, '');
        const val = rest !== '' ? rest : (w[++k] ?? '');
        if (letter === 'X') method = val;
        else if (letter === 'f' || letter === 'F') { body = true; fields.push(val); }
        else if (!'Hqtp'.includes(letter)) return true;
        break;
      }
      continue;
    }
    endpoint ??= x;
  }
  if (/^(?:https?:\/\/[^/]+(?:\/api)?)?\/?graphql$/i.test(endpoint ?? '')) {
    // a read only with its query readable here: given inline (not a file or stdin), not a value the shell fills in (no
    // { in it), and no mutation anywhere
    const query = fields.filter((f) => /^query=/i.test(f));
    return unseen || query.length === 0 || fields.some((f) => /=@/.test(f)) || query.some((f) => !f.includes('{'))
      || w.slice(j + 1).some((x) => /\bmutation\b/i.test(x));
  }
  return method !== null ? !/^(?:get|head)$/i.test(method) : body;
}

// #4661 (PR 107 review S1, L1, L2): more ways past the push, commit and merge rules.
// - S1, every role: a git call whose subcommand the shell fills in (S=push; git $S origin $B: any, branch named or not)
//   or that is no git command (an alias already in a config file: git p origin main) and names main/master or a
//   protected branch later (read where a shell runs it, so echo "git is on main" is text); git
//   subtree push to one; and any write to a git config file (.git/config, a worktree's config, ~/.gitconfig,
//   ~/.config/git/config, /etc/gitconfig), which can add an alias. A git setting or variable that runs a command which
//   pushes (git -c core.pager='git push origin HEAD:main' log) too.
// - L1, read-only roles: no git setting or variable that runs a command (core.pager and pager.* other than a plain pager
//   or a switch, core.sshCommand, core.editor, diff.external, textconv, filter, credential.helper, gpg.program, merge
//   drivers, fsmonitor, hooksPath; GIT_PAGER/PAGER other than a plain pager, GIT_EXEC_PATH, GIT_SSH*, GIT_EXTERNAL_DIFF,
//   GIT_EDITOR, EDITOR ...; --exec-path=<dir>), and no git subtree push, add, merge or pull.
// - L2, every role but the lead: gh extension install / upgrade / exec, a gh word that is no gh command (an installed
//   extension or an alias runs its own code: gh merge 5), gh repo sync <repo> (moves a branch on GitHub), gh workflow run.
// A brace group with no space in it outside quotes (${S}, gh's {owner}) is read without its braces by the git and gh
// scans, or the brace ends the segment and hides the words after it (git ${S} origin main).
// PR 111 review R1: a group bash and zsh expand ({main,}, {a,b}, {1..3}) is never unbraced: it becomes a word the shell
// fills in ($BRACE_GROUP), so a push naming it blocks as a shell-filled branch, as git push origin $B does
// (no brace: the text as it is, one cheap test instead of a pass over a long command)
const BRACE_AT = new RegExp(String.raw`${QUOTED}|\{([^\s{}"']*)\}`, 'y');
const unbrace = (t) => (!String(t ?? '').includes('{') ? String(t ?? '') : replaceQuoted(String(t ?? ''),
  (m, inner) => (inner === undefined ? m : /,|\.\./.test(inner) ? '$BRACE_GROUP' : inner), BRACE_AT));
// word i is the command: first in its segment, or after assignments, launchers (sudo git p) and $( (x=$(git p)); after
// any launcher or a shell that runs the rest (timeout 30 git, sudo -u x gh, cmd /c git, B2)
const RUNS_REST_SHELL = new Set(['cmd', 'pwsh', 'powershell']);
const isCommandWord = (w, i) => w.slice(0, i).every((x) => ASSIGNMENT.test(x) || LAUNCHERS.has(cmdName(x)) || SHELL_KEYWORD.has(x))
  || /(?:^|=)\$$/.test(w[i - 1] ?? '') || w.slice(0, i).some((x) => LAUNCHERS.has(cmdName(x)) || RUNS_REST_SHELL.has(cmdName(x)));
// the protected branch one of words names (src:dst's dst, +, refs/heads/ dropped), or null
const namesBranch = (words, hit) => words.filter((x) => !x.startsWith('-'))
  .map((x) => destination(x, false).replace(/^(?:refs\/)?heads\//, '')).find(hit) ?? null;
// protectedPush's test for git subtree push (in the same every-quoted-string scan as git push): the protected branch, or
// a word the shell fills in
function subtreePush(w, j, hit) {
  if (w[j] !== 'subtree') return null;
  const from = w.indexOf('push', j + 1) + 1;
  if (from === 0) return null;
  const words = stopArgs(w.slice(from)); // a redirection is no branch (2>$null)
  return words.find((x) => x.includes('$')) ?? namesBranch(words, hit);
}
// A git call where git is the command, whose subcommand the shell fills in or is no git command (an alias), naming a
// protected branch later. Read where a shell runs it (runnerArg), not in every quoted string: echo "git is on main" is text.
function aliasPush(w, i, j, hit) {
  const sub = w[j];
  if (sub === undefined || !isCommandWord(w, i)) return null;
  // as written (#4833): git runs its own commands by their exact names, but finds an alias in any case, so PUSH is an
  // alias named push, not git push
  if (!isFilled(sub) && !/[$`%]/.test(sub) && GIT_COMMANDS.has(sub)) return null;
  // B4: a branch the shell fills in counts too, as for git push (not HEAD or --all: git lg --all is a log alias)
  const words = stopArgs(w.slice(j + 1));
  const branch = words.filter((x) => !x.startsWith('-')).find((x) => x.includes('$')) ?? namesBranch(words, hit);
  return branch ? `${ALIAS_MARK}${sub}${ALIAS_MARK}${branch}` : null;
}
// protectedPush's second scan (text already unbraced), where a shell runs it: aliasPush, then the commands of the call's
// command-running settings (valuesPush). One pass for both, and none when no git word is in the text (PR 111 r2: a
// 600 KB command took about six unbrace-and-scan passes, past the guard's time budget)
// (r3-1: cmdName reads a command word without its quotes, so g""it and 'gi''t' are git too)
const GIT_WORD = /g\W*i\W*t/i;
function hiddenPushes(text, hit, list, hitCache) {
  if (!GIT_WORD.test(text) && !/[$%]/.test(text)) return null;
  // #4826: a filled program, then a word that is no git command but could name one (an alias set by an earlier statement
  // or in the environment, xargs' {}), then a protected branch: as the literal git rule (aliasPush). A script or a path
  // is no such word, nor what follows a PowerShell assignment. The last branch named is read once per segment (linear)
  const lastNamed = new WeakMap();
  const unknownFilled = (w, i) => {
    if (!filledName(w[i]) || w[i].endsWith('=')) return -1;
    const read = filledOptions(w, i);
    const word = read === -1 ? undefined : w[read.j];
    if (word === undefined || (word !== '{}' && !BARE.test(word)) || GIT_COMMANDS.has(word)) return -1;
    if (!lastNamed.has(w)) lastNamed.set(w, w.findLastIndex((x) => namesBranch([x], hit) !== null));
    return lastNamed.get(w) > read.j && isProgram(w, i) ? read.j : -1;
  };
  return scanCommands(text, GIT, (w, i) => {
    if (filledName(w[i])) {
      const j = unknownFilled(w, i);
      const named = j < 0 ? null : namesBranch(stopArgs(w.slice(j + 1)), hit);
      return named && `${FILLED_MARK}${w[i]}${FILLED_MARK}${ALIAS_MARK}${w[j]}${ALIAS_MARK}${named}`;
    }
    const j = gitSub(w, i);
    return aliasPush(w, i, j, hit) ?? valuesPush(w, i, j, list, text);
  }, runnerArg, (w, name, i) => GIT.has(name[i]) || unknownFilled(w, i) >= 0, false, false, undefined, hitCache);
}
const RUNS_ENV = /^(GIT_EXTERNAL_DIFF|GIT_SSH|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_ASKPASS|SSH_ASKPASS|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PROXY_COMMAND|EDITOR|VISUAL|GIT_PAGER|PAGER)=(.*)$/is;
const SWITCH = /^(?:true|false|yes|no|on|off|[01])?$/i;
// a config key whose value git runs as a command (alias and include are gitHides' own)
// (a switch or an empty value runs nothing: core.fsmonitor=false, credential.helper= clears the helpers)
const HOOKS_SETTING = /^core\.hookspath$/i;
const HOOKS_SETTING_WHY = (setting) => `${setting} points git at another folder of hooks, which run unjudged in every call: a squad seat never sets it (#5138). Hooks are Ahmed's: cb ask`;
function keyRuns(key, value, isEnv) {
  if (HOOKS_SETTING.test(key) && (isEnv || value !== '')) return true; // a folder of hooks, even one named false (#5138)
  if (!isEnv && SWITCH.test(value)) return false;
  if (/^core\.pager$/i.test(key) || /^pager\./i.test(key)) return isEnv || !PAGER_OK.test(value);
  return !ALIAS_KEY.test(key) && (GIT_RUNS_KEY.test(key) || /\.driver$/i.test(key));
}
// GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> pairs and GIT_CONFIG_PARAMETERS ('key=value' or 'key'='value', space apart)
// among the assignments before git: [key, value] each
function configEnvPairs(before) {
  const vars = new Map();
  for (const x of before) {
    const m = /^(GIT_CONFIG_(?:KEY|VALUE)_\d+|GIT_CONFIG_PARAMETERS)=(.*)$/is.exec(x);
    if (m) vars.set(m[1].toUpperCase(), m[2]);
  }
  const out = [];
  for (const [k, v] of vars) {
    const n = /^GIT_CONFIG_KEY_(\d+)$/.exec(k);
    if (n) out.push([v, vars.get(`GIT_CONFIG_VALUE_${n[1]}`) ?? '']);
  }
  for (const m of (vars.get('GIT_CONFIG_PARAMETERS') ?? '').matchAll(/'([^'=]*)(?:=([^']*)'|'(?:='([^']*)')?)/g)) {
    out.push([m[1], m[2] ?? m[3] ?? '']);
  }
  return out;
}
// git's words w, git at i, its subcommand at j: the settings and variables of this call whose value git runs as a
// command, [setting, value] each: assignments before git, GIT_CONFIG_* pairs, -c / --config-env (an env value unknown:
// ''), --exec-path=, and (PR 111 review B1, L1-persist) a key git config writes for every later call
function runsValues(w, i, j) {
  const found = [];
  for (let k = 0; k < i; k++) {
    const m = RUNS_ENV.exec(w[k]);
    if (m && !(/PAGER$/i.test(m[1]) && PAGER_OK.test(m[2]))) found.push([m[1], m[2]]);
  }
  for (const [key, value] of configEnvPairs(w.slice(0, i))) if (keyRuns(key, value, false)) found.push([key, value]);
  for (let k = i + 1; k < j; k++) {
    const o = w[k];
    if (/^--exec-path=/i.test(o)) found.push(['--exec-path', o.slice(12)]);
    const isEnv = o === '--config-env' || /^--config-env=/.test(o);
    const cfg = o === '-c' || o === '--config-env' ? (w[k + 1] ?? '') : /^--config-env=/.test(o) ? o.slice(13) : null;
    if (cfg === null) continue;
    const eq = cfg.indexOf('='), key = eq < 0 ? cfg : cfg.slice(0, eq), value = eq < 0 ? '' : cfg.slice(eq + 1);
    if (keyRuns(key, value, isEnv)) found.push([key, isEnv ? '' : value]);
  }
  if (w[j] === 'config') {
    // git config [--global] <key> <value>, git config set <key> <value>: a key followed by a value is a write
    const pos = stopArgs(w.slice(j + 1)).filter((x) => !x.startsWith('-'));
    for (let k = 0; k + 1 < pos.length; k++) if (keyRuns(pos[k], pos[k + 1], false)) found.push([`git config ${pos[k]}`, pos[k + 1]]);
  }
  return found;
}
// git runs such a value through a shell (and a trailing # makes git's own arguments a comment), so the value is judged
// as a command by the same rules: the branch rules for main/master, then the role's (B1: git pu""sh, an alias, $S)
// N1 (PR 111 r2): a value the shell fills in or decodes ($'...\x69...', $(...), $VAR, a backtick) cannot be read here
// (a $HOME/ or $USERPROFILE\ path start is read as the home folder, unless the command names HOME or USERPROFILE any
// other way: GIT_SSH_COMMAND="ssh -i $HOME/.ssh/key" passes. PR 111 r3-3: any other mention, not a list of setters
// (HOME+=, read -r HOME, printf -v HOME, for HOME in, Set-Variable -Name HOME, $env:HOME); case-sensitive and not a
// path segment, so /home/ubuntu and "home page" keep the exemption, and $home/ is no exemption)
const HOME_NAMED = /(?<![$\w{/\\.])(?:HOME|USERPROFILE)\b(?![/\\.])/;
// (#4729: a name is the same name quoted, escaped, continued or in braces (HO""ME, \HOME, HO`ME, {HOME,x}), so a copy of
// the text without those is read too. Reads are written $HOME first, with a default or a trim too (${HOME:-/tmp}): they
// set nothing. PowerShell reads a variable's name in any case, from any part of the command, and matches * ? [ against
// it, so these count too, outside message text: a brace expansion inside a word (H{O,}ME); a setter anywhere with home
// anywhere; home or a wildcard on the variable: or env: drive; a wildcard after a setter or Get-Variable in its
// statement; and, with a setter anywhere, a quoted wildcard name ($n='hom*'). Blocking too much is the accepted cost)
// (#4729, PR 132 re-read: $'...' and $"..." leave no dollar sign in the word bash builds. The dollar goes with the quote,
// and in a text with a $' its numeric escapes are decoded anywhere, with no pairing of quotes, so an earlier $' that
// opens nothing cannot hide the real one. Decoding too much only adds a block)
const ANSI_NUMBER = /\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3}))/g;
const ansiChar = (all, x, u, long, oct) => {
  const n = parseInt(x ?? u ?? long ?? oct, oct === undefined ? 16 : 8);
  return n <= 0x10ffff ? String.fromCodePoint(n) : all;
};
const plainQuotes = (t) => (t.includes("$'") ? t.replace(ANSI_NUMBER, ansiChar) : t).replace(/\$(?=["'])/g, '');
const unquotedText = (t) => plainQuotes(t.replace(/\$(?:HOME|USERPROFILE|\{(?:HOME|USERPROFILE)\})(?=[\\/])/g, '')
  .replace(/\$\{(HOME|USERPROFILE)(?:\}|(?=:?[-+]|[#%]))/g, '$$$1 ').replace(/[\\`]\r?\n/g, '')).replace(/["'`\\^]/g, '');
const bareText = (t) => unquotedText(t).replace(/[{},]/g, ' ');
// a word bash or zsh may expand into the name: braces with a list or a range, touching a letter or another brace group
// ({HO,X}{ME,Y}); each word is read once
const braceWord = (word) => {
  if (!word.includes('{')) return false;
  const w = word.replace(/\$\{[^{}]*\}/g, '$');
  return w.includes('{') && w.includes('}') && (w.includes(',') || w.includes('..')) && /[\w}]\{|\}[\w{]/.test(w);
};
const SETTERS = 'set-variable|new-variable|remove-variable|set-item|new-item|setenvironmentvariable|set|sv|nv|rv|si|ni';
const PS_SETTER = new RegExp(String.raw`(?<![\w-])(?:${SETTERS})(?![\w-])`, 'i');
const PS_REACH = new RegExp(String.raw`(?<![\w-])(?:${SETTERS}|get-variable|gv)(?![\w-])`, 'i');
const ANY_CASE_HOME = /(?<![\w$])(?:home|userprofile)\b(?![/\\.])/i;
const DRIVE_HOME = /\b(?:variable|global|script|local|private|env):\/?(?:home|userprofile)\b(?![/.])/i;
// (#4737: ('HO'+'ME') is HOME, so the text with its + joins closed up is read too; the blanks around + are bounded, so
// the join stays linear)
const joinedStrings = (t) => t.replace(/[ \t]{0,4}\+[ \t]{0,4}/g, '');
const DRIVE_WILD = /\b(?:variable|env):\/?[\w-]*[*?[]/i;
const QUOTED_WILD = /(["'])(?=[\w\]]{0,32}[*?[])[\w*?[\]]{1,32}\1/;
// a statement keeps its pipeline (gv hom* | sv); a quoted ; ends none. Each is read once from its first setter: linear
const NAME_STATEMENT = new RegExp(String.raw`(?:${QUOTED}|\\.|[^;&\n"'\\])+`, 'g');
const wildAfterSetter = (statement) => {
  const t = bareText(statement);
  const m = PS_REACH.exec(t);
  return !!m && /[*?[]/.test(t.slice(m.index + m[0].length).replace(/\$\?/g, ''));
};
function namesHome(text) {
  if (HOME_NAMED.test(text)) return true;
  const bare = bareText(text);
  if (HOME_NAMED.test(bare) || DRIVE_HOME.test(bare)) return true;
  const code = joinLines(stripMessages(text));
  const loose = bareText(code);
  // (#4737: {HO,X}$(){ME,Y} has side-by-side groups once the empty expansion is out of the way)
  if (unquotedText(code).replace(EMPTIES, '').split(/\s+/).some(braceWord) || DRIVE_WILD.test(loose)) return true;
  if (PS_SETTER.test(loose) && (ANY_CASE_HOME.test(loose) || ANY_CASE_HOME.test(joinedStrings(loose)) || QUOTED_WILD.test(code))) return true;
  return (code.match(NAME_STATEMENT) ?? []).some(wildAfterSetter);
}
// (the command is read only when a value has such a path start, once per text: nested values stay linear, r3-2)
const homeNamed = new Map();
function filledValue(value, text) {
  if (!/[$`]/.test(value)) return false;
  const rest = value.replace(/\$(?:HOME|USERPROFILE|\{(?:HOME|USERPROFILE)\})(?=[\\/])/g, '');
  if (rest === value || /[$`]/.test(rest)) return true;
  const key = String(text ?? '');
  if (!homeNamed.has(key)) {
    if (homeNamed.size >= 256) homeNamed.clear();
    homeNamed.set(key, namesHome(key));
  }
  return homeNamed.get(key);
}
function valueRuns(setting, value, role, text) {
  if (filledValue(value, text)) return `${setting} runs a command the shell fills in (${value.slice(0, 60)}), which the guard cannot read: write the command out`;
  const branch = protectedPush(value, ['main', 'master']);
  if (branch) return `${setting} runs a command git starts: ${pushReason(branch)}`;
  const why = checkRole(value, role);
  return why ? `${setting} runs a command git starts: ${why}` : null;
}
// git's words w, git at i, its subcommand at j: why a setting or variable that runs a command (or a read-only role's
// subtree write) may not run, or null
function gitRuns(w, i, j, role, text) {
  const found = runsValues(w, i, j);
  for (const [setting, value] of found) {
    if (role && HOOKS_SETTING.test(setting.replace(/^git config /i, ''))) return HOOKS_SETTING_WHY(setting);
    const why = value && valueRuns(setting, value, role, text);
    if (why) return why;
  }
  if (!readOnlySeat(role)) return null;
  if (found.length) return `${found[0][0]} makes git run a command: ${readsOnly(role)}`;
  const write = w[j] === 'subtree' && w.slice(j + 1).find((x) => /^(?:push|add|merge|pull)$/.test(x));
  return write ? `git subtree ${write}: ${readsOnly(role)}` : null;
}
// protectedPush's test for those values (CB_PROTECTED_BRANCHES too): the protected branch a value's command pushes
// (a value the shell fills in is returned as such, so it blocks as a filled branch: N1)
function valuesPush(w, i, j, list, text) {
  for (const [, value] of runsValues(w, i, j)) {
    const branch = value && (filledValue(value, text) ? value : protectedPush(value, list));
    if (branch) return branch;
  }
  return null;
}
// the block reason for an aliasPush hit (PR 111 review: not "git push", which misleads for git co main)
const ALIAS_MARK = '\u0001';
function aliasReason(hitText) {
  const [, sub, branch] = hitText.split(ALIAS_MARK);
  const what = branch.includes('$') ? `a branch the shell fills in (${branch})` : `protected branch ${branch}`;
  return `git ${sub} is not a git command (an alias, or a word the shell fills in) and names ${what}; an alias can push it past the branch rules: run the git command by its own name, e.g. git checkout ${branch.includes('$') ? 'main' : branch}`;
}
// a git config file as a path, any separator (one worktree or module folder name, with no separator in it, so a long
// path is read once from each start)
// #5111: and what else makes git read other settings or run code: a hooks folder, and the two in the folder GIT_DIR,
// GIT_COMMON_DIR or git rev-parse names. The quote after a name may be escaped (inside a quoted command line); its
// backslashes are read from the first of their run, so a long run stays linear
// (#5125: a comma starts and ends a name too)
const PATH_LEAD = String.raw`(?:^|[\s\x22\x27=:(\\/~<>,])`;
const PATH_END = String.raw`(?=[\s\x22\x27;&|)<>,\x60]|(?<!\\)\\+[\x22\x27]|$)`;
const GIT_PIECE = String.raw`(?:(?:worktrees|modules)[\\/]+[^\s\x22\x27;&|)>\\/]+[\\/]+)?(?:(?:config(?:\.worktree)?|hooks)` + PATH_END + String.raw`|hooks(?=[\\/]))`;
const GIT_DIR_VALUE = String.raw`(?:\$\{?(?:env:)?|[%!])GIT_(?:COMMON_)?DIR(?!\w)(?:[:+?=#%-][^}\s\x22\x27]{0,100})?[}%!]?[\x22\x27]?[\\/]+`;
const GIT_DIR_ASKED = String.raw`rev-parse[ \t]+(?:--[\w=-]{1,40}[ \t]+){0,4}(?:--git-path[ \t]+(?:config|hooks)(?![\w.-])|--(?:absolute-git-dir|git-common-dir|git-dir)[ \t]*[)\x60](?:[\x22\x27]?[\\/]+|[ \t]+(?:-ChildPath[ \t]+)?[\x22\x27]?|[ \t]*\+[ \t]*[\x22\x27]?[\\/]*)` + GIT_PIECE + ')';
const GIT_CONFIG_FILE = new RegExp(PATH_LEAD + String.raw`(?:(?:\.git\.*|git~\d)[\\/]+` + GIT_PIECE + String.raw`|(?:\.gitconfig|\.config[\\/]+git[\\/]+config|gitconfig)` + PATH_END + ')|' + GIT_DIR_VALUE + GIT_PIECE + '|' + GIT_DIR_ASKED, 'i');
// PR 324 review 2: a path built from what git rev-parse names as the git folder, however it is joined (Join-Path, Combine, +,
// -ChildPath before -Path): the segment asks for the folder and has config or hooks as a path piece
const GIT_DIR_ANY = /rev-parse[ \t]+(?:--[\w=-]{1,40}[ \t]+){0,4}--(?:absolute-git-dir|git-common-dir|git-dir)(?![\w-])/i;
const GIT_PIECE_WORD = new RegExp(String.raw`(?:^|[\s\x22\x27\\/+,(=:])` + GIT_PIECE, 'i');
const gitDirJoined = (t) => GIT_DIR_ANY.test(t) && GIT_PIECE_WORD.test(t);
const GIT_CONFIG_WRITE = 'a write to a git config file (.git/config, ~/.gitconfig and the like), a hooks folder (.git/hooks) or a .git file can add an alias or include that renames a git subcommand past the commit, push and merge rules, or run code in a later git call: change a setting with git config (never alias.*, include.* or core.hooksPath); one that needs the file itself: cb ask';
// (config, hooks or .git with quote pairs or backslashes inside, as unhide reads it; one cheap test, not an unhide pass
// per command)
const GIT_FILE_HINT = /c\W*o\W*n\W*f\W*i\W*g|h\W*o\W*o\W*k\W*s|\.[\x22\x27\x5c\x60^]{0,4}g[\x22\x27\x5c\x60^]{0,4}i[\x22\x27\x5c\x60^]{0,4}t(?!\w)/i;
// #5111: a worktree's or submodule's .git is a file that names the folder git works from, so putting one down reaches
// the config and hooks by another road. Removing a clone's .git folder, copying it away or leaving it out of a copy
// does not. A redirect, or a program that writes any file it names, counts wherever .git stands; one that copies or
// moves, only where .git is where it goes: the last argument, or after -Destination
const DOT_GIT = new RegExp(PATH_LEAD + String.raw`\.git\.*` + PATH_END, 'i');
const PUTS_ANY = new RegExp(String.raw`(?<![\w.-])(?:tee|gtee|tee-object|truncate|gtruncate|set-content|sc|add-content|ac|out-file|new-item|ni|clear-content|clc|mklink|junction)(?:\.exe|\.cmd)?(?![\w.\\/-])`, 'i');
const PUTS_LAST = new RegExp(String.raw`(?<![\w.-])(?:cp|gcp|mv|gmv|ln|gln|install|ginstall|rsync|scp|ditto|copy|copy-item|cpi|move|move-item|mi|ren|rename-item|rni|robocopy|xcopy)(?:\.exe|\.cmd)?(?![\w.\\/-])`, 'i');
// (matched from a word's start only, so a long word is read once)
// a call that puts a file down by name: .NET's, a script's write call, an open for writing
const PUTS_BY_CALL = /(?:write|append)(?:all)?(?:text|bytes|lines|file(?:sync)?)|write_(?:text|bytes)|streamwriter|createtext|openwrite|appendtext|(?<!\w)open\([^)\r\n]{0,300},[ \t]*[\x22\x27][wax]/i;
const GIT_DESTINATION = new RegExp(String.raw`(?<![^\s\x22\x27])(?:-dest[a-z]{0,8}(?::|[ \t]+)|of=)[\x22\x27\x5c]{0,4}(?:[^\s\x22\x27]*[\\/])?\.git\.*` + PATH_END, 'i');
// what a segment's last argument is not: what a copy leaves out, an input or a PowerShell common parameter's value
const LEFT_OUT = /(?<![\w.-])(?:--?exclude(?:-dir)?[ \t=:]+|\/x[df][ \t]+|-(?:erroraction|ea|warningaction|wa|informationaction|errorvariable|ev|outvariable|ov)[ \t:]+)\S+|<[ \t]*[^\s<]*/gi;
// a switch, a cmd switch, or what only closes a group or a string
const NOT_AN_ARGUMENT = /^(?:-|\/[a-z?](?::\S*)?$)|^[)}\x22\x27\x60]*$/i;
const namesDotGit = (t) => forms(t).some((f) => DOT_GIT.test(f));
function putsDotGit(seg) {
  const t = seg.replace(LEFT_OUT, ' ').replace(REDIRECT_TARGET, ' ');
  if (!namesDotGit(t)) return false;
  if (PUTS_ANY.test(t) || IN_PLACE.test(t) || PUTS_BY_CALL.test(t) || GIT_DESTINATION.test(t)) return true;
  if (!PUTS_LAST.test(t)) return false;
  const words = t.split(/\s+/), comment = words.findIndex((w) => w.startsWith('#'));
  return namesDotGit(` ${words.slice(0, comment < 0 ? words.length : comment).findLast((w) => !NOT_AN_ARGUMENT.test(w)) ?? ''}`);
}
// per segment, like the fence: the segment names a git config file or hook and redirects into it or has a writer, or
// puts a .git file down (not git: git config's own writes are gitHides'); the joined text is judged as well as the raw
// lines (rawAndJoined)
// #5086: and an inline script's statements, as the fence reads them
function gitConfigFileWrite(raw, shell = null) {
  const why = pwshToo(rawAndJoined(gitConfigFileWriteOne))(raw);
  if (why) return why;
  // #4835: and each fenced git file a glob in the command could match (GIT_FILE_HINT would not see .git/con*)
  const globby = globbed(raw, (t) => pwshToo(rawAndJoined(gitConfigFileWriteOne))(t), GIT_CONFIG_WRITE, shell);
  if (globby || !GIT_FILE_HINT.test(raw)) return globby;
  const marked = codeMarked(raw);
  return marked ? gitConfigFileWriteOne(marked, true) : null;
}
function gitConfigFileWriteOne(command, statements = false) {
  if (!GIT_FILE_HINT.test(command)) return null;
  const text = stripMessages(command).replace(URL_WORD, ' ').replace(NOCLOBBER, '> ').replace(BOTH_TO, '> ').replace(GIT_DIR_PIPED, '$1');
  // the fence's spellings of a path: quote pairs and a backslash inside a word, ./ and seg/../ folded (.git/con""fig)
  const named = (t) => forms(t).some((f) => GIT_CONFIG_FILE.test(f)) || gitDirJoined(t);
  const target = (t) => named(t) || namesDotGit(t);
  if (!statements && sedWritesTo(text, target)) return GIT_CONFIG_WRITE;
  const judge = statements ? statementJudge(named, target(text)) : null;
  // #5097: a quoted or escaped target as the whole word, which a segment's cut at a quoted separator would hide
  if (!statements && spelledRedirect(text, spelledAs(GIT_FILE_HINT, target))) return GIT_CONFIG_WRITE;
  // #5111: and with a quoted word that holds a separator held together
  return (statements ? [text] : heldViews(text, true)).some((view) => segmentsWriteGit(view, named, target, judge)) ? GIT_CONFIG_WRITE : null;
}
// does a segment of this reading write what named() or target() names? judge: the statements of an inline script
function segmentsWriteGit(text, named, target, judge) {
  const reads = plainReads(text);
  let guarded = false, object = false, from = false, end = 0; // object: a file object of such a file (TAKES_OBJECT)
  for (const { 0: seg, index } of text.matchAll(SEGMENTS)) {
    if (judge) {
      if (seg.startsWith(CODE_MARK) && judge(seg)) return true;
      continue;
    }
    const file = named(seg), piped = from && text.slice(end, index).includes('|');
    guarded ||= file;
    object ||= (file || piped) && TAKES_OBJECT.test(seg);
    [from, end] = [file || piped, index + seg.length];
    if (!file && !namesDotGit(seg)) continue;
    for (const re of [REDIRECT_TARGET, ARROW_TARGET]) for (const m of seg.matchAll(re)) if (target(` ${m[1] ?? ''}`)) return true;
    if (!file) {
      if (putsDotGit(seg) && !reads(index)) return true;
      continue;
    }
    if (FENCE_WRITER.test(seg) || IN_PLACE.test(seg) || (WRITE_CALL.test(seg) && (INTERPRETER.test(seg) || runsInterpreter(seg)))) return true;
    // #5081's names and calls, all the fence has (writing this file can run code), except in a plain read
    if (writesByName(seg) && !reads(index)) return true;
  }
  return guarded && writesMember(text, object);
}
// gh's own commands (gh help), its extension command's names and the built-in alias co
const GH_COMMANDS = new Set(['auth', 'browse', 'codespace', 'discussion', 'gist', 'issue', 'org', 'pr', 'project', 'release', 'repo',
  'skill', 'cache', 'run', 'workflow', 'co', 'agent-task', 'alias', 'api', 'attestation', 'completion', 'config', 'copilot',
  'extension', 'extensions', 'ext', 'gpg-key', 'label', 'licenses', 'preview', 'ruleset', 'search', 'secret', 'ssh-key', 'status',
  'variable', 'help', 'version', 'accessibility', 'actions', 'environment', 'event']);
const GH_SYNC_VALUE = /^(?:-b|--branch|-s|--source)$/;
// #6602: gh (cobra) reads the next word after an option it does not know as that option's value, so gh pr -t x merge 5 runs gh pr
// merge while the merge rule looks for merge right after pr. Before the subcommand, and before the second word of the commands whose
// second word is read, only -R/--repo/--hostname (with their value), -h/--help and --version are known: where the first other option
// stands is returned (-1: none)
const GH_PLAIN_OPT = /^(?:-h|--help|--version|--repo=.+|--hostname=.+|-R.+)$/;
function ghStrayOpt(w, j) {
  while (j < w.length && w[j].startsWith('-')) {
    if (GH_OPT_ARG.test(w[j])) j += 2;
    else if (GH_PLAIN_OPT.test(w[j])) j += 1;
    else return j;
  }
  return -1;
}
const GH_TWO_WORDS = /^(?:pr|alias|extensions?|ext|workflow|repo)$/i;
// a word the shell passes as written: letters and -, alone or in one pair of quotes
const GH_PLAIN_WORD = /^(?:[A-Za-z][A-Za-z-]*|'[A-Za-z][A-Za-z-]*'|"[A-Za-z][A-Za-z-]*")$/;
// does a ( stand right before one of words from..to of its segment (gh pr (echo merge) 5: PowerShell runs it and passes what it
// prints)? The words drop parentheses, so the segment as written is read, in one pass; only when it holds one
function grouped(w, from, to = from) {
  if (typeof w.seg !== 'string' || !w.seg.includes('(')) return false;
  let n = 0;
  for (const m of w.seg.matchAll(WORD)) {
    if (n > to) break;
    if (n++ >= from && /\(\s*$/.test(w.seg.slice(Math.max(0, m.index - ARGS), m.index))) return true;
  }
  return false;
}
// the words the gh rules read as a command or its second word
const GH_RULE_WORD = /^(?:pr|merge|api|alias|extensions?|ext|workflow|repo|event|run|set|import|install|upgrade|exec|sync)$/i;
// does the stray option at k matter? Wherever gh stands (an assignment, a call shape, a case arm, a wrapper the guard does not know:
// the merge and api reads apply there too) when one of those words follows it; and where gh is a command, also when a value and
// then another word follow (an alias or extension gh finds past it). gh as a program or package name (which gh -a, grep gh -i
// docs, apt install gh -y) has neither. (find . -name gh -type f is refused: find runs what follows -exec, so gh after it is
// a command word, and -type stands before a value and a word: test/guard-gh-filled.test.ts pins it)
function ghStrayMatters(w, i, k) {
  const after = w.slice(k + 1);
  return after.some((x) => GH_RULE_WORD.test(x)) || (isCommandWord(w, i) && after.filter((x) => !/^-|[<>]/.test(x)).length >= 2);
}
// #6656: gh where it is not the command word still runs behind a wrapper the guard does not know (caffeinate gh m 5), so the
// command checks apply wherever gh stands, except after a program that takes gh as a word (which gh, apt install gh, grep gh
// docs, echo gh ...): a closed list, so an unknown program before gh is read as a wrapper (fail closed)
const GH_AS_DATA = new Set(['which', 'where', 'where.exe', 'whereis', 'type', 'man', 'help', 'tldr', 'apt', 'apt-get', 'brew', 'winget',
  'choco', 'scoop', 'dnf', 'yum', 'pacman', 'snap', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'dir', 'cat', 'echo', 'printf', 'write-host',
  'write-output', 'get-command', 'gcm', 'get-help', 'mkdir', 'md', 'cd', 'touch', 'rm', 'cp', 'mv', 'head', 'tail', 'wc', 'file', 'stat']);
const ghMayRun = (w, i) => isCommandWord(w, i) || !w.slice(0, i).some((x) => GH_AS_DATA.has(cmdName(x).toLowerCase()));
// #6656: programs that add words from stdin to the command they run (echo merge 5 | xargs gh pr)
const ARG_FEEDERS = new Set(['xargs', 'parallel']);
// gh pr's own subcommands: any other word there (one the shell fills in: gh pr $X, gh pr @a) is refused
const GH_PR_COMMANDS = new Set(['checkout', 'checks', 'close', 'comment', 'create', 'diff', 'edit', 'list', 'lock', 'merge', 'ready', 'reopen',
  'review', 'revert', 'status', 'unlock', 'update-branch', 'view', 'co', 'new', 'ls']);
// gh's words w, gh at i, its command at j: why a non-lead role may not run it, or null
function ghRuns(w, i, j) {
  const sub = w[j];
  // #6656: words read from stdin are added after the last one written: a gh command left open there takes them (merge 5, -X PUT)
  if (w.slice(0, i).some((x) => ARG_FEEDERS.has(cmdName(x).toLowerCase()))) {
    const s = (sub ?? '').toLowerCase(), next = sub === undefined ? undefined : w[pastOpts(w, j + 1, GH_OPT_ARG)];
    if (sub === undefined || s === 'api' || !GH_COMMANDS.has(s) || (GH_TWO_WORDS.test(s) && next === undefined)) {
      return `gh run by ${w.slice(0, i).map(cmdName).find((x) => ARG_FEEDERS.has(x.toLowerCase()))} takes words from stdin after gh ${w.slice(j, j + 2).join(' ')}: they can make it gh pr merge or a gh api write past the merge rule; write the whole gh command out, and ${LEAD_MERGES}`;
    }
  }
  let k = ghStrayOpt(w, i + 1);
  if (k < 0 && sub !== undefined && GH_TWO_WORDS.test(sub)) k = ghStrayOpt(w, j + 1);
  if (k >= 0 && ghStrayMatters(w, i, k)) return `gh ${w[k]} is an option gh does not know before the subcommand: gh reads the next word as its value, so the command it runs is not the one it looks like (past the merge rule); put options after the subcommand (-R and --repo may stand before it)`;
  if (sub === undefined) return null;
  const s = sub.toLowerCase();
  const at = pastOpts(w, j + 1, GH_OPT_ARG), next = w[at] ?? '';
  // #6635: a word the shell fills in where the second word of pr, alias, extension, workflow or repo stands can be merge, set,
  // install, run or sync, or an option that swallows the next word (gh pr $T x merge 5): wherever gh stands, as the stray option.
  // An allowlist (R2): only a plain word passes, so a PowerShell grouping expression or splat (gh pr (echo merge), gh pr @args) does not
  if (GH_TWO_WORDS.test(sub) && next !== '' && (!GH_PLAIN_WORD.test(next) || grouped(w, at))) {
    return `gh ${sub} ${next.slice(0, 40)}: the word after ${sub} is filled in by the shell, so it can be merge (or an option that hides the next word) past the merge rule: write the word out, e.g. gh ${s} view`;
  }
  if (/^(?:extensions?|ext)$/.test(s) && /^(?:install|upgrade|exec)$/.test(next)) {
    return `gh extension ${next} runs code that is not gh's as a gh command, past the merge rule: an extension is Ahmed's to add (cb ask)`;
  }
  if (s === 'workflow' && next === 'run') return `gh workflow run starts a workflow, which can merge or deploy: ${LEAD_MERGES}`;
  const rest = stopArgs(w.slice(at + 1));
  if (s === 'repo' && next === 'sync' && pastOpts(rest, 0, GH_SYNC_VALUE) < rest.length) {
    return `gh repo sync <repo> moves a branch on GitHub: sync your local checkout with plain gh repo sync, and ${LEAD_MERGES}`;
  }
  // #6567 (Ahmed, Q3998): gh event listen waits for a pull request event and prints it (a read-only preview built-in); no other word under gh event is known
  // (listen is the word right after event: an unknown option before it swallows the next word, so gh event -t listen subscription create reaches another subcommand)
  if (s === 'event' && (next !== 'listen' || at !== j + 1)) {
    return `gh event ${next} is not a command the guard knows (gh event listen is allowed): use gh's own commands; a new one is Ahmed's (cb ask)`;
  }
  if (ghMayRun(w, i) && !GH_COMMANDS.has(s)) {
    return `gh ${sub} is not a gh command (an extension or an alias runs its own code, past the merge rule): use gh's own commands; a new one is Ahmed's (cb ask)`;
  }
  return null;
}

// #6638 (Ahmed, Q4040): a read-only role changes nothing on GitHub through gh, as with git. Its gh is an allowlist of reads, fail
// closed: gh pr comment and gh pr review stay (that is how a verdict is posted), gh api is judged by ghApiWrites (GET and graphql
// queries read) and gh event by the rule above (listen only)
const GH_READ_VERBS = new Map(Object.entries({ pr: /^(?:view|list|ls|diff|checks|status|checkout|comment|review)$/, issue: /^(?:view|list|ls|status)$/,
  run: /^(?:view|list|ls|watch|download)$/, workflow: /^(?:view|list|ls)$/, release: /^(?:view|list|ls|download)$/, repo: /^(?:view|clone|list|ls)$/,
  label: /^(?:list|ls)$/, auth: /^status$/, event: /^listen$/, alias: /^(?:list|ls)$/, extension: /^(?:list|ls|search)$/,
  extensions: /^(?:list|ls|search)$/, ext: /^(?:list|ls|search)$/ })); // alias and extension lists read this machine's own setup
const GH_READ_COMMANDS = /^(?:search|api|co|status|help|version|completion|accessibility|actions|environment)$/; // co: gh pr checkout, which changes nothing on GitHub
// gh's commands that have verbs: where gh is not plainly a command (an assignment, a wrapper the guard does not know, a case arm) one of
// these followed by a verb is judged too; any other word after gh there is a name or a search (which gh, grep gh docs/)
const GH_WITH_VERBS = /^(?:pr|co|issue|run|workflow|release|repo|label|auth|secret|variable|gist|cache|ruleset|rs|project|codespace|cs|config|extension|extensions|ext|alias|ssh-key|gpg-key|org|attestation|at|agent-task|copilot|preview)$/;
// gh's words w, gh at i, its command at j: why a read-only role may not run it, or null
function ghChanges(w, i, j, role) {
  const sub = w[j];
  if (sub === undefined || GH_READ_COMMANDS.test(sub)) return null;
  const args = stopArgs(w.slice(j + 1));
  const refused = (what) => `${what}: ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role} session reads GitHub and posts its verdict with gh pr comment or gh pr review; it changes nothing else there (ask the lead for a change)`;
  // browse changes nothing, but opens a browser on the machine: judged where gh is a command
  if (sub === 'browse') return !isCommandWord(w, i) || args.some((x) => x === '--no-browser' || x === '-n') ? null : refused('gh browse opens a browser (gh browse --no-browser prints the address)');
  const at = pastOpts(args, 0, GH_OPT_ARG), verb = args[at];
  if (verb === undefined || args[at + 1] === '--help' || GH_READ_VERBS.get(sub)?.test(verb)) return null; // no verb: gh prints help
  if (!isCommandWord(w, i) && !(GH_WITH_VERBS.test(sub) && /^[a-z][a-z-]*$/.test(verb))) return null;
  return refused(`gh ${sub} ${verb} is not a gh read`);
}

// #6635: an alias made in the command for a program the role rules read by name (Set-Alias g gh; g pr merge 5, then g runs gh
// pr merge unread): PowerShell's alias cmdlets and items on its alias: drive, and bash's alias (run once shopt -s expand_aliases is
// on). Any of the maker's words that names git, gh or az (a word, a path's last part, an alias's value) is the target: the words
// are not parsed as parameters, which can only refuse too often. Set-Item and New-Item make an alias only with an alias: path
// R2: also bash's hash -p (hash -p /usr/bin/gh g makes g run that file) and an element of BASH_ALIASES (BASH_ALIASES[g]=gh), and a
// target the shell fills in ($env:X, a grouping expression, a splat) is refused for every role: the guard cannot read what it names
// R2 round 2: any write to PowerShell's alias: or function: drive (the item and content cmdlets with such a path, or the drive as a
// variable: $alias:g = 'gh', $function:g = 'gh pr merge 5', whose string body is never read) and any word naming bash's BASH_ALIASES
// or BASH_CMDS (the alias and hash tables as variables) is refused for every role, whatever it names: honest seats do not write them
const ITEM_MAKER = new Set(['set-item', 'new-item', 'si', 'ni', 'set-content', 'add-content', 'sc', 'ac', 'copy-item', 'cpi', 'copy',
  'cp', 'move-item', 'mi', 'move', 'mv', 'rename-item', 'rni', 'ren']);
const ALIAS_MAKERS = new Set(['set-alias', 'new-alias', 'sal', 'nal', 'alias', 'hash', ...ITEM_MAKER]);
const BASH_TABLE = /^BASH_(?:ALIASES|CMDS)(?!\w)/;
const DRIVE_VARIABLE = /^\$\{?(?:alias|function):/i;
const ALIAS_FILLED = 'a name the shell fills in';
const DRIVE_WRITE = 'the alias: or function: drive, or bash\'s alias or command table';
const ALIAS_PATH = /(?:^|[:=])(?:alias|function):(?=\S)/i;
const ALIASED = /(?:^|[\s=:'"\\/])(git|gh|az)(?:\.(?:exe|com|bat|cmd))?(?=$|[\s'";])/i;
const ALIAS_TARGETS = new Set(['git', 'gh', 'az']);
// names: each word's program name as the scan read it from the word as written (C:\tools\gh.exe is gh, which the shell-unquoted
// word no longer shows)
function aliasedProgram(w, names, i) {
  if (BASH_TABLE.test(w[i]) || DRIVE_VARIABLE.test(w[i])) return DRIVE_WRITE;
  const end = Math.min(w.length, i + 1 + ARGS);
  const args = w.slice(i + 1, end);
  if (ITEM_MAKER.has(names[i])) return args.some((x) => ALIAS_PATH.test(x)) ? DRIVE_WRITE : null;
  if (names[i] === 'hash' && !args.some((x) => /^-\w*p/.test(x))) return null;
  if (grouped(w, i + 1, end - 1)) return ALIAS_FILLED;
  for (let k = i + 1; k < end; k++) {
    if (ALIAS_TARGETS.has(names[k])) return names[k];
    const m = ALIASED.exec(w[k]);
    if (m) return m[1].toLowerCase();
    if (/[$@(`]/.test(w[k])) return ALIAS_FILLED;
  }
  return null;
}
// #7260: PowerShell's Set-Alias and New-Alias (sal, nal) bind -Name and -Value, else the first and second positional words (a
// parameter by any prefix, a value glued with :). An alias named after a message command (cb tell lead '...' then runs the text
// through the alias), or one whose value runs a string as code or starts a shell, is refused for every role, as bash's alias
// cb= is (#7002). One pass over the maker's words
const PS_ALIAS_MAKERS = new Set(['set-alias', 'new-alias', 'sal', 'nal']);
const MESSAGE_WORD = new RegExp(`^${MESSAGE_NAME}$`, 'i');
const ALIAS_RUNS_CODE = new Set(['iex', 'invoke-expression', 'cmd', 'powershell', 'pwsh', 'bash', 'sh', 'wsl']);
const ALIAS_RUNS_WHY = 'an alias of the string-running cmdlet or of a shell runs its arguments as code, which the guard reads as plain words: call the program by its own name';
// The cmdlets' parameters and the common ones, full names (a prefix names one only when it fits no other) and the common ones'
// short names: true takes a value. R3 on PR 732: a common parameter's value (-ErrorAction SilentlyContinue) is no positional word
const ALIAS_PARAMS = new Map([['name', true], ['value', true], ['description', true], ['option', true], ['scope', true], ['passthru', false],
  ['force', false], ['whatif', false], ['confirm', false], ['verbose', false], ['debug', false], ['erroraction', true], ['warningaction', true],
  ['informationaction', true], ['progressaction', true], ['errorvariable', true], ['warningvariable', true], ['informationvariable', true],
  ['outvariable', true], ['outbuffer', true], ['pipelinevariable', true]]);
const ALIAS_PARAM_SHORT = new Map([['ea', 'erroraction'], ['wa', 'warningaction'], ['infa', 'informationaction'], ['proga', 'progressaction'],
  ['ev', 'errorvariable'], ['wv', 'warningvariable'], ['iv', 'informationvariable'], ['ov', 'outvariable'], ['ob', 'outbuffer'],
  ['pv', 'pipelinevariable'], ['vb', 'verbose'], ['db', 'debug'], ['wi', 'whatif'], ['cf', 'confirm']]);
const aliasParam = (flag) => {
  if (ALIAS_PARAMS.has(flag)) return flag;
  if (ALIAS_PARAM_SHORT.has(flag)) return ALIAS_PARAM_SHORT.get(flag);
  const fits = [...ALIAS_PARAMS.keys()].filter((p) => p.startsWith(flag));
  return fits.length === 1 ? fits[0] : null; // (none, or more than one: PowerShell's binding is not known here)
};
function psAliasWhy(w, names, i) {
  if (!PS_ALIAS_MAKERS.has(names[i])) return null;
  let name = null, value = null, unsure = false;
  const words = [], positional = [], end = Math.min(w.length, i + 1 + ARGS);
  for (let k = i + 1; k < end; k++) {
    const x = w[k].replace(/['"`]/g, '');
    const p = /^-([A-Za-z]+)(?::(.*))?$/.exec(x);
    if (!p) { positional.push(x); words.push(x); continue; }
    if (p[2] !== undefined) words.push(p[2]); // (an operand glued with : is read as itself: R3 on 5f857969)
    const param = aliasParam(p[1].toLowerCase());
    if (!param) { unsure = true; continue; }
    if (!ALIAS_PARAMS.get(param)) continue;
    const given = p[2] ?? w[++k]?.replace(/['"`]/g, '') ?? '';
    if (p[2] === undefined) words.push(given);
    if (param === 'name') name = given;
    else if (param === 'value') value = given;
  }
  // a binding the guard cannot follow: every word is read as the name and as the value (the stricter reading)
  const asName = unsure ? words : [name ?? positional[0] ?? ''];
  const asValue = unsure ? words : [value ?? positional[name === null ? 1 : 0] ?? ''];
  const program = (v) => v.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|com|bat|cmd)$/, '');
  if (asName.some((n) => MESSAGE_WORD.test(n))) return MESSAGE_SHADOW;
  return asValue.some((v) => ALIAS_RUNS_CODE.has(program(v))) ? ALIAS_RUNS_WHY : null;
}
// the scan's hit test for the makers, keeping the segment's names on its words for aliasedProgram
// (a drive variable only when assigned: $x = $alias:g reads it)
const aliasMaker = (w, names, i) => {
  w.names = names;
  return ALIAS_MAKERS.has(names[i]) || BASH_TABLE.test(w[i]) || (DRIVE_VARIABLE.test(w[i]) && (w[i].includes('=') || /^\+?=/.test(w[i + 1] ?? '')));
};

// Secret files (#4347). What a seat reads goes to the model provider, and the board holds client work, so no role
// reads a secret file into its context: .env and its real variants (not .env.example/sample/template/dist, nor source
// files named after it: .env.d.ts, .env.md), private keys and keystores, .pgpass, .netrc, git, npm, cloud and container
// credentials, the seat's messaging token file. Using one where it lives (node --env-file=.env, docker compose
// --env-file) passes: no read word names it. Per segment (review M3): the reader and the name in the same command; an
// input redirect (< .env) is a read; the bootstrap copy of a template (cp .env.example .env) and --exclude=.env pass.
// Quote pairs inside a word (.e""nv) count. kit/permissions/<role>.json denies the same files to Read (a closed list:
// it can only name files). Linear: every name starts at a path boundary, so a long word is read once.
// } closes a braced variable written against the name, ${TMPDIR}cb-seat-x (#4903)
// (a curly quote ends a string in PowerShell, so it starts and ends a name there: PR 495 review)
const SECRET_LEAD = String.raw`(?:^|[\s"'‘-‟=:(\\/~@<,{};|&>$` + '`' + String.raw`])`;
// #5135: and an escaped quote (a name inside a quoted command line: bash -c "cat \".env\""); its backslashes are read from the
// first of their run, so a long run stays linear
const SECRET_END = String.raw`(?=[\s"'‘-‟;&|)<>*?[{},:` + '`' + String.raw`]|(?<!\\)\\+(?=["'\s;&|)<>]|$)|$)`;
const SOURCE_EXT = String.raw`(?:md|mdx|ts|tsx|js|jsx|mjs|cjs|py|go|rs|rb|java|cs|txt|html|css)`;
// #3222 S6: the worker keys, ~/.claude-board/keys/<kind>.key: a key lets its holder act as every seat of the machine on
// the board. The folder and all in it, however the home folder is spelled, a glob that reaches it, and the folder the
// test override CB_KEY_DIR names. Each name starts at a literal, and what follows is read once
const KEY_DIR_NAME = String.raw`(?:\.claude-board["']?[\\/]+(?:\.[\\/]+)*["']?(?:keys(?![\w.-])|k(?:ey?)?[*?]|[*?][\w*?.-]{0,40}["']?[\\/])|(?:\$\{?(?:env:)?|%)CB_KEY_DIR(?!\w))`;
const KEY_DIR = new RegExp(SECRET_LEAD + KEY_DIR_NAME, 'i');
// the whole board folder, with nothing under it named
const BOARD_END = String.raw`\.claude-board[\\/]*(?:["'](?![\\/\w*?]))?\*?(?=[\s;&|)<>]|$)`;
const BOARD_MOVE = new RegExp(SECRET_LEAD + BOARD_END, 'i'); // where a move goes
// as what a read goes down into, it stands behind a path (~/, $HOME/, C:\...\): alone it is the folder's name in a
// search of the code. A backslash after a quote is such a search's escaped dot
const BOARD_DIR = new RegExp(String.raw`(?<=[~\w}%.:)"']\/|[~\w}%.:)]\\)` + BOARD_END, 'i');
// after moving into the board folder, a relative name that reaches the keys; and the move one step further down
const KEYS_FROM_BOARD = /(?:^|[\s"'=<])(?:\.[\\/]+)?(?:keys[\\/*]|k(?:ey?)?[*?]|[*?][\w*?.-]{0,40}[\\/])/i;
const KEYS_STEP = /\s["']?(?:\.[\\/]+)?keys[\\/]*["']?\s*$/i;
const MOVES = /^[\s({]*(?:cd|chdir|pushd|sl|set-location|push-location)(?![\w.-])/i;
// a read that goes down into folders. In each flag class the letter that counts is left out before it, so one reading only
const ALWAYS_DOWN = /(?<![\w.$\\/-])(?:rg|tar|zip|7z|rsync|compress-archive)(?![\w.\\/-])|(?<![\w-])-recurse(?![\w-])/i;
const DOWN_WITH_R = /(?<![\w.$\\/-])(?:[ef]?grep|diff|cp|scp)(?![\w.\\/-])/i;
const DOWN_WITH_A = /(?<![\w.$\\/-])(?:cp|scp)(?![\w.\\/-])/i;
const R_FLAG = /\s(?:-[a-qs-z]*r[a-z]*|--recursive)(?=\s|$)/i;
const A_FLAG = /\s-[b-z]*a[a-z]*(?=\s|$)/i;
const readsDown = (seg) => ALWAYS_DOWN.test(seg) || (DOWN_WITH_R.test(seg) && R_FLAG.test(seg)) || (DOWN_WITH_A.test(seg) && A_FLAG.test(seg));
// inside the board folder it reaches the keys when it starts here (. or *), or is a search that names no folder
const HERE = /(?:^|\s)(?:\.[\\/]*|(?:\.[\\/])?\*)(?=\s|$)/;
const RG_HERE = /(?<![\w.$\\/-])rg(?:\s+-\S+)*\s+(?:"[^"]*"|'[^']*'|[^\s"'-]\S*)\s*$/i;
// #4882: the relay's bridge file (cli/bridge.ts) holds the token its local socket runs any SQL for, and the seat's
// endpoint files hold its messaging token or password. Each is named in full, by a glob in the name, or by a glob that
// ends the word and so reaches it (cb-relay*, not cb-relay*.log or a cut-short .lo*); the bridge file also as *.bridge.
// No hyphen is needed after the first words (PR 203 review). The name's characters hold none that can start another
// name, so each is read once
const NAME_REST = String.raw`[\w.*?[\]-]*`;
const ENDING_STAR = String.raw`\*(?![\w.*?[\]-])`;
const SEAT_NAME = String.raw`cb-seat${NAME_REST}(?:\.json|${ENDING_STAR})`;
const OTHER_RELAY_FILE = String.raw`\.(?:lo?g?|pi?d?|he?l?d?|re?f?u?s?e?d?)`;
const BRIDGE_NAME = String.raw`cb-relay${NAME_REST}(?:\.bridge|(?<!${OTHER_RELAY_FILE})${ENDING_STAR})|(?<!cb-relay-\\)\*\.bridge`;
// a glob that starts before either name is spelled out (cb*, cb-*, cb-r*): what stands before it must be able to start
// cb-relay or cb-seat, so cbor* and cb-job-7* are other files (PR 203 second review)
const SHORT_NAME = String.raw`cb(?:-(?:r(?:e(?:la?)?)?|s(?:ea?)?)?)?(?=[*?[])${NAME_REST}(?:\.json|\.bridge|(?<!${OTHER_RELAY_FILE})${ENDING_STAR})`;
const SECRET_NAME_BODY = String.raw`(?:\.env(?!\.(?:example|sample|template|dist)(?![\w.-]))(?![\w.-]*\.${SOURCE_EXT}(?![\w.-]))(?:\.[\w.-]*)?|[\w.-]+\.(?:pem|key|p12|pfx|jks|keystore|tfvars)|id_(?:rsa|ed25519|ecdsa|dsa)|\.pgpass|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.htpasswd|\.credentials\.json|\.grok\.*[\\/]+(?:auth\.json|unified-install-secret)|\.codex[\\/]+auth\.json|\.aws[\\/]+credentials|\.kube[\\/]+config|\.docker[\\/]+config\.json|service-account[\w.-]*\.json|` + SEAT_NAME + '|' + BRIDGE_NAME + '|' + SHORT_NAME + ')' + SECRET_END;
const SECRET_NAME = new RegExp(SECRET_LEAD + SECRET_NAME_BODY, 'i');
const SECRET_READERS = ['cat', 'tac', 'type', 'get-content', 'gc', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'grep', 'egrep',
  'fgrep', 'rg', 'ag', 'ack', 'findstr', 'select-string', 'sls', 'awk', 'gawk', 'sed', 'cut', 'sort', 'uniq', 'paste', 'strings',
  'xxd', 'od', 'hexdump', 'base64', 'diff', 'cp', 'copy', 'copy-item', 'cpi', 'scp', 'rsync', 'curl', 'wget', 'nc', 'tar', 'zip',
  '7z', 'jq', 'yq', 'source', 'readallbytes', 'readalltext', 'readalllines', 'show', 'xargs', 'openssl', 'ssh-add', 'import-csv',
  'ipcsv', 'tee', 'compress-archive',
  // #6917: the compressed-file readers read a plain file as it is too (zgrep and kin fall back to it; zcat -f, zless, zdiff)
  'zgrep', 'zegrep', 'zfgrep', 'bzgrep', 'bzegrep', 'bzfgrep', 'xzgrep', 'xzegrep', 'xzfgrep', 'lzgrep', 'lzegrep', 'lzfgrep',
  'zstdgrep', 'zipgrep', 'zcat', 'gzcat', 'bzcat', 'xzcat', 'lzcat', 'zstdcat', 'zless', 'zmore', 'bzless', 'bzmore', 'xzless',
  'xzmore', 'zstdless', 'zdiff', 'zcmp', 'bzdiff', 'bzcmp', 'xzdiff', 'xzcmp',
  // and the tools they wrap: -d -c -f (or -c) puts a plain file on stdout
  'gzip', 'gunzip', 'pigz', 'unpigz', 'xz', 'unxz', 'zstd', 'unzstd', 'bzip2', 'bunzip2', 'lz4', 'unlz4', 'lz4cat', 'lzma', 'unlzma'];
// a reader word (not $type, not part of a path), a dot-source (. ./.env), or an input redirect (< .env, $(<.env))
// #5120: .exe is part of the name, and a program path (/usr/bin/cat, C:\Git\usr\bin\cat.exe) may stand before it; the path
// is taken only from the start of a word, in one pass, so a long word of slashes stays linear
// #5067: a link is a read of its source: it puts the secret's content at a repo path that the read tools or a commit then
// use (cp -l and -s are cp). New-Item makes a link only with a link type, so it is tested apart: one cheap test each
const LINK_MAKERS = ['ln', 'gln', 'link', 'mklink', 'fsutil', 'createsymboliclink'];
const SECRET_READER_RE = new RegExp(String.raw`(?:(?<![\w.$\\/-])|(?<=^|[\s;&|("'\x60])[^\s;&|"'()\x60]*[\\/])(?:${[...SECRET_READERS, ...LINK_MAKERS].join('|')})(?:\.(?:exe|com|bat|cmd))?(?![\w.\\/-])|(?:^|[\s;&|(])\.(?=[ \t])|(?<![<\d])<(?![<(])`, 'i');
// (a module path may stand before the name, as before a reader: Microsoft.PowerShell.Management\New-Item)
const NEW_ITEM = /(?:(?<![\w.$\\/-])|(?<=^|[\s;&|("'\x60])[^\s;&|"'()\x60]*[\\/])(?:new-item|ni)(?![\w.\\/-])/i;
// (blanks or one : or =, each blank run read once: no backtracking over a long run)
const LINK_TYPE = /-(?:t\w*|it\w*|i)(?:[ \t]+|[ \t]*[:=][ \t]*)["']?(?:hardlink|symboliclink|symlink|junction)/i;
const SECRET_READER = { test: (seg) => SECRET_READER_RE.test(seg) || (NEW_ITEM.test(seg) && LINK_TYPE.test(seg)) };
const TEMPLATE_COPY = /^\s*(?:cp|copy|copy-item|cpi)\s+(?:-\S+\s+)*["']?[^\s"']+\.(?:example|sample|template|dist)["']?\s+["']?[^\s"']+["']?\s*$/i;
const EXCLUDE = /--exclude(?:-dir)?=\S*/gi;
const dequote = (t) => t.replace(/""|''/g, '');
const SECRET = 'secret files (#4347): what a seat reads goes to the model provider, so no seat reads .env, a private key, .pgpass/.netrc, git, npm or cloud credentials, a seat token file or the relay\'s bridge file. Use the file where it lives (node --env-file=.env, docker compose --env-file .env) and name where a value lives instead of printing it; .env.example shows the keys. A value you need: cb ask';
const WORKER_KEY = 'worker keys (#3222): a key in ~/.claude-board/keys lets its holder act as every seat of this machine on the board, so no seat reads, copies, prints or changes one, or runs an interpreter or an editor on the folder. Listing it is fine; check a key with cb key check. Anything else about a key: cb ask';
// #4930: what runs code or edits a file in place. It reads a key, or rewrites the line naming the board the key may be
// sent to (#4929) without showing any of it. A path may stand before the name (/usr/bin/perl) and a version after it.
// The readers (sed, awk) are in SECRET_READERS already. Each name starts a word and is read once
const KEY_CHANGERS = String.raw`(?:perl|python|pypy|py|ruby|php|lua|luajit|nodejs|node|bun|deno|tsx|ts-node)(?:\d+(?:\.\d+)*)?|ed|ex|vi|vim|nvim|nano|pico|emacs|micro|notepad|sponge|truncate|dd|patch|sd|rpl|set-content|sc|add-content|ac|out-file|clear-content`;
const KEY_CHANGER = new RegExp(String.raw`(?<![\w.$-])(?:${KEY_CHANGERS})(?:\.exe)?(?![\w.\\/-])|\[(?:system\.)?io\.file(?:stream)?\]::`, 'i');
// code fed to an interpreter on its input stands on other lines than its name, so then the whole command is judged
const fedKeyCode = (text) => KEY_DIR.test(text) && text.split('\n').some((line) => line.includes('<<') && KEY_CHANGER.test(line));
// the command cut at ; & | and line ends outside quotes, so a pipe in a quoted pattern leaves the reader beside the
// file. A line end closes any quote. One pass. escape: bash's \ or PowerShell's backtick (\x60), where "C:\x\" is a
// whole string. A misread can cut as well as join, so a caller judges this beside the other cuts
function quotedSegments(text, escape = '\\') {
  const out = [];
  let from = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') quote = '';
    else if (quote) {
      if (c === quote) quote = '';
      else if (c === escape && quote === '"') i++;
      continue;
    } else if (c === '"' || c === "'") {
      quote = c;
      continue;
    } else if (c === escape && text[i + 1] !== '\n') { // the raw reading cuts at every line end (joinLines)
      i++;
      continue;
    } else if (c !== ';' && c !== '&' && c !== '|') continue;
    if (i > from) out.push(text.slice(from, i));
    from = i + 1;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}
const LOOP_HEAD = /^[\s({]*(?:for|foreach)(?![\w.-])/i;
// #3222 S6: a read or a change (#4930) of a worker key, by name or from where an earlier move put the shell
function keyRead(segments) {
  let where = null, looped = false;
  for (const seg of segments) {
    // #4921: a loop over the keys, and a later read of a name it fills in
    if (looped && seg.includes('$') && (SECRET_READER.test(seg) || KEY_CHANGER.test(seg))) return true;
    looped ||= LOOP_HEAD.test(seg) && KEY_DIR.test(seg);
    if (MOVES.test(seg)) {
      where = KEY_DIR.test(seg) ? 'keys' : BOARD_MOVE.test(seg) ? 'board' : where === 'board' && KEYS_STEP.test(seg) ? 'keys' : null;
      // a substitution in the move's own words runs first, and may read
      if (!/\$\(|`/.test(seg)) continue;
    }
    if (!SECRET_READER.test(seg) && !KEY_CHANGER.test(seg)) continue;
    if (where === 'keys' || KEY_DIR.test(seg) || (BOARD_DIR.test(seg) && readsDown(seg))) return true;
    if (where === 'board' && (KEYS_FROM_BOARD.test(seg) || (readsDown(seg) && HERE.test(seg)) || RG_HERE.test(seg))) return true;
  }
  return false;
}
// #4964: Pi's config folder, whole, as the worker keys are: it holds keys in files of any name (auth.json, and whatever
// an extension keeps beside it), so a list of names cannot cover it. ~/.pi/agent (a repo's .pi/agent too), the folder
// PI_CODING_AGENT_DIR names, and one the board makes under ~/.claude-board. A glob that can reach one counts
const PI_AGENT = String.raw`(?:\.pi\.?|pi~\d|\.p[*?[][\w*?.[\]-]{0,16})[\\/]+(?:\.[\\/]+)*(?:agent(?![\w-])|a(?:g(?:e(?:nt?)?)?)?[*?[]|[*?[])`;
const PI_BOARD = String.raw`\.claude-board\.?[\\/]+(?:\.[\\/]+)*(?:pi-agent(?![\w-])|p(?:i(?:-[a-z]{0,5})?)?[*?[])`;
const PI_DIR = new RegExp(SECRET_LEAD + '(?:' + PI_AGENT + '|' + PI_BOARD + String.raw`|(?:\$\{?(?:env:)?|%)PI_CODING_AGENT_DIR(?!\w))`, 'i');
// the folder above it, as a read that goes down names it: behind a path (~/.pi, $HOME/.pi), or the bare word. A backslash
// right before the dot with no path before it is a search's escaped dot
// A glob on the name counts too (.p*, .p?): it reaches that folder from the one above
const PI_ABOVE = /(?:(?:(?<=[~\w}%.:)]\/|[~\w}%.:)]\\)|(?<=(?:^|[\s=])(?:\.[\\/])?))(?:\.pi\.?|pi~\d|\.p[*?[][\w*?.[\]-]{0,16}))[\\/]*(?=[\s;&|)<>]|$)/i;
// after moving into that folder above: a relative name that reaches the agent folder; and the move one step further down
const PI_FROM_ABOVE = /(?:^|[\s=<])(?:\.[\\/]+)?(?:agent(?![\w-])|a(?:g(?:e(?:nt?)?)?)?[*?[]|[*?])/i;
// (#5115: one separator, then the rest, which takes any further ones: as [\\/]+ before it, a long run was split every way)
const PI_STEP = /\s(?:\.[\\/]+)?agent(?:[\\/][^\s;&|]*)?\s*$/i;
// a move that stays inside the Pi folder is a relative one; no target, or an absolute, home or filled one, leaves it
const STAYS = /^[\s({]*(?:cd|chdir|pushd|sl|set-location|push-location)\s+(?:-(?:path|literalpath)\s+)?(?![\\/~$%-]|[a-z]:)[^\s;&|)]/i;
// after moving into the board folder (#5012): a relative name that reaches its Pi folder, and the move into it
const PI_FROM_BOARD = /(?:^|[\s=<])(?:\.[\\/]+)?(?:pi-agent(?![\w-])|p(?:i(?:-[a-z]{0,5})?)?[*?[])/i;
const PI_BOARD_STEP = /\s(?:\.[\\/]+)?pi-agent(?:[\\/][^\s;&|]*)?\s*$/i;
// a segment that keeps the folder's names for a later one: an assignment, or a loop over them
const PI_KEPT = /^[\s({]*(?:(?:(?:export|local|declare|readonly)\s+)?(?:[A-Za-z_]\w*=|\$[\w:]+\s*=(?!=))|(?:for|foreach)(?![\w.-]))/i;
const XARGS = /(?<![\w.$\\/-])xargs(?![\w.-])/i;
// a later stage of a pipeline that reads what it is handed: a PowerShell reader takes the files of a listing as input, and
// a loop reads the names it is given
const TAKES = /^\s*(?:&\s*)?(?:get-content|gc|cat|type|select-string|sls|copy-item|cpi|copy|cp|move-item|mi|move|mv|get-filehash|import-csv|compress-archive)(?![\w.-])/i;
const LOOPS = /^[\s({]*(?:(?:while|until|foreach-object|foreach|parallel)(?![\w.-])|%(?=[\s{]))/i;
// xargs that runs a reader or a changer on the names it is handed
const xargsReads = (stage) => {
  if (!XARGS.test(stage)) return false;
  const run = stage.replace(XARGS, ' ');
  return SECRET_READER.test(run) || KEY_CHANGER.test(run);
};
function pipedOn(text, names = namesPiDir) {
  let loopSeen = false;
  let at = 0;
  for (const statement of text.split(/(;|&&|\|\||\n)/)) {
    let named = false;
    let stageAt = at;
    for (const stage of statement.split('|')) {
      if (named) {
        if (TAKES.test(stage) || xargsReads(stage)) return true;
        // the loop's body stands after it, past the ; that ends this statement: judged once, from the first such loop
        if (!loopSeen && LOOPS.test(stage)) {
          loopSeen = true;
          const rest = text.slice(stageAt);
          if (SECRET_READER.test(rest) || KEY_CHANGER.test(rest)) return true;
        }
      }
      named ||= names(stage);
      stageAt += stage.length + 1;
    }
    at += statement.length;
  }
  return false;
}
// cheap first: nothing without one of these can name the folder, quotes and backslashes taken out
const PI_MARK = /\.[p?*[]|pi~\d|pi-agent|claude-board|PI_CODING_AGENT_DIR/i;
const plainPi = (t) => t.replace(/["'\\\x60^]/g, '');
const mayNamePi = (t) => PI_MARK.test(t) || PI_MARK.test(plainPi(t));
// the text with its quotes taken out, and each spelling the fence reads (./, seg/../, a stream suffix)
const piSpellings = (t) => [...forms(t), ...forms(t.replace(/["']/g, ''))];
const namesPiDir = (t) => mayNamePi(t) && piSpellings(t).some((f) => PI_DIR.test(f) || PI_GLOBBED.test(f));
const namesPiAbove = (t) => mayNamePi(t) && PI_ABOVE.test(t.replace(/["']/g, ''));
const PI_PRIVATE = 'secret files (#4964): Pi\'s folder (~/.pi/agent, the folder PI_CODING_AGENT_DIR names, ~/.claude-board/pi-agent) holds keys in files of any name, so no seat reads, copies or prints anything in it, or runs an interpreter or an editor on it. Listing it is fine. A value you need: cb ask';
// as keyRead, for a folder with folders in it: a read or a change by name, from where an earlier move put the shell, or of
// names an earlier segment kept (a variable, a loop, a list piped to xargs)
function piRead(segments) {
  let where = null, kept = false, named = false;
  for (const seg of segments) {
    const names = namesPiDir(seg);
    if (MOVES.test(seg)) {
      const plain = seg.replace(/["']/g, '');
      where = names ? 'in' : namesPiAbove(seg) ? 'above' : BOARD_MOVE.test(seg) ? 'board' : (where === 'above' && PI_STEP.test(plain)) || (where === 'board' && PI_BOARD_STEP.test(plain)) ? 'in' : where === 'in' && STAYS.test(plain) ? 'in' : null;
      // a substitution in the move's own words runs first, and may read
      if (!/\$\(|`/.test(seg)) continue;
    }
    if (names) {
      named = true;
      kept ||= PI_KEPT.test(seg);
    }
    if (!SECRET_READER.test(seg) && !KEY_CHANGER.test(seg)) continue;
    if (names || where === 'in' || kept || (named && XARGS.test(seg))) return true;
    if (namesPiAbove(seg) && readsDown(seg)) return true;
    if (where === 'board' && PI_FROM_BOARD.test(seg.replace(/["']/g, ''))) return true;
    if (where === 'above' && (PI_FROM_ABOVE.test(seg.replace(/["']/g, '')) || (readsDown(seg) && HERE.test(seg)) || RG_HERE.test(seg))) return true;
  }
  return false;
}
// code fed to an interpreter on its input stands on other lines than its name, so then the whole command is judged
const fedPiCode = (text) => namesPiDir(text) && text.split('\n').some((line) => line.includes('<<') && KEY_CHANGER.test(line));
// the same message stripping and both cuts as the worker keys
function piFolderOne(command) {
  if (!mayNamePi(command)) return null;
  const text = dequote(command.includes('`') ? command : stripMessages(command)).replace(EXCLUDE, ' ');
  return piRead(text.match(SEGMENTS) ?? []) || piRead(quotedSegments(text)) || fedPiCode(text) || pipedOn(text) ? PI_PRIVATE : null;
}
/** A path in Pi's folder, or the folder itself (the Pi shim lets ls and find name it: they show names only). */
export function piPrivate(path) {
  return typeof path === 'string' && path !== '' && namesPiDir(` ${path}`);
}
// #4892: an OpenCode seat's server password lets its holder drive that seat's server. The board's 1.x plugin empties it
// in the seat's shells (2.x takes it as OPENCODE_PASSWORD, #4817); this refuses asking for it by either name, and
// another process's environment, where it still is. A mention that expands nothing (a search of the code, a message)
// passes. Each pattern starts at a literal
const PASSWORD_NAME = String.raw`OPENCODE_(?:SERVER_)?PASSWORD`;
const PASSWORD = String.raw`${PASSWORD_NAME}(?!\w)`;
// $NAME, ${NAME}, $env:NAME, %NAME%, !NAME!, the Env: drive, and [Environment]::GetEnvironmentVariable
const PASSWORD_EXPANDED = new RegExp(String.raw`\$(?:\{[#!]?)?(?:env:)?${PASSWORD}|[%!]${PASSWORD_NAME}(?::[^%!\s]{0,20})?[%!]|(?<![\w$])env:[\\/]?(?:${PASSWORD}|OPENCODE\w{0,40}\*)|\]::\s{0,5}GetEnvironmentVariable\s{0,5}\(\s{0,5}["']${PASSWORD}`, 'i');
// code an interpreter runs
const RUNS_CODE = /(?<![\w.$\\/-])(?:node|bun|deno|python3?|py|ruby|perl)(?:\.exe)?(?![\w.-])/i;
const PASSWORD_IN_CODE = new RegExp(String.raw`(?:process\.env(?:\.|\[\s{0,5}\\?["'\x60])|(?:getenv|environ(?:\.get)?|ENV(?:\.fetch)?)\s{0,5}[([{]\s{0,5}\\?["'])${PASSWORD}`, 'i');
const PRINTS_NAMED = /(?<![\w.$\\/-])(?:printenv|(?:declare|typeset|export)\s+-p)(?![\w.-])/i;
const PASSWORD_WORD = new RegExp(String.raw`(?<![\w$])${PASSWORD}`, 'i');
// the whole environment listed, then filtered for it
const DUMPS = /^\s*(?:env|printenv|set|export\s+-p|(?:get-childitem|gci|ls|dir)\s+env:[\\/]?)\s*$/i;
const FILTERS_PASSWORD = /^\s*(?:grep|egrep|fgrep|rg|findstr|select-string|sls|where-object|where|\?)(?![\w.-])[^\n]*(?:opencode|passw)/i;
// a pid as written or as the shell fills it in (PR 213 review): $( ) with one pair of parentheses inside it, backticks,
// a quoted word, or plain characters. Each piece has its own first character, and all are bounded
const SUBSTITUTED = String.raw`\$\((?:[^()\n]|\([^()\n]{0,80}\)){0,80}\)`;
const PID = '(?:' + SUBSTITUTED + String.raw`|\x60[^\x60\n]{0,80}\x60|"(?:[^"$\n]|\$(?!\()|${SUBSTITUTED}){0,80}"|'[^'\n]{0,80}'|\$(?!\()|[^\\/\s"';|&$\x60()]){1,40}["']?`;
const PROC_ENVIRON_PATH = String.raw`proc[\\/]+${PID}[\\/]+(?:task[\\/]+${PID}[\\/]+)?environ(?![\w.-])`;
const PROC_ENVIRON = new RegExp(String.raw`(?<![\w.-])\/${PROC_ENVIRON_PATH}`, 'i');
const PROC_ENVIRONS = new RegExp(PROC_ENVIRON.source, 'gi');
// ps that prints each process's environment: BSD's e among the dashless letters, and macOS's -E
const PS_WORD = /(?<![\w.$\\/-])ps(?![\w.\\/-])/;
const PS_BSD_ENV = /^[acfghjlmrstuvwxz]*e[acefghjlmrstuvwxz]*$/;
const PS_DASH_ENV = /^-(?!EA$)[AaCcefhjLlMmrSTuvwXx]*E[AaCcefhjLlMmrSTuvwXx]*$/;
function psShowsEnv(seg) {
  const at = PS_WORD.exec(seg);
  if (!at) return false;
  const words = seg.slice(at.index + 2).split(/\s+/).filter(Boolean);
  return PS_BSD_ENV.test(words[0] ?? '') || words.some((w) => PS_DASH_ENV.test(w));
}
const SERVER_PASSWORD = 'server password (#4892): an OpenCode seat\'s server password lets its holder drive that seat\'s server, so no seat prints or reads it, or reads another process\'s environment (/proc/<pid>/environ, ps e, ps -E), where it still is. Searching the code for the name is fine. Anything you need from a process: cb ask';
// #4914: a rule that wants two things in one command judges every cut of it: at each ; & | and line end, and only at
// those outside quotes (quotedSegments, both ways). Any one blocks. The quoted cuts come before dequote, which would
// take the "" of "x\"" for an empty string and lose the quote's end.
// The second way is PowerShell's, where \ is literal. The backtick is its escape only for a PowerShell command: in bash
// it closes a code span, and as an escape it left "see `x`" open, joining the rest of the line (PR 243 review). shell is
// what the adapter's hook says ('bash', 'powershell'); where it says neither, a PowerShell command's name decides
const POWERSHELL_NAME = /(?<![\w.$\\/-])(?:select-string|sls|get-content|get-childitem|gci|set-location|where-object|foreach-object|select-object|copy-item|import-csv)(?![\w.-])/i;
const clean = (t) => dequote(t).replace(EXCLUDE, ' ');
const cutsOf = (stripped, shell) => {
  const backtick = shell === 'powershell' || (shell !== 'bash' && POWERSHELL_NAME.test(stripped));
  return [clean(stripped).match(SEGMENTS) ?? [], quotedSegments(stripped).map(clean), quotedSegments(stripped, backtick ? '\x60' : '').map(clean)];
};
function dumpsPassword(segments) {
  let dumped = false;
  for (const seg of segments) {
    if (dumped && FILTERS_PASSWORD.test(seg)) return true;
    dumped = DUMPS.test(seg);
    if (PRINTS_NAMED.test(seg) && PASSWORD_WORD.test(seg)) return true;
    if (psShowsEnv(seg)) return true;
  }
  return false;
}
function passwordRead(stripped, shell) {
  const text = clean(stripped);
  if (PASSWORD_EXPANDED.test(text) || (RUNS_CODE.test(text) && PASSWORD_IN_CODE.test(text))) return true;
  if (cutsOf(stripped, shell).some(dumpsPassword)) return true;
  // the pid made plain first: a pipe inside its substitution would cut the reader from the path. Made plain both before
  // and after clean: the quoted cuts need it before, and the "" pairs clean takes out count against the pid's length
  const plain = (t) => t.replace(PROC_ENVIRONS, '/proc/0/environ');
  const readsEnviron = (seg) => PROC_ENVIRON.test(seg) && (SECRET_READER.test(seg) || filtersSecret(seg, PROC_ENVIRON)); // (#5145: perl -ne and ruby -pe read the files after their code)
  return [plain(text).match(SEGMENTS) ?? [], ...cutsOf(plain(stripped), shell)].some((cut) => cut.some(readsEnviron) || environFromThere(cut));
}
// #4921: environ read by a relative name after moving into /proc or a process's folder
const PROC_FOLDER = new RegExp(String.raw`(?<![\w.-])\/proc(?:[\\/]+${PID})?(?:[\\/]+task[\\/]+${PID})?[\\/]*["']?(?=[\s;&|)<>]|$)`, 'i');
const ENVIRON_HERE = /(?:^|[\s=<"'])(?:\.[\\/]+)?(?:[\w$*{}]{1,40}[\\/]+)?environ(?![\w.-])/i;
function environFromThere(segments) {
  let there = false;
  for (const seg of segments) {
    if (MOVES.test(seg)) there = PROC_FOLDER.test(seg);
    else if (there && ENVIRON_HERE.test(seg) && SECRET_READER.test(seg)) return true;
  }
  return false;
}
// cheap first: a text with none of these asks for neither
const PASSWORD_HINT = /opencode|passw|environ|(?<![\w.$\\/-])ps\s/i;
// a file path that is a secret file (for an adapter whose agent reads files natively, review I4)
export function secretPath(path, listing = false) {
  return typeof path === 'string' && path !== '' && (SECRET_NAME.test(` ${path}`) || KEY_DIR.test(` ${path}`) || PROC_ENVIRON.test(` ${path}`) || (!listing && piPrivate(path)));
}
// Stripping only removes text: a raw command naming no secret file cannot name one stripped (the cheap test first). A
// backtick substitution inside a message runs before the message goes anywhere (review I1), so with one the message
// text is judged too. #4589: the joined text is judged as well as the raw lines (rawAndJoined, as for the fence, #4587):
// cat \<newline>.env split the reader from the name, and .e\<newline>nv hid the name from the cheap test.
// (called through, not built here: rawAndJoined is defined further down)
function secretRead(raw, shell) {
  return rawAndJoined(workerKeyOne)(raw) ?? rawAndJoined(piFolderOne)(raw) ?? rawAndJoined((c) => secretReadOne(c, shell))(raw)
    ?? rawAndJoined(claudeListedOne)(raw) ?? rawAndJoined(codeSecretOne)(raw);
}
// #3222 S6, with the same message stripping; both cuts, never one instead of the other
const namesKeys = (stage) => KEY_DIR.test(stage);
function workerKeyOne(command) {
  if (!/\.claude-board|CB_KEY_DIR/i.test(dequote(command))) return null;
  const text = dequote(command.includes('`') ? command : stripMessages(command)).replace(EXCLUDE, ' ');
  return keyRead(text.match(SEGMENTS) ?? []) || keyRead(quotedSegments(text)) || fedKeyCode(text) || pipedOn(text, namesKeys) ? WORKER_KEY : null;
}
// #6861: the plain quoted pattern of a search (grep -n "substr(s.key, 8)" db/schema.sql) is text to look for, not a file, so a name in it
// is no read. The whole segment must be one the guard can read: the search command, flags that take no value (none of -e -f -m -A -B -C
// spelled apart, nor -r of rg, which takes one), then a quoted word that does not start with - and holds no $, backtick, backslash, quote of
// the other kind or curly quote (PowerShell closes a string at those), then only plain flags, -A -B -C -m with their digits attached, a
// plain path list, -- or a redirect away. Anything else (-e, -f, --regexp, --file in any spelling, a quoted path) turns the quoted word into
// a file or leaves it unread: the segment is judged as before (PR 495 review). One pass: each token is read once
const GREP_HEAD = /\s*(?:[\w.:~-]*[\/])*(?:(?:e|f)?grep|rg)(?:\.exe)?(?=\s)/iy;
const GREP_WORD = /\s+(\S+)/y;
const GREP_PATTERN = /\s+(?:\x22(?!-)[^\x22\\$\x60\u2018-\u201f]*\x22|\x27(?!-)[^\x22\x27\u2018-\u201f]*\x27)(?=\s|$)/y;
const GREP_SHORT = /^-[nilcvHhosqwFEPIaLRzr]+$/;
const GREP_SHORT_RG = /^-[nilcvHhosqwFEPIaLRz]+$/;
const GREP_AFTER = /^(?:-[ABCm]\d+|--|[\w.\/~:%+=][\w.\/~:%+=-]*|\d?>>?\/dev\/null)$/;
const GREP_PLAIN = new Set(['--line-number', '--ignore-case', '--recursive', '--extended-regexp', '--fixed-strings', '--word-regexp', '--files-with-matches', '--count',
  '--invert-match', '--no-filename', '--with-filename', '--only-matching', '--quiet']);
function patternOff(seg) {
  GREP_HEAD.lastIndex = 0;
  const head = GREP_HEAD.exec(seg);
  if (!head) return seg;
  const short = /rg(?:\.exe)?$/i.test(head[0]) ? GREP_SHORT_RG : GREP_SHORT;
  let at = GREP_HEAD.lastIndex;
  for (;;) { // flags before the pattern
    GREP_WORD.lastIndex = at;
    const w = GREP_WORD.exec(seg);
    if (!w || !w[1].startsWith('-')) break;
    if (w[1] === '--') { at = GREP_WORD.lastIndex; break; }
    if (!(w[1].startsWith('--') ? GREP_PLAIN.has(w[1]) : short.test(w[1]))) return seg;
    at = GREP_WORD.lastIndex;
  }
  GREP_PATTERN.lastIndex = at;
  if (!GREP_PATTERN.exec(seg)) return seg;
  const end = GREP_PATTERN.lastIndex;
  for (let k = end; ;) { // everything after it
    GREP_WORD.lastIndex = k;
    const w = GREP_WORD.exec(seg);
    if (!w) break;
    if (w[1].startsWith('-') && w[1] !== '--' && !/^-[ABCm]\d+$/.test(w[1])) { // a flag: plain ones only
      if (!(w[1].startsWith('--') ? GREP_PLAIN.has(w[1]) : short.test(w[1]))) return seg;
    } else if (!GREP_AFTER.test(w[1])) return seg;
    k = GREP_WORD.lastIndex;
  }
  return `${seg.slice(0, at)} ""${seg.slice(end)}`;
}
function secretReadOne(command, shell) {
  const named = SECRET_NAME.test(command) || SECRET_NAME.test(dequote(command));
  const asks = PASSWORD_HINT.test(dequote(command));
  // #7001: a stuck -F.env has a letter before the name, so nothing above names it: the message commands are read apart
  if (!named && !asks) return MESSAGE_CMD.test(command) && cutsOf(command, shell).some((cut) => cut.some((seg) => messageFile(seg, false))) ? SECRET : null;
  const stripped = command.includes('`') ? command : stripMessages(command);
  if (asks && passwordRead(stripped, shell)) return SERVER_PASSWORD;
  if (!named) return null;
  // #6375: a program that loads its own env file (node --env-file-if-exists=.env.test) uses it where it lives, also when a quoted
  // $( ) puts a reader of its output in the same piece ("$(node --env-file=.env x | tail -1)"): its flag's value names no read
  const used = (seg) => (ENV_FILE_USER.test(seg) ? seg.replace(ENV_FILE_LITERAL, ' ') : seg);
  // (#6861 on main: a plain quoted search pattern is set aside per segment too, patternOff)
  const reads = (s) => { const seg = used(s); return !TEMPLATE_COPY.test(seg) && SECRET_NAME.test(patternOff(seg)) && (SECRET_READER.test(seg) || filtersSecret(seg)); };
  // #6375: the body of a heredoc a script interpreter reads is that language: a reader there is a word that stands as a command
  // would (cat .env, "cat", ".env"), not one written against = or ( (type="button", sort(x)), and a < is a redirect only of the
  // secret itself (<Row key={row.key}> is markup). The code's own reads are codeSecretOne's
  // A body that can start a process (os.system("cat${IFS}.env")) is read as main reads it: as shell text
  const split = scriptBody(stripped, true);
  if (split && scriptRunsNothing(split)) {
    const inBody = (line) => !TEMPLATE_COPY.test(line) && SECRET_NAME.test(line) && (BODY_READER.test(line) || BODY_REDIRECT.test(line) || filtersSecret(line));
    return split.body.split('\n').some(inBody) || cutsOf(split.outside, shell).some((cut) => cut.some(reads)) ? SECRET : null;
  }
  // #6375: the pattern of a read-only search names text to find, not a file (grep -n '\.env' a.ts). Only the pattern is set
  // aside, as #4923 does: the files it searches, a -f/--file list and every other command stay as written
  // #6861 (main, PR 495 review): under PowerShell a quote of the other kind or a curly quote splits a word ('s.key" x' passes
  // s.key on its own), and a splat (@a) or a comma list (a,b) spreads into more words: then no pattern is set aside here
  // Commas in a numeric sed print range belong to that program, not to the search's file operands.
  const operands = shell === 'bash' && stripped.includes('sed') ? sparePatterns(stripped, shell, true) : stripped;
  const spreads = (operands.includes('"') && operands.includes("'")) || /[‘-‟@,]/.test(operands);
  const cuts = cutsOf(spreads ? stripped : sparePatterns(stripped, shell), shell);
  // #7001: a message command's file argument is a read too; the command names a secret file, so a value the shell fills in may be it
  return cuts.some((cut) => cut.some(reads)) || cutsOf(command, shell).some((cut) => cut.some((seg) => messageFile(seg, true))) ? SECRET : null;
}
// #7001: gh, cb and git (commit, tag, notes, merge) send the content of a file they are given to GitHub, git history or the
// board (--body-file, --notes-file, -F, --fil by git's prefix rule, -FS stuck, gh gist create S), so a secret file there is a
// read, as cat is. No list of flags: any word of the command that is a secret path, once its quotes and an option prefix (-F,
// --opt=) are off, counts. A message that only mentions a name is one word with blanks in it, not a path. Fail closed: a word the
// shell fills in ($f, `x`, %f%) counts as the secret the whole command names.
// git's subcommand is one of the next words, not a scan back from the end of the segment (that was quadratic in the number of
// git-like words). Past this many words it is still read as a message command, so a long option list cannot hide the file
const MESSAGE_CMD = /(?<![\w.$\\/-])(?:(?:gh|cb|git)(?:\.exe)?(?=[ \t]))/i;
const GIT_MSG = /^(?:commit-tree|commit|tag|notes|merge)$/i;
const GIT_MSG_WORDS = 32;
const WORDS = /"[^"]*"|'[^']*'|[^\s"']+/g;
const msgWord = (w) => w.replace(/^["']|["']$/g, '');
function messageFile(seg, named) {
  if (!MESSAGE_CMD.test(seg)) return false;
  const words = seg.match(WORDS) ?? [];
  let send = false;
  for (let i = 0; i < words.length && !send; i++) {
    const bare = msgWord(words[i]);
    if (/^(?:gh|cb)(?:\.exe)?$/i.test(bare)) { send = true; break; }
    if (!/^git(?:\.exe)?$/i.test(bare)) continue;
    const end = Math.min(words.length, i + 1 + GIT_MSG_WORDS);
    for (let j = i + 1; j < end; j++) if (GIT_MSG.test(msgWord(words[j]))) { send = true; break; }
    if (!send && words.length > i + 1 + GIT_MSG_WORDS) send = true;
  }
  if (!send) return false;
  for (const w of words) {
    const v = w.replace(/^-{1,2}[\w-]*=?/, '').replace(/^["']|["']$/g, '');
    if (v && !/\s/.test(v) && (SECRET_NAME.test(v) || (named && /^[$%!\x60]/.test(v)))) return true;
  }
  return false;
}
// only a value written out plainly: one that runs something ($(cat .env), `cat .env`, $(<.env), a quote) is left to be read
const ENV_FILE_LITERAL = /--env-file(?:-if-exists)?(?:=|[ \t]+)[\w.\/~:@+,%-]*/g;
const ENV_FILE_USER = /(?<![\w.$\\/-])(?:node|deno|bun|tsx|docker|podman|docker-compose|uv)(?:\.exe)?(?![\w.\\/-])/i;
const BODY_READER = new RegExp(String.raw`(?:(?<![\w.$\\/-])|(?<=^|[\s;&|("'\x60])[^\s;&|"'()\x60]*[\\/])(?:${[...SECRET_READERS, ...LINK_MAKERS].join('|')})(?:\.(?:exe|com|bat|cmd))?(?=[\s"'\x60;&|)]|$)|(?:^|[\s;&|("'\x60])\.(?=[ \t])`, 'i');
const BODY_REDIRECT = new RegExp(String.raw`(?<![<\d])<(?![<(])[ \t]*["']?(?:[^\s"';&|<>()]*[\\/~=:@,{$])?` + SECRET_NAME_BODY, 'i');
// #4921: perl and ruby with -n or -p read the files named after their code
const FILTER_RUNNER = /(?<![\w.$-])(?:perl|ruby)[\d.]{0,12}(?:\.exe)?(?=[ \t])/;
const FILTER_FLAG = /[ \t]-[0acFilnpswWX]{0,8}[np][0-9acFilnpsweEW]{0,8}(?![\w-])/;
// the code an interpreter's flag takes, so that what is left holds only what the script is handed
const INLINE_CODE = /([ \t](?:-[a-zA-Z0-9]{0,8}[ceEp]|eval)[ \t]*)(?:'[^']*'|"(?:\\.|[^"\\])*")/g;
function filtersSecret(seg, name = SECRET_NAME) {
  const at = FILTER_RUNNER.exec(seg);
  return !!at && FILTER_FLAG.test(seg.slice(at.index)) && name.test(seg.replace(INLINE_CODE, '$1'));
}

// The fence (#4345). A squad seat runs under bypassPermissions, so the guard's hook entry in ~/.claude/settings*.json
// (or a repo's .claude/settings*.json) and ~/.claude-board (the installed guard, the runner config) are all that stand
// between it and anything: no role writes them from a shell, and none runs the guard installer (it installs whatever
// guard its own checkout holds). Reading stays open. kit/permissions/<role>.json denies the same paths to Edit/Write
// (Claude seats); the other agents' shims pass their edit targets to evaluate, which applies editFence (#4002).
// A tripwire, not a sandbox: it reads command text, so a script the seat wrote and then runs (node fix.mjs) or a path
// built in a variable passes. It stops the accident and the injected command; the boundary is OS permissions.
// Per segment (review I3): a segment that names a fence path blocks when it also has a writer (git unless a known read
// subcommand, a formatter only with its write flag: #4002 review 68-I1), an in-place edit, an interpreter with a write
// call, or a redirect INTO a fence path; after a cd into ~/.claude or ~/.claude-board any later writer or redirect blocks.
// Fence paths: .claude/settings*.json anywhere, the .claude folder itself (moving or deleting it, a git write in it), and
// .claude-board; a repo's .claude/skills, agents, worktrees are ordinary work. Spellings that hide the path count: quote
// pairs and a backslash inside the word (.cla""ude, .cl\aude), a glob (.cl*, .claud?), trailing dots (.claude.), the 8.3
// name (CLAUDE~1), ./ and seg/../ (review 68-I2). A URL names no local file. Fail closed. Linear: a few single-pass
// tests per segment.
// PR 77 review I2: a backtick starts and ends a path too (echo `cp x ~/.claude/settings.json` hid it)
// #5014: and a redirect needs no space, so > starts a path (x>.claude/settings.json) and < ends one (tee <path><in)
const TICK = '`';
// #5125: a comma is a list separator in PowerShell (Remove-Item a, .claude/settings.json, b), so it ends and starts a name
const FENCE_LEAD = String.raw`(?:^|[\s"'=:(\\/~>,` + TICK + '])';
// #5111: and the quote after a name may be escaped (bash -c "cp x \".codex/hooks.json\""); its backslashes are read from
// the first of their run, so a long run stays linear
const FENCE_END = String.raw`(?=[\s"';&|)<>,` + TICK + String.raw`]|(?<!\\)\\+["']|$)`;
const FENCE_NAME = String.raw`(?:\.claude\.*|claude~\d)`;
const FENCE_PATH = new RegExp(FENCE_LEAD + String.raw`(?:\.claude-board\.*(?=[\\/\s"';&|)<>,` + TICK + String.raw`]|$)|${FENCE_NAME}(?:[\\/]+settings[\w.*?-]*\.json|[\\/]*)${FENCE_END}|\.c[\w.-]{0,64}[*?[][^\s/\;&|]{0,64}${FENCE_END}|\.c[\w.-]{0,64}[*?[][^\s/\;&|]{0,64}[\\/]+settings[\w.*?-]*\.json${FENCE_END})`, 'i');
// The other agents' own guard and config files (#4002 install gate): the hook file each adapter's guardInstallSpec names
// (~/.codex/hooks.json, a seat's .agents/hooks.json, OpenCode's plugins folder), Codex's config and profiles (hook trust,
// [features] hooks), every OpenCode config (opencode.json[c] anywhere: plugins, permissions, MCP) and all of ~/.gemini
// (agy's settings, trusted workspaces, global hooks and MCP), and the Codex and OpenCode config folders themselves (moving
// or deleting one, a cd into one). test/guard-fence-agents.test.ts pins it to the adapters.
// Review 68-I1: the repo-level names stay fenced anywhere (a repo's own .codex hooks run unreviewed under Codex's hook-trust
// bypass, .agents/hooks.json runs in a trusted agy folder, a repo's opencode.json or .opencode/plugins load into a seat),
// but ~/.gemini and ~/.config/opencode only under a home folder: a repo's .gemini/ (a styleguide) is not agy's config.
// Trailing dots (Windows drops them) and the 8.3 names (CODEX~1) count, as for .claude.
// #4964: and every .pi folder with all in it, anywhere: a repo's .pi/ holds project-local extensions, which run inside Pi,
// and ~/.pi/agent holds settings (shellCommandPrefix is added to a command after the guard judged it) and extensions
// #5004: OpenCode 2.x's TUI loads what cli.json and tui.json[c] list, reloads it while it runs, and holds the server
// password. So tui.json[c] anywhere, cli.json[c] and config.json[c] in an opencode or .opencode folder (the bare names
// are too common), and, since a plugin file may have any name, all of the config folders 2.x reads outside the home's
// .config: one named by XDG_CONFIG_HOME (a seat's own is one), the Windows roaming folder and the machine's folders
// #5108: AGENTS.md and AGENTS.override.md in a .codex folder (~/.codex's are instructions every Codex seat on the
// machine loads), and a repo's .opencode tool, agent, command and mode folders, singular or plural, as OpenCode scans
// them: custom tools run code, the others are instructions and permissions
// #5112: and every .agents/skills (Codex loads it from the working folder up to the repository root and from the home,
// OpenCode too) with the .agents folder itself; its other folders, such as a repo's rules, are free
// #5171: and a repo's .gemini/skills and _agents/skills (agy loads workspace skills there; _agents with the folder itself, as
// .agents); the rest of a repo's .gemini stays free (review 68-I1). .claude/skills and .cursor/skills stay free (the lead:
// builders edit project skills as normal work, and review reads them)
// In a 2.x seat XDG_CONFIG_HOME is the board-made folder itself, which a seat never has to write, and a link planted in
// it under any name reaches the installed guard two levels up (PR 275 reviews). So, as ~/.claude-board is, it is held
// whole, whatever follows: any use of the value, read by its opening alone ($X, ${X...}, $env:X, ${env:X}, %X...% and
// !X...!), so no fallback, trim or rewrite form needs listing
// #5076: the folder PI_CODING_AGENT_DIR names (Pi's settings, extensions and keys) is held the same way
const XDG_VALUE = /(?:\$\{?(?:env:)?|[%!])(?:XDG_CONFIG_HOME|PI_CODING_AGENT_DIR|GROK_HOME)(?!\w)/i;
const OPENCODE_FOLDER_AT = String.raw`(?:\$\{?(?:env:)?(?:APPDATA|PROGRAMDATA)\}?|%(?:APPDATA|PROGRAMDATA)%|AppData[\\/]+Roaming|ProgramData|Application Support|[\\/]etc)[\\/]+opencode\.*`;
const OPENCODE_UI = String.raw`tui\.jsonc?\.*|(?:\.?opencode\.*|openco~\d)[\\/]+(?:cli|config)\.jsonc?\.*|` + OPENCODE_FOLDER_AT + String.raw`(?:[\\/]+[^\s"';&|)>]*)?`;
const AGENT_FENCE = new RegExp(FENCE_LEAD + '(?:' + OPENCODE_UI + String.raw`|(?:\.pi\.*|pi~\d|\.grok\.*|grok~\d)(?:[\\/]+[^\s"';&|)>]*)?|(?:\.cursor\.*|cursor~\d)[\\/]+(?:hooks|mcp)\.json\.*|(?:\.codex\.*|codex~\d)(?:[\\/]+(?:hooks\.json|[\w.-]*\.toml|agents(?:\.override)?\.md)\.*|[\\/]*)|(?:\.agents\.*|agents~\d)(?:[\\/]+(?:hooks\.json\.*|skills?\.*(?:[\\/]+[^\s"';&|)>]*)?)|[\\/]*)|(?:\.gemini\.*|gemini~\d)[\\/]+skills\.*(?:[\\/]+[^\s"';&|)>]*)?|_agents\.*(?:[\\/]+skills\.*(?:[\\/]+[^\s"';&|)>]*)?|[\\/]*)|opencode\.jsonc?\.*|(?:\.opencode\.*|openco~\d)(?:[\\/]+(?:plugin|tool|agent|command|mode|skill)s?\.*(?:[\\/]+[^\s"';&|)>]*)?|[\\/]*))` + FENCE_END, 'i');
// #4551 (review 68-m3): bash's $USERPROFILE (Git Bash has it) and PowerShell's ${env:USERPROFILE} too
const HOME = String.raw`(?:~|\$\{?(?:HOME|USERPROFILE)\}?|\$\{?env:(?:USERPROFILE|HOME)\}?|%USERPROFILE%|[\\/](?:Users|home)[\\/]+[^\\/\s"';&|)>]+|[\\/]root)[\\/]+`;
// #4964: a hidden-folder glob under a home folder that hides Pi's name (~/.?i, ~/.[p]i, ~/.*) with agent behind it
const PI_GLOBBED = new RegExp(HOME + String.raw`\.(?:[?*]|\[[^\]\s\\/]{1,8}\])[\w*?[\]-]{0,16}[\\/]+agent(?![\w-])`, 'i');
// ~/.config/opencode whole (#5004): TUI plugin files, custom tools and the CLI config all run or load code
const HOME_AGENT_FENCE = new RegExp(HOME + String.raw`(?:(?:\.gemini\.*|gemini~\d)(?:[\\/]+[^\s"';&|)>]*)?|\.config\.*[\\/]+opencode\.*(?:[\\/]+[^\s"';&|)>]*)?)` + FENCE_END, 'i');
// #4921: an inline script reads a file by a call of its own, which no reader word names. A further reading judges each
// statement of the script (marked as #5086 marks them): a secret file's name in quotes among a reading call's arguments
// or in the receiver of a reading method, or in a name an earlier statement set to one. A name outside quotes is a
// property (row.key), one beside the call is data ('.env' in open('.gitignore').read()), and a write-only open reads
// nothing. Each call looks at a capped stretch, which keeps the pass linear
const SCRIPT_READ = /(?<!\w)(?:open(?:Sync)?|readFile(?:Sync)?|readTextFile(?:Sync)?|createReadStream|openAsBlob|copyfile|copy2|copytree|copy|copyFile(?:Sync)?|cp(?:Sync)?|move|require|(?:File|IO)\.(?:read|readlines|binread|foreach|new)|Bun\.file|FileInput|fileinput\.input|getlines?|read_text|read_bytes)(?!\w)/g;
// PHP names its functions in any case (FILE_GET_CONTENTS(".env") runs), so these are written out as classes of both cases, and read only in a statement of PHP code
// (the other languages' names stay exact: File(".env") there is an in-memory file or an alias, #5145 R3)
const anyCase = (word) => word.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const PHP_READS = ['file_get_contents', 'readfile', 'fopen', 'fpassthru', 'parse_ini_file', 'copy', 'file'].map(anyCase).join('|');
const SCRIPT_READ_PHP = new RegExp(`(?:${SCRIPT_READ.source})|(?<!\\w)(?:${PHP_READS})(?!\\w)`, 'g');
const COPIES = /^(?:copy|cp|move)/;
const COPIES_PHP = /^(?:copy|cp|move)/i;
const NO_PARENS = /^[ \t]+(?:(?:my|local)[ \t]+)?(?:[$*]?\w+[ \t]*,|\\?[\x22\x27])/;
const WRITE_ONLY = /[(,][ \t]*(?:mode[ \t]*=[ \t]*|flags?[ \t]*:[ \t]*)?\\?[\x22\x27](?:(?:[wax][bt]?|[bt][wax]|>>?)\\?[\x22\x27]|>)/;
const LITERAL = /\\?([\x22\x27\x60])((?:(?!\\?\1)[^\n])*)\\?\1/g;
const SCRIPT_ARGS = 300, SCRIPT_NAMES = 16;
const ARGV = /(?<!\w)(?:argv|ARGV)(?!\w)/;
const ENV_FILE = /--env-file(?:-if-exists)?(?:=|[ \t]+)[^\s;&|]*/g;
// the call's arguments from its (, to its ) or the cap; first: to the first comma of its own
function argumentsAt(code, at, first) {
  let depth = 0, quote = '', i = at;
  const end = Math.min(code.length, at + SCRIPT_ARGS);
  for (; i < end; i++) {
    const c = code[i];
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'" || c === '\x60') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && --depth <= 0) break;
    else if (first && c === ',' && depth === 1) break;
  }
  // #4921 review: the cap ended it, so the rest of the call was not read
  return { text: code.slice(at, i + 1), cut: i >= end && end < code.length };
}
// what a method is called on: names, dots and whole bracket pairs back from its dot
function receiverAt(code, dot) {
  let depth = 0, i = dot - 1;
  const stop = Math.max(0, dot - SCRIPT_ARGS);
  for (; i >= stop; i--) {
    const c = code[i];
    if (c === ')' || c === ']') depth++;
    else if (c === '(' || c === '[') { if (!depth) break; depth--; }
    else if (!depth && !/[\w.$]/.test(c)) break;
  }
  return { text: code.slice(i + 1, dot), cut: i < stop && stop > 0 };
}
// the rule a text's quoted names fall under, each alone and put together as a path join does
function quotedSecret(text) {
  const parts = Array.from(text.matchAll(LITERAL), (m) => m[2]);
  if (!parts.length) return null;
  const paths = [...parts, parts.join('/')];
  if (paths.some((p) => KEY_DIR.test(` ${p}`))) return WORKER_KEY;
  if (paths.some((p) => piPrivate(p))) return PI_PRIVATE;
  if (paths.some((p) => PROC_ENVIRON.test(p)) || (parts.some((p) => /^\/proc(?![\w.-])/.test(p)) && parts.some((p) => /(?<![\w.-])environ$/.test(p)))) return SERVER_PASSWORD;
  return paths.some((p) => SECRET_NAME.test(` ${p}`)) ? SECRET : null;
}
// a plain string of the code: a call written inside one is text the script handles, as an edit of a test file is
const STRING = /\\?([\x22\x27])((?:(?!\\?\1)[^\n])*)\\?\1/g;
// what each reading call of a statement is handed: [its receiver or null, its arguments]
function* readsIn(statement) {
  const strings = statement.matchAll(STRING);
  let text = strings.next().value;
  const php = statement.startsWith(CODE_MARK + PHP_MARK);
  for (const m of statement.matchAll(php ? SCRIPT_READ_PHP : SCRIPT_READ)) {
    while (text && text.index + text[0].length <= m.index) text = strings.next().value;
    if (text && text.index < m.index) continue;
    const name = m[0], after = m.index + name.length;
    const method = statement[m.index - 1] === '.';
    const paren = /^[ \t]*\(/.exec(statement.slice(after, after + 8));
    const found = paren ? argumentsAt(statement, after + paren[0].length - 1, (php ? COPIES_PHP : COPIES).test(name))
      : /^(?:open|File\.|IO\.)/.test(name) && NO_PARENS.test(statement.slice(after, after + 80)) ? { text: statement.slice(after, after + SCRIPT_ARGS), cut: statement.length > after + SCRIPT_ARGS } : null;
    if (found === null || (name.startsWith('open') && WRITE_ONLY.test(found.text))) continue;
    const receiver = method && /^(?:open$|read_)/.test(name) ? receiverAt(statement, m.index - 1) : null;
    yield [receiver?.text ?? null, found.text, found.cut || !!receiver?.cut];
  }
}
function codeSecretOne(command) {
  // an escaped quote (\".env\") ends a name as a plain one does
  if (!SECRET_NAME.test(command.replace(/\\(?=[\x22\x27])/g, ' ')) && !/claude-board|CB_KEY_DIR|environ|\.aws|\.kube|\.docker|\.pi/i.test(command)) return null;
  const marked = codeMarked(command.includes('\x60') ? command : stripMessages(command));
  if (!marked) return null;
  let held = null, argv = false;
  const names = new Set();
  for (const statement of marked.split('\n')) {
    if (!statement.startsWith(CODE_MARK)) continue;
    let cutName = null, cutKept = null; // the secret rule the whole statement names, or a held name it uses: each looked for once, and only past a cap
    for (const [receiver, args, cut] of readsIn(statement)) {
      const why = quotedSecret(args) ?? (receiver && quotedSecret(receiver));
      if (why) return why;
      // past the stretch read, a secret name may lie unread: one anywhere in the statement refuses
      if (cut) {
        if ((cutName ??= quotedSecret(statement) ?? false)) return cutName;
        // and a name an earlier statement set to a secret file, anywhere in this one
        cutKept ??= (held && held.pattern.exec(statement.replace(LITERAL, ' '))) || false;
        if (cutKept) return held.why.get(cutKept[0]);
      }
      const bare = `${receiver ?? ''} ${args}`;
      argv ||= ARGV.test(bare);
      const kept = held?.pattern.exec(bare.replace(LITERAL, ' '));
      if (kept) return held.why.get(kept[0]);
    }
    const set = KEPT_PATH.exec(statement);
    const why = set && quotedSecret(statement);
    if (why && names.size >= SCRIPT_NAMES && !names.has(set[1])) return SECRET; // one more name than are held
    if (why && !names.has(set[1])) {
      names.add(set[1]);
      held = { pattern: new RegExp(String.raw`(?<![\w.])(?:${[...names].join('|')})(?!\w)`), why: new Map([...(held?.why ?? []), [set[1], why]]) };
    }
  }
  // a path the script is handed stands outside its code, in the command that starts the interpreter
  const handed = (seg) => CODE_RUNNER.test(seg) && SECRET_NAME.test(seg);
  return argv && (command.replace(ENV_FILE, ' ').replace(INLINE_CODE, '$1').match(SEGMENTS) ?? []).some(handed) ? SECRET : null;
}
// #4921: Claude's credentials go along when its folder under a home is listed with the hidden files and the list is piped
// to a reader (a find of that folder is refused already, as a read of a folder above a protected one)
const CLAUDE_HOME = new RegExp(String.raw`(?:~|\$\{?(?:env:)?(?:HOME|USERPROFILE)\}?|%USERPROFILE%|[\\/](?:Users|home)[\\/]+[^\\/\s"';&|)>]+|[\\/]root)["']?[\\/]+\.claude[\\/]*["']?(?=[\s;&|)<>]|$)`, 'i');
const LISTS_HIDDEN = /^[\s({]*(?:ls|gci|get-childitem|dir)(?![\w.-])(?=[^|]*[ \t](?:-[1CcdFfghiklnoqrRSstuUx]*[aA][1aAcCdFfghiklnoqrRSstuUx]*|-force|--all|--almost-all)(?![\w-]))/i;
const listsClaudeHome = (stage) => LISTS_HIDDEN.test(stage) && CLAUDE_HOME.test(stage);
const claudeListedOne = (command) => (/\.claude/i.test(command) && pipedOn(dequote(command.includes('\x60') ? command : stripMessages(command)), listsClaudeHome) ? SECRET : null);

// #5058: OpenCode's machine-wide folder, which every 2.x server reads and watches, plugins included, whatever the seat's
// own settings say: %ProgramData%\opencode (C:\ProgramData lets any user create it), /etc/opencode and
// /Library/Application Support/opencode (the program's own config discovery; cli/agents/opencode2.ts names the same).
// #5004's OPENCODE_FOLDER_AT holds the plain spellings; here are the other names of those folders, Join-Path, and the
// move toward them
const DATA_VAR = String.raw`(?:\$\{?(?:env:)?(?:ProgramData|ALLUSERSPROFILE)\}?|%(?:ProgramData|ALLUSERSPROFILE)%|!(?:ProgramData|ALLUSERSPROFILE)!)`;
// by name: ProgramData, its short name, its All Users link, the macOS folder; /etc only where a path starts
const DATA_NAMED = String.raw`(?:(?<![\w-])(?:programdata|progra~\d|all\\? users)\.*|library[\\/]+application\\? support\.*|(?<![^\s"'=:(>\x60])[\\/]+etc\.*)`;
// #6639: Grok's root-owned folder (/etc/grok: the enforced hook and its guard copy) by the same names
const SYSTEM_OPENCODE = String.raw`(?:opencode\.*|openco~\d|grok\.*)`;
// the folder and all in it; after a variable also as the next word (Join-Path $env:ProgramData opencode, New-Item -Name)
const SYSTEM_FENCE = new RegExp(String.raw`(?:${DATA_VAR}["')]{0,3}(?:[\\/]+|\s+(?:-(?:ChildPath|Name)\s+)?)|${DATA_NAMED}["']?[\\/]+)["']?${SYSTEM_OPENCODE}(?:[\\/]+[^\s"';&|)>]*)?` + FENCE_END, 'i');
const SYSTEM_ABOVE = new RegExp(String.raw`(?:${DATA_VAR}|${DATA_NAMED})`, 'i');
// a cd that ends in the folder above it, and there the folder by its relative name
const SYSTEM_ABOVE_DIR = new RegExp(String.raw`(?:${DATA_VAR}|${DATA_NAMED})[\\/]*["')]{0,3}\s*$`, 'i');
const SYSTEM_RELATIVE = new RegExp(String.raw`(?<![^\s"'=:(>\x60])(?:\.[\\/]+)?${SYSTEM_OPENCODE}(?=[\\/\s"';&|)<>\x60]|$)`, 'i');
// making the folder is how a plugin gets in, so there mkdir counts as a write
const MAKES_FOLDER = /(?<![\w.\\/-])(?:mkdir|md)(?![\w.\\/-])/i;
const MAKES_BY_CALL = /(?<!\w)(?:createdirectory|extracttodirectory)(?!\w)/i;
// PR 299 review: the folder can also be put together from its parent and its name (New-Item -Path <parent> -Name
// opencode, Join-Path in either order, [IO.Path]::Combine), or come with what is copied or extracted into ProgramData
const OPENCODE_STEP = new RegExp(String.raw`(?<![^\s"'(,=:\\/\x60])${SYSTEM_OPENCODE}(?=[\\/\s"'),;&|<>\x60]|$)`, 'i');
// a path that is ProgramData itself, or another of the parents itself (as canonical gives it)
const SYSTEM_DRIVE = String.raw`(?:%(?:System|Home)Drive%|!(?:System|Home)Drive!|\$\{?(?:env:)?(?:System|Home)Drive\}?)`;
const DATA_FOLDER = String.raw`(?:programdata|progra~\d|(?:documents/? and/? settings|users)/all/? users)`;
// \x02 is a folder reached by .. past a variable or ~ (see canonical): there the folder's name is taken for it
const DATA_ITSELF = new RegExp(String.raw`^(?:${DATA_VAR}|(?://[^/]+/[a-z]\$|(?://(?:\?/)?)?[a-z]:|/{1,2}(?:(?:mnt|cygdrive)/)?[a-z]|${SYSTEM_DRIVE})/${DATA_FOLDER}|\x02/(?:${DATA_FOLDER}|all/? users))$|^/(?:programdata|progra~\d)$`, 'i');
const PARENT_ITSELF = /^\/(?:private\/)?etc$|library\/application\/? support$/i;
const DATA_NAME = /^(?:programdata|progra~\d)$/i;
const PATH_WORD = /"[^"]*"|'[^']*'|[^\s(),"';]+/g;
// a segment's words as paths: quotes and an option's name off, / only
const pathWords = (seg) => (seg.match(PATH_WORD) ?? []).map((w) =>
  w.replace(/^["']|["']$/g, '').replace(/^--?(?:[a-z](?=["'$%!\\/]|[a-z]:[\\/])|[\w-]+[=:])/i, '').replace(/\\/g, '/').replace(/(?!^)\/{2,}/g, '/'));
// one form per path, so one test covers every spelling: a relative one joined to the folder the shell stands in, then
// . and .. folded and each name's trailing dots and spaces cut, as Windows cuts them
const ROOTED = /^(?:[\\/~$%!]|[a-z]:)/i;
const DRIVE_ROOT = new RegExp(String.raw`^(?:[a-z]:|${SYSTEM_DRIVE})$`, 'i');
const DRIVE_RELATIVE = /^[a-z]:(?![\\/])/i;
const UNKNOWN = '\x02';
const VARIABLE = /^[$%!~]/;
function canonical(word, here = null) {
  // a drive with no separator after it (C:name, C:) is the folder the shell stands in on that drive
  const named = here && DRIVE_RELATIVE.test(word) ? word.slice(2) || '.' : word;
  const path = here && !ROOTED.test(named) ? `${here.endsWith('/') ? here.slice(0, -1) : here}/${named}` : named;
  let lead = /^\/*/.exec(path)[0];
  const parts = [];
  for (const raw of path.slice(lead.length).split('/')) {
    if (raw === '..') {
      const top = parts.at(-1);
      // .. at a drive's or a share's root stays there. Past a variable or ~ it leads somewhere unknown, and stays so
      if (top === UNKNOWN || (top && (DRIVE_ROOT.test(top) || (lead.length > 1 && parts.length < 3)))) continue;
      if (top && VARIABLE.test(top)) {
        lead = '';
        parts.length = 0;
        parts.push(UNKNOWN);
      } else if (top && top !== '..') parts.pop();
      else if (!lead) parts.push(raw);
      continue;
    }
    let end = raw.length;
    while (end && (raw[end - 1] === '.' || raw[end - 1] === ' ')) end--;
    if (end) parts.push(raw.slice(0, end));
  }
  return lead + parts.join('/');
}
// the words that mean the folder the shell stands in read as ., and $( ) around a ProgramData variable comes off
const CWD_WORD = /\$?\([ \t]{0,8}(?:pwd(?:[ \t]{1,8}-[lp])?|get-location|gl)[ \t]{0,8}\)(?:\.(?:provider)?path(?!\w))?|\x60pwd\x60|(?:\$\{pwd\}|\$pwd(?!\w))(?:\.(?:provider)?path(?!\w))?|%cd%|!cd!|(?<![^\s\x22\x27=>])~\+(?!\w)/gi;
const WRAPPED_DATA = new RegExp(String.raw`\$\([ \t]{0,8}(${DATA_VAR})[ \t]{0,8}\)`, 'gi');
// a cd behind a bracket, a { , a shell keyword or the opening of a shell's command string, and cd.. or cd\ written
// together
const BEHIND = /^(?:[^{]*\{)?(?:[\s({\x22\x27]|(?:then|do|else|builtin|command|cmd(?:\.exe)?|bash|sh|zsh|pwsh|powershell)(?=\s)|(?:\/[ck]|-(?:c|lc|command))(?=\s))*(?=(?:cd|chdir|pushd|popd|sl|set-location|push-location|pop-location)(?![\w-]))/i;
const GLUED_CD = /^(\s*(?:cd|chdir))(?=\.\.|[\\/])/i;
// a value written with an operator in its braces (${X%/}, ${X:-y}, ${X[1]#}) reads as the value itself; one that cuts
// the last name off (%/*) as the folder above it. Braces that do not close in the segment take its rest with them
const BRACED = /\$\{((?:env:)?(?:ProgramData|ALLUSERSPROFILE|SystemDrive|HomeDrive)|PWD|OLDPWD|DIRSTACK)(?!\w)/gi;
// what opens and closes braces; an escaped character and a quoted run are text
const BRACE_MARKS = /\\.|\x27[^\x27]*\x27|\x22[^\x22]*\x22|\$\{|\}/g;
function unbraced(seg) {
  const start = new RegExp(BRACED), marks = new RegExp(BRACE_MARKS);
  let out = '', done = 0;
  for (let m; (m = start.exec(seg));) {
    let depth = 1, end = seg.length;
    marks.lastIndex = start.lastIndex;
    for (let b; depth && (b = marks.exec(seg));) {
      if (b[0] === '${') depth++;
      else if (b[0] === '}' && !--depth) end = marks.lastIndex;
    }
    out += `${seg.slice(done, m.index)}$${m[1]}${seg.slice(start.lastIndex, end).includes('%/*') ? '/..' : ''}`;
    done = start.lastIndex = end;
  }
  return out + seg.slice(done);
}
const spellOut = (seg) => unbraced(seg.replace(BEHIND, '').replace(GLUED_CD, '$1 ')).replace(WRAPPED_DATA, '$1').replace(CWD_WORD, '.');
// the folder the last cd left, as the shell writes it
const OLD_WORD = /\$\{?OLDPWD(?!\w)\}?|(?<![^\s\x22\x27=>])~-(?!\w)/g;
// a folder of the shell's stack: ~1, ~+1, ~-1, $DIRSTACK (zsh: $dirstack), $(dirs +1). Which one is not followed: it is
// taken for a protected folder a cd on this line went to
const STACK_WORD = /(?<![^\s\x22\x27=>])~[+-]?\d{1,3}(?![\w.~-])|\$(?:DIRSTACK|dirstack)(?!\w)(?:\[[^\]\n]{0,8}\])?|(?:\$\(|\x60)[ \t]{0,8}dirs(?![\w.-])(?:[ \t]{1,8}[-+]\w{1,3}){0,4}[ \t]{0,8}[)\x60]/g;
// a folder put back into a segment as a word: ProgramData itself by one name, as some of its spellings hold blanks
const asWord = (path) => () => (DATA_ITSELF.test(path) ? '$ProgramData' : path);
// where a cd leaves the shell, as far as its words say: the word under ProgramData if one is, else the last. No real
// folder's name is longer than the cap, which keeps a long chain of cds linear
function movedTo(seg, here) {
  const to = pathWords(seg.replace(CD, '').replace(REDIRECT_TARGET, ' ')).filter((w) => !w.startsWith('-')).map((w) => canonical(w, here));
  const at = to.find((p) => SYSTEM_ABOVE.test(p)) ?? to.at(-1);
  return at && at.length <= 300 ? at : null;
}
// the way back: cd - to the folder the last cd left, popd to the one the last pushd left. pushd +N (zsh: cd +N too), and
// a bare pushd, which swaps, go to one the stack holds: a protected folder a cd went to is taken for it. popd +N only
// drops an entry
const PUSHES = /^\s*(?:pushd|push-location)\s/i;
const ROTATES = /^\s*(?:pushd|push-location|cd|chdir)\s+[+-]\d/i;
const SWAPS = /^\s*pushd(?![\w-])[\s\d)}\x22\x27]*$/i; // judged with the redirects off
const POPS = /^\s*(?:popd|pop-location)(?![\w-])(?!\s+[+-]\d)/i;
const CD_BACK = /^\s*(?:cd|chdir|set-location|sl|pushd|push-location)\s+(?:(?:-[LPe]|--)\s+)*["']?-(?![\w-])/i;
const composed = (seg) => {
  if (!OPENCODE_STEP.test(seg)) return false;
  const joins = JOINS.test(seg);
  return pathWords(seg).some((w) => {
    const p = canonical(w);
    return DATA_ITSELF.test(p) || PARENT_ITSELF.test(p) || (joins && DATA_NAME.test(p));
  });
};
const JOINS = /(?<![\w-])join-path(?![\w-])|path\]::combine/i; // there ProgramData is the start of a path, not the target
const UNPACKS = /(?<![\w.\\/-])(?:unzip|tar|7z|7za|expand-archive|(?:git|gh[ \t]+repo)[ \t]+clone)(?![\w.\\/-])/i;
// icacls with no switch that changes anything only lists permissions
const ACL_LISTING = /^\s*(?:[^\s;&|]*[\\/])?icacls(?:\.exe)?(?![\w.-])(?![^;&|]*[ \t]\/{1,2}(?:grant|deny|remove|setowner|inheritance|inheritancelevel|reset|restore|setintegritylevel|substitute)(?![a-z]))/i;
// where a segment's own command starts (after a {, sudo or cmd /c too): a word some other command is given is not it
const AT_COMMAND = String.raw`^(?:[^{]*\{)?(?:[\s({&\x22\x27]|\$\w{1,64}[ \t]{0,8}=|(?:sudo|time|env|nohup|command|xargs)(?=\s)|cmd(?:\.exe)?(?=\s)|\/[ck](?=\s))*`;
// a copy or move that names no destination (PowerShell's, cmd's), or a link (ln <source>), writes to the folder the
// shell stands in
// #5106: named by its path too (/bin/cp, C:/Windows/System32/xcopy.exe)
const COPIERS = new RegExp(AT_COMMAND + String.raw`(?:[^\s\x22\x27;&|()<>]*[\\/])?(copy-item|cpi|cp|copy|xcopy|move-item|mi|mv|move|ln)(?:\.exe)?(?![\w.\\/-])`, 'i');
const VALUE_OPTION = /^-(?:filter|include|exclude|erroraction|ea|errorvariable|ev|warningaction|wa|warningvariable|wv|informationaction|infa|informationvariable|iv|outvariable|ov|outbuffer|ob|pipelinevariable|pv|progressaction|credential|tosession|fromsession)$/i;
const XCOPY_SWITCH = /^\/(?:-?[a-z?]|compress|sparse|exclude)(?::.*)?$/i;
function noDestination(seg) {
  const m = COPIERS.exec(seg);
  if (!m) return false;
  // (a bracketed expression is one operand)
  const args = seg.slice(m[0].length).replace(REDIRECT_TARGET, ' ').replace(/\([^()]{0,300}\)/g, ' x ').replace(/,[ \t]*/g, ',').match(/"[^"]*"|'[^']*'|[^\s"';{}()]+/g) ?? [];
  if (args.some((a) => /^-des/i.test(a))) return false;
  const cmd = /copy$|^move$/i.test(m[1]);
  let operands = 0;
  for (let i = 0; i < args.length; i++) {
    if (VALUE_OPTION.test(args[i])) i++;
    else if (!args[i].startsWith('-') && !(cmd && XCOPY_SWITCH.test(args[i]))) operands++;
  }
  return operands < 2;
}
// whether what a writing segment writes to is ProgramData itself; here: the folder the shell stands in, if a cd said
const targetsData = (seg, here) => {
  if (ACL_LISTING.test(seg)) return false;
  const joins = JOINS.test(seg);
  if (pathWords(seg).some((w) => w && (!joins || w === '.') && DATA_ITSELF.test(canonical(w, here)))) return true;
  return !!here && DATA_ITSELF.test(here) && (UNPACKS.test(seg) || noDestination(seg));
};
// a rename to opencode of what lies right under ProgramData, or of what a pipe hands it
const RENAMES = new RegExp(AT_COMMAND + String.raw`(?:rename-item|rni|ren|rename)(?![\w.\\/-])`, 'i');
const OPENCODE_NAME = new RegExp(`^${SYSTEM_OPENCODE}$`, 'i');
const renamesToOpencode = (seg, here) => {
  if (!RENAMES.test(seg) || !OPENCODE_STEP.test(seg)) return false;
  const old = pathWords(seg).filter((w) => w && !w.startsWith('-') && !RENAMES.test(w) && !OPENCODE_NAME.test(w));
  return !old.length || old.some((w) => DATA_ITSELF.test(canonical(`${w}/..`, here)));
};
// the cd argument is in the fence: anything under .claude-board, or the .claude folder itself
const IN_BOARD_DIR = /(?:^|[\\/~])\.claude-board\.*(?:[\\/]|$)/i;
const IS_CLAUDE_DIR = /(?:^|[\\/~])(?:\.claude\.*|claude~\d)[\\/]*$/i;
// or another agent's config folder: a .codex or .opencode folder, ~/.gemini, ~/.config/opencode
const IS_AGENT_DIR = /(?:^|[\\/~])(?:(?:\.codex\.*|codex~\d|\.opencode\.*|openco~\d|\.pi\.*|pi~\d|\.grok\.*|grok~\d)(?:[\\/]|$)|(?:\.agents\.*|agents~\d)(?:[\\/]*$|[\\/]+skills?\.*(?:[\\/]|$))|(?:\.gemini\.*|gemini~\d)[\\/]+skills\.*(?:[\\/]|$)|_agents\.*(?:[\\/]*$|[\\/]+skills\.*(?:[\\/]|$)))/i;
// #5171: a repo's .gemini itself stays free to enter (review 68-I1: a styleguide); its skills folder is agy's (a cd into it, or a
// relative skills/ after a cd into .gemini)
const IS_GEMINI_DIR = /(?:^|[\\/~])(?:\.gemini\.*|gemini~\d)[\\/]*$/i;
const GEMINI_SKILLS_WORD = /(?<=^|[\s=>"'])(?:\.[\\/]+)*(?=skills\.*(?:[\\/]|["'\s;&|)<>]|$))/gi;
const IS_HOME_AGENT_DIR = new RegExp(HOME + String.raw`(?:\.gemini\.*|gemini~\d|\.config\.*[\\/]+opencode\.*)(?:[\\/]|$)`, 'i');
const IS_OPENCODE_DIR = new RegExp(String.raw`(?:^|[\\/\s=:(])` + OPENCODE_FOLDER_AT + String.raw`(?:[\\/]|$)|^[\\/]etc[\\/]+opencode\.*(?:[\\/]|$)`, 'i');
// #4590: the cd's redirects go first (cd ~/.claude 2>/dev/null still enters the fence)
// #4595: the whole argument and each word on its own: an option after the target (Set-Location $HOME\.claude -PassThru,
// sl ~/.claude -ea 0, cd ~/.claude --) hid it from the end-anchored tests. Any word, not the first non-option one: which
// options take a value is not known here (-ErrorAction 0 ~/.claude), so fail closed. -Path:<dir> names its value too.
const CD_WORD = /"[^"]*"|'[^']*'|\S+/g;
const IS_SSH_DIR = /(?:^|[\\/~])\.ssh\.*[\\/]*$/i; // #7103: after a cd into ~/.ssh, a bare authorized_keys is the file
const isFenceDir = (a) => forms(a).some((f) => XDG_VALUE.test(f) || IS_SSH_DIR.test(f) || IN_BOARD_DIR.test(f) || IS_CLAUDE_DIR.test(f) || IS_AGENT_DIR.test(f) || IS_HOME_AGENT_DIR.test(f) || IS_OPENCODE_DIR.test(f) || SYSTEM_FENCE.test(` ${f}`));
const cdArgument = (seg) => seg.replace(CD, '').replace(REDIRECT_TARGET, ' ').trim().replace(/^-[\w-]+[ \t:]+/, '').replace(/^["']|["']$/g, '');
const endsAboveSystem = (seg) => forms(` ${cdArgument(seg)}`).some((f) => SYSTEM_ABOVE_DIR.test(f));
const fenceDir = (seg) => {
  const arg = seg.replace(CD, '').replace(REDIRECT_TARGET, ' ').trim();
  if (isFenceDir(arg.replace(/^["']|["']$/g, ''))) return true;
  return (arg.match(CD_WORD) ?? []).some((w) => isFenceDir(w.replace(/^-[\w-]+:/, '').replace(/^["']|["']$/g, '')));
};
// #4631: Push-Location is pushd's PowerShell name
const CD = /^\s*(?:cd|pushd|chdir|set-location|push-location|sl)\s+/i;
// a redirect whose target is a fence path, or (after a cd into one) any redirect but to the null device.
// #4631: any fd number (Git Bash opens and truncates the target of 10>)
const REDIRECT_TARGET = /(?<![-\d&])\d*>>?[ \t]*["']?(\S*)/g;
// #5014: to a shell x->file and x-2>file are a word and a redirect; REDIRECT_TARGET leaves them for the arrows in text
const ARROW_TARGET = /-\d*>>?[ \t]*["']?(\S*)/g;
const NULL_DEVICE = /^(?:\/dev\/null|\$null|nul)(?![\w/.\\-])/i;
const FENCE_WORDS = ['tee', 'cp', 'mv', 'rm', 'rmdir', 'ln','install', 'rsync', 'dd', 'truncate', 'touch', 'chmod', 'chown',
  'curl', 'wget', 'sponge', 'patch', 'tar', 'unzip', '7z', 'set-content', 'sc', 'add-content', 'ac', 'out-file',
  'new-item', 'ni', 'remove-item', 'ri', 'del', 'erase', 'copy-item', 'cpi', 'copy', 'move-item', 'mi', 'move',
  'rename-item', 'rni', 'ren', 'clear-content', 'clc', 'mklink', 'robocopy', 'xcopy', 'icacls', 'takeown', 'attrib',
  'expand-archive', 'invoke-webrequest', 'iwr',
  // .NET from PowerShell ([IO.File]::WriteAllText(...)), and editors
  'writealltext', 'writeallbytes', 'writealllines', 'appendalltext', 'appendalllines',
  'vi', 'vim', 'nvim', 'nano', 'emacs', 'code', 'notepad'];
// a whole word (not part of a path or a longer word): touch in ~/.claude/touch is not the command
const FENCE_WRITER = new RegExp(String.raw`(?<![\w.\\/-])(?:${FENCE_WORDS.join('|')})(?![\w.\\/-])`, 'i');
// The names and rules #5081, #5085 and #5087 add are judged except in a segment that plainly reads (plainReads); the
// ones above are judged everywhere.
const ADDED_WORDS = [
  // #5081: other removers and linkers, GNU coreutils' names on a Mac, and what gives a folder a second name (a drive, a
  // mount), through which a later write names no fenced path
  'unlink', 'shred', 'srm', 'rimraf', 'trash', 'trash-put', 'clear-item', 'junction', 'junction64',
  'grm', 'grmdir', 'gunlink', 'gshred', 'gln', 'gmv', 'gcp', 'gtee', 'gdd', 'gtruncate', 'ginstall', 'gtouch', 'gchmod', 'gchown',
  'subst', 'new-psdrive', 'ndr', 'new-smbmapping',
  // #5087: the other cmdlets and programs that write a file
  'tee-object', 'start-transcript', 'set-item', 'set-itemproperty', 'new-itemproperty', 'remove-itemproperty', 'clear-itemproperty',
  'set-acl', 'compress-archive', 'epcsv', 'ditto', 'scp', 'cpio',
  // #7103 (R2): ssh-keygen writes a key (-f) and edits known_hosts (-R); -l and -F only read (READER)
  'ssh-keygen'];
// everyday words and folder names (grep -rn x cli): Clear-Item's alias, link, mount, the aliases of Set-Item and
// Set-ItemProperty and Remove-ItemProperty, and split
const PLAIN_WORDS = ['cli', 'link', 'mount', 'si', 'sp', 'rp', 'split'];
// the name's end, an .exe or .cmd with it
const PROGRAM_END = String.raw`(?:\.exe|\.cmd|\.bat|\.com)?(?![\w.\\/-])`;
// a program's name wherever it starts: on its own, behind any folder (/usr/bin/python3) or bash's backslash
const program = (names) => String.raw`(?<![\w.-])(?:` + names + ')' + PROGRAM_END;
// any listed word on its own, .exe and .cmd included
const ADDED_WRITER = new RegExp(String.raw`(?<![\w.\\/-])(?:${[...FENCE_WORDS, ...ADDED_WORDS].join('|')})` + PROGRAM_END, 'i');
// the everyday words count where a segment's command starts, past sudo, and behind a program that runs its words
// (everydayWordRuns)
const PLAIN_WORD_WRITER = new RegExp(String.raw`(?:^|[({\x60])[ \t]*(?:sudo[ \t]+)?(?:${PLAIN_WORDS.join('|')})` + PROGRAM_END, 'i');
const EVERYDAY = new RegExp(String.raw`^(?:${PLAIN_WORDS.join('|')})(?:\.exe|\.cmd)?$`, 'i');
// #5085: any of them behind a folder or a backslash is still that program (/bin/rm, ./rm, C:\tools\rm.exe, \rm)
const PATHED_WRITER = new RegExp(String.raw`(?<=[\\/])(?:${[...FENCE_WORDS, ...ADDED_WORDS, ...PLAIN_WORDS].join('|')})` + PROGRAM_END, 'i');
// PR 300 review: a command that plainly reads has a reading program for its name and nothing in it that can run, so a
// writer's name there is search text or a file name. An allow list: whole quoted strings are text, no bracket or brace
// may be outside them, rg's and git grep's own ways to run a program are out, and nothing in the whole text may make the
// shell read its quotes differently from here. less is no reader (nor more, which is less on a Mac): its options run
// programs (LESSOPEN through --lesskey-content)
// #7103: ssh-keygen -l (fingerprint) and -F (find a host) only read; the case matters, since -f names the file it writes
const SSH_KEYGEN_READ = /^ssh-keygen(?:\.exe)?[ \t]+-(?:l\w*|F)(?=[ \t]|$)/;
const READER = /^(?:(?:grep|egrep|fgrep|rg|cat|head|tail|wc|ls|stat|diff|cmp|dir|type|get-content|gc|get-childitem|gci|get-item|gi|test-path|select-string|sls)(?:\.exe)?|git(?:\.exe)?[ \t]+(?:log|diff|show|blame|grep|status))(?=[ \t\r]|$)/i;
// an escaped quote or separator, a curly quote, a backtick, a here-document or here-string, $( or a ${ with more than a
// name, and PowerShell's --%
const UNSURE_QUOTES = /\\[\x22\x27;&|]|[\x60\u2018-\u201f]|<<|@[\x22\x27]|-[\x22\x27\x60\u2018-\u201f]*-[\x22\x27\x60\u2018-\u201f]*%|\$\(|\$\{(?![A-Za-z_]\w*\})/;
const WHOLE_STRING = /\x22[^\x22]*\x22|\x27[^\x27]*\x27/g;
// masked: the command with its strings blanked out; written: as typed
function isPlainRead(masked, written) {
  const code = masked.replace(/\$\{\w+\}/g, '').replace(/^[ \t({]+/, '');
  let end = code.length;
  while (end && ' \t\r)}'.includes(code[end - 1])) end--;
  const body = code.slice(0, end);
  if (!(READER.test(body) || SSH_KEYGEN_READ.test(body)) || /[(){}\r]/.test(body)) return false; // a lone CR ends a line in PowerShell
  const bare = written.replace(/[\x22\x27\\]/g, '').replace(/^[ \t({]+/, '');
  // (git grep -O, --open-files-in-pager, alone or in a bundle, runs a program on the files it finds; a variable such
  // as $IFS may stand where the blank before it would)
  const args = bare.replace(/\$\{?\w+\}?/g, ' ');
  if (/^git(?:\.exe)?[ \t]+grep(?![\w-])/i.test(args) && /(?<![\w-])(?:-[A-Za-z0-9]*O|--op)/.test(args)) return false;
  return !(/^rg/i.test(bare) && /--(?:pre|hostname-bin)/.test(bare));
}
// ask(where a segment starts), in order: is the command around it a plain read? A command here ends at a separator
// outside quotes, so a segment cut at a quoted | or ; belongs to the command that holds the string
function plainReads(text) {
  if (UNSURE_QUOTES.test(text)) return () => false;
  const masked = text.replace(WHOLE_STRING, (s) => '_'.repeat(s.length));
  // a quote left over is not read the way a shell reads it; a # outside every string may start a comment
  if (/[\x22\x27#]/.test(masked)) return () => false;
  const commands = [...masked.matchAll(SEGMENTS)];
  let k = 0, asked = -1, answer = false;
  return (at) => {
    while (k < commands.length && commands[k].index + commands[k][0].length <= at) k++;
    if (k === commands.length || commands[k].index > at) return false;
    if (asked !== k) {
      const { 0: command, index } = commands[asked = k];
      answer = isPlainRead(command, text.slice(index, index + command.length));
    }
    return answer;
  };
}
// #5087: a cmdlet's output file, any Export- cmdlet, and gio's writing verbs
const OTHER_WRITE = /(?<![\w-])-(?:outf(?:i(?:le?)?)?|outputfile|outputpath)(?![\w-])|(?<![\w.-])export-[a-z]+(?![\w-])|(?<![\w.-])gio(?:\.exe)?[ \t]+(?:remove|move|copy|rename|save|set|trash)(?![\w-])/i;
// fsutil links files, deletes reparse points and cuts files; only its query and list forms just ask. net use maps a drive
const FSUTIL_WRITE = new RegExp(program('fsutil') + String.raw`(?![ \t]+[a-z]+[ \t]+(?:query[a-z]*|list)(?![\w-]))`, 'i');
const NET_USE = new RegExp(program('net1?') + String.raw`[ \t]+use(?![\w-])`, 'i');
// .NET calls that remove, link or write: [IO.File]::Delete(...), File.CreateSymbolicLink(...), (Get-Item x).Delete()
const NET_VERBS = String.raw`(?:delete|move|copy|replace|create|open(?!read|text)|set|write|append|encrypt|decrypt)`;
// (with what a FileInfo or DirectoryInfo writes with; Create and Open have rules of their own below)
const NET_METHODS = '(?:delete|moveto|copyto|createassymboliclink|createtext|createsubdirectory|openwrite|appendtext|encrypt|decrypt|setaccesscontrol)';
const ANY_QUOTE = String.raw`[\x22\x27‘-‟]`;
const DOTNET_WRITE = new RegExp([
  // (PowerShell takes blanks before the ] and after the ::, and an assembly name after the type's)
  String.raw`(?<![a-z])(?:file|directory)(?:info)?(?:[ \t]*,[^\]\r\n]{0,1000}|[ \t]*)\][ \t]*::[ \t]*` + NET_VERBS,
  // a method found by reflection ([IO.File].GetMethod('Delete').Invoke(...), InvokeMember)
  String.raw`\.[ \t]*` + ANY_QUOTE + '?(?:get(?:declared|runtime)?(?:method|member)s?|invokemember)' + ANY_QUOTE + String.raw`?[ \t]*\(`,
  String.raw`(?<!\w)(?:file|directory)\.` + NET_VERBS + String.raw`[a-z]{0,40}[ \t]*\(`,
  // PR 300 delta review: PowerShell takes blanks (and a comment, which reads as one) after the member's dot
  String.raw`\.[ \t]*` + NET_METHODS + String.raw`[ \t]*\(`,
  String.raw`\.[ \t]*` + ANY_QUOTE + NET_METHODS + ANY_QUOTE + String.raw`[ \t]*\(`,
  // the name given in brackets: .('Delete')()
  String.raw`\.[ \t]*\([ \t]*` + ANY_QUOTE + '(?:' + NET_METHODS + '|create|open)' + ANY_QUOTE + String.raw`[ \t]*\)[ \t]*\(`,
  // Create() of a file or folder takes nothing (Object.create(x) is another thing)
  String.raw`\.[ \t]*` + ANY_QUOTE + '?create' + ANY_QUOTE + String.raw`?[ \t]*\([ \t]*\)`,
  // Open with a mode or access that writes, one held in a variable or given as a number, or Open alone as the mode,
  // which gives write access too
  String.raw`\.[ \t]*` + ANY_QUOTE + '?open' + ANY_QUOTE + String.raw`?[ \t]*\((?:[ \t]*[$\d]|[^)\r\n]{0,200}?(?:create|truncate|append|write|(?:[\x22\x27]open[\x22\x27]|::open)[ \t]*\)))`,
  // what a file or folder is set to
  String.raw`\.[ \t]*` + ANY_QUOTE + '?(?:isreadonly|attributes|unixfilemode|(?:creation|lastwrite|lastaccess)time(?:utc)?)' + ANY_QUOTE + String.raw`?[ \t]*[-+]?=(?!=)`,
  // PR 300 review: a member of a type given in quotes or computed ([IO.File]::'Delete', ::$m, ::('Delete')), and a type
  // held in a variable or built in brackets ($t::Delete, ('System.IO.File' -as [type])::Delete)
  String.raw`\][ \t]*::[ \t]*(?:[$(]|` + ANY_QUOTE + ')',
  String.raw`(?:[)}]|\$[\w:.]{1,64})[ \t]*::[ \t]*(?:[$(]|` + ANY_QUOTE + '|' + NET_VERBS + ')',
  String.raw`(?<!\w)create(?:symbolic|hard)link(?!\w)`,
  String.raw`(?<![a-z])(?:streamwriter|filestream)(?![a-z])`,
].join('|'), 'i');
// .NET's own read, written out as a whole segment: File.Open with Open and Read
const OPEN_READ = /^[ \t]*(?:\$\w+[ \t]*=[ \t]*)?\[(?:System\.)?IO\.File\]::Open\([ \t]*(?:\x22[^\x22$\x60‘-‟]*\x22|\x27[^\x27‘-‛]*\x27|\$\w+)[ \t]*,[ \t]*([\x22\x27])Open\1[ \t]*,[ \t]*([\x22\x27])Read\2(?:[ \t]*,[ \t]*([\x22\x27])(?:Read|ReadWrite|None)\3)?[ \t]*\)[ \t\r]*$/i;
// PR 300 delta reviews: a file object writes through any of its members, however the member is named
// (.Delete.Invoke(), .ForEach('Delete'), .psobject.Methods['Delete'], $m='Delete'), so no list of call forms or of what
// gives the object holds. The member rule reads the whole command, a line end or comment after a member's dot too, and
// passes over a plain read:
// - ANY_MEMBER, on any command that names a guarded path, whatever carries the member: a writing member's name after a
//   PowerShell expression or before .Invoke, given to ForEach-Object after a pipe or to ForEach( and Methods[, a
//   property set, and Open taken as the method or given a number or a writing mode
// - on one that takes a file object for the path (TAKES_OBJECT, through any number of pipes) also: the name after any
//   dot, as a whole string or ForEach-Object's argument, and any Open but one of read-only names. Replace and Create,
//   which strings have too, count there unless what stands before the dot is plainly a string (plainStrings)
const TAKES_OBJECT = /(?<![\w.-])(?:get-item|get-childitem)(?![\w.-])|(?<![\w.\\/-])(?:gi|gci|ls|dir)(?![\w.\\/-])|(?<![a-z])(?:file|directory)info(?![a-z])/i;
// #5124: a writing cmdlet (or its alias) that stands where a command starts in a later stage of a pipeline takes the path
// from what comes down the pipe: gi F | Remove-Item, 'F' | Set-Content, ls F | rm. A reader (Get-Content, Select-String)
// is not in it. Each stage is read once from its start, so it stays linear
// The name may carry its module (Microsoft.PowerShell.Management\Remove-Item), be called through gcm (& (gcm rm)), and sp and rp
// are Set-ItemProperty's and Remove-ItemProperty's aliases. A writer that names its own path (a word of its own that is not
// the piped object, -Path, -LiteralPath, -FilePath) does not take the path from the pipe: PIPE_OWN_PATH
// (one run of blanks at each place: two side by side, [ \t]*\(?[ \t]*, were quadratic on 200 KB of blanks)
const PIPE_WRITER = /(?:^|[{(;])[ \t]*(?:&[ \t]*)?(?:\([ \t]*)?(?:(?:gcm|get-command)[ \t]+)?(?:[\w.]{1,64}\\)?(remove-item|ri|rm|rmdir|rd|del|erase|set-content|sc|add-content|ac|clear-content|clc|out-file|move-item|mi|mv|move|copy-item|cpi|cp|copy|rename-item|rni|ren|set-item|set-itemproperty|sp|remove-itemproperty|rp|clear-itemproperty|clp|clear-item|set-acl|new-item|ni)(?:\.exe)?(?![\w.\\/-])/i;
// Options are known by their full names only (an abbreviation, -Va for -Value, or any other option is unknown), so a value is
// never taken for a path by mistake: an unknown option makes the whole stage unknown, and an unknown stage is refused.
const PIPE_SWITCH = /^-(?:force|recurse|confirm|whatif|nonewline|passthru|append|noclobber|usetransaction|verbose|debug)$/i;
const PIPE_VALUE_OPTION = /^-(?:value|encoding|filter|include|exclude|stream|credential|newname|name|itemtype|width|inputobject|delimiter|totalcount|tail|first|last|type|propertytype)$/i;
const PIPE_PATH_OPTION = /^-(?:path|literalpath|filepath|pspath)$/i;
// a path of its own is plain text: no variable (the piped object is $_, $PSItem, $input or a -PipelineVariable name), no block
// (a delay-bound -Path { $_.FullName }), no expression, subexpression or splat
const PIPE_LITERAL = /^[^-$@(){}`;|,][^$@(){}`;|,]*$/;
// the stage's own words after the cmdlet name: a literal path of its own, or -Destination on a copy (what is piped is then
// only read). One pass over at most 40 words; anything it does not know is not an own path
// Every path the stage WRITES must be a literal of its own. A copy writes its destination only (the source is read, so a piped
// source is spared); a move takes its source away and writes its destination; any other writer writes its one path. A
// destination built from the piped object ($_, .FullName, a block, Join-Path with them) is the piped object written
// The stage is not parsed as PowerShell to find the word it writes (the language has too many ways to hide one). It is spared
// only in a plain shape the guard reads exactly: all printable ASCII; none of # , ( { @ a backtick < > ; & or a $( ) or ${ }; at
// most one plain quoted word with no $ in it (the quote is closed in the stage); no variable but the piped object itself ($_ or
// $PSItem), and that only as what a copy reads or a value; and the word written is one literal, given by -Path, -LiteralPath,
// -FilePath, -Destination or the documented position. Anything else is refused (Copy-Item $_ "backup dir/$($_.Name)" too, by
// design: write the destination plainly)
const PIPE_PLAIN = /^[\x20-\x7e\t]*$/;
const PIPE_NOT_PLAIN = /[#,({@`<>;&]|\$[({]/;
const PIPE_TOKEN = /'[^'$]*'|"[^"$]*"|[^\s'"]+/y;
const PIPE_PIPED = /^\$(?:_|psitem)$/i;
const PIPE_CONSTANT = /^\$(?:true|false|null)$/i;
// the stage's words, or null when it is not in the plain shape. A closing } of the block the stage is in may end it
function pipeWords(rest) {
  const text = rest.replace(/\s*\}\s*$/, '');
  if (!PIPE_PLAIN.test(text) || PIPE_NOT_PLAIN.test(text) || /[})]/.test(text)) return null;
  const words = [];
  let quoted = 0;
  for (let i = 0; i < text.length;) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    PIPE_TOKEN.lastIndex = i;
    const m = PIPE_TOKEN.exec(text);
    if (!m || words.length >= 40) return null;
    const w = m[0];
    // a quote glued to other text (a'b c') is not one plain quoted word; one run only
    if (/['"]/.test(w)) {
      if (!/^(?:'[^']*'|"[^"]*")$/.test(w) || ++quoted > 1) return null;
      const inner = w.slice(1, -1);
      if (inner === '' || inner.startsWith('-')) return null;
      words.push({ text: inner, quoted: true });
    } else {
      if (w.includes("$") && !PIPE_PIPED.test(w) && !PIPE_CONSTANT.test(w.slice(w.indexOf(":") + 1))) return null;
      words.push({ text: w, quoted: false });
    }
    i = PIPE_TOKEN.lastIndex;
    // a token ends at a blank or the end: a quote glued to text before or after it (a'b c', 'b c'a, -Value:'x') is one word in
    // PowerShell, which this split would cut in two, so the stage is not in the plain shape
    if (i < text.length && !/\s/.test(text[i])) return null;
  }
  return words;
}
function pipeOwnPath(name, rest) {
  const kind = /^(?:copy-item|cpi|cp|copy)$/i.test(name) ? 'copy' : /^(?:move-item|mi|mv|move)$/i.test(name) ? 'move' : 'one';
  const words = pipeWords(rest);
  if (words === null) return false;
  let path, dest, paths = 0, dests = 0;
  const positional = [];
  for (let i = 0; i < words.length; i++) {
    const { text: w, quoted } = words[i];
    if (quoted || !w.startsWith('-')) {
      positional.push(w);
      continue;
    }
    const colon = w.indexOf(':'), option = colon < 0 ? w : w.slice(0, colon);
    // #5249: -Name: value (the colon last in the word) binds the next word as its value, as -Name value does; no next word
    // leaves the stage unknown
    const spaced = colon >= 0 && colon === w.length - 1;
    if (spaced && i + 1 >= words.length) return false;
    const value = colon < 0 || spaced ? words[i + 1]?.text ?? '' : w.slice(colon + 1);
    if (kind !== 'one' && /^-destination$/i.test(option)) {
      dest = value;
      dests++;
    } else if (PIPE_PATH_OPTION.test(option)) {
      path = value;
      paths++;
    } else if (PIPE_SWITCH.test(option)) {
      if (spaced) i++; // -Force: 1 binds the 1 as the switch's value, as a parameter's value
      continue;
    }
    else if (!PIPE_VALUE_OPTION.test(option)) return false;
    if (colon < 0 || spaced) i++;
  }
  // a path or destination given twice, or by name and by position, is not read: refused
  if (paths > 1 || dests > 1 || (kind === 'one' && path !== undefined && positional.length > 0 && !words.some((x) => /^-value$/i.test(x.text)))) return false;
  const first = path ?? positional[0], second = dest ?? (path === undefined ? positional[1] : positional[0]);
  const literal = (w) => w !== undefined && PIPE_LITERAL.test(w);
  if (kind === 'one') return literal(first);
  if (kind === 'copy') return second !== undefined ? literal(second) : literal(first);
  return literal(first) && (second === undefined || literal(second));
}
// a writer stage that takes the path from the pipe: its name is where a command starts, and it names no path of its own
const pipeWrites = (seg) => {
  const m = PIPE_WRITER.exec(seg);
  // Move-Item -Destination x and Rename-Item -NewName x still move the piped file: only a path of its own spares them
  return !!m && !pipeOwnPath(m[1], seg.slice(m.index + m[0].length));
};
const MEMBER_NAMES = 'delete|moveto|copyto|createtext|createsubdirectory|createassymboliclink|openwrite|appendtext|encrypt|decrypt|setaccesscontrol|setunixfilemode';
const OBJECT_METHODS = '(?:' + MEMBER_NAMES + '|replace|create|setvalue|set_[a-z]{1,40})';
const OBJECT_PROPERTIES = '(?:isreadonly|attributes|unixfilemode|(?:creation|lastwrite|lastaccess)time(?:utc)?)';
const CALLABLE = '(?:' + MEMBER_NAMES + '|set_' + OBJECT_PROPERTIES + ')';
const QUOTE_MARK = String.raw`[\x22\x27‘-‟]`;
// a member's dot, with the name bare, quoted, in brackets or in $( )
const MEMBER_DOT = String.raw`\.\s*(?:\$?\(\s*)?` + QUOTE_MARK + '?';
// what stands before a PowerShell member's dot: a bracket's end, a variable or a static member (a bare word does not,
// so another language's m.delete(k) is not one)
const EXPRESSION = String.raw`(?<=(?:[)\]}]|\$[\w:.]{0,64}|::\w{1,64})\??)`;
const OPEN_MEMBER = MEMBER_DOT + 'open' + QUOTE_MARK + String.raw`?(?:\s*\))?\s*`;
const NAMED_MEMBER = String.raw`(?:foreach(?:-object)?\s*\(|(?:methods|members)\s*(?:\[|\.\s*(?:item|match)\s*\())\s*` + QUOTE_MARK;
// one argument of an Open that only reads, and a whole list of them: the mode alone gives write access too, so two or
// more, or none
const READ_NAME = String.raw`(?:\[[\w.]{1,40}\]\s*::\s*)?` + QUOTE_MARK + '?(?:openread|opentext|open|read)(?![a-z])' + QUOTE_MARK + '?';
const READ_LIST = String.raw`(?:` + READ_NAME + String.raw`(?:\s*,\s*` + READ_NAME + String.raw`)+\s*)?\)`;
const FOREACH_WORD = String.raw`(?:(?<![\w$])%|(?<![\w-])foreach(?:-object)?(?![\w-]))[^{\r\n;|&]{0,200}?(?<![\w.\\/$-])`;
const ANY_MEMBER = new RegExp([
  // (after a bracket the name alone; after a variable only its call, as $f.delete is also a file's name in a shell)
  String.raw`(?<=[)\]]\??)` + MEMBER_DOT + CALLABLE + String.raw`(?![\w-])`,
  EXPRESSION + MEMBER_DOT + CALLABLE + QUOTE_MARK + String.raw`?\s*(?:\)\s*)?\(`,
  MEMBER_DOT + CALLABLE + QUOTE_MARK + String.raw`?\s*(?:\)\s*)?\.\s*invoke`,
  NAMED_MEMBER + '(?:' + CALLABLE + '|open)' + QUOTE_MARK,
  String.raw`\|\s*` + FOREACH_WORD + '(?:' + MEMBER_NAMES + String.raw`|open)(?![\w.\\/-])`,
  // a property set: .('IsReadOnly') = , .ForEach('IsReadOnly', $true), .psobject.Properties['IsReadOnly'].Value =
  EXPRESSION + MEMBER_DOT + OBJECT_PROPERTIES + QUOTE_MARK + String.raw`?(?:\s*\))?\s*[-+]?=(?!=)`,
  String.raw`\.\s*foreach\s*\(\s*` + QUOTE_MARK + OBJECT_PROPERTIES + QUOTE_MARK + String.raw`\s*,`,
  String.raw`(?:properties|members)\s*(?:\[|\.\s*item\s*\()\s*` + QUOTE_MARK + OBJECT_PROPERTIES + QUOTE_MARK + String.raw`[^\r\n]{0,80}?\.\s*value\s*[-+]?=(?!=)`,
  // (a first argument that is a number, a variable, a type or a mode's name, unless all of them only read)
  EXPRESSION + OPEN_MEMBER + String.raw`(?:\.\s*invoke|\(\s*(?:(?!` + READ_LIST + ')(?=' + QUOTE_MARK
    + String.raw`?(?:[-+]?\s*\d|(?:createnew|create|truncate|append|openorcreate|open|read|write)(?![a-z]))|[$\[])|[^)]{0,200}?(?<![a-z])(?:createnew|create|truncate|append|openorcreate|write|readwrite)(?![a-z])))`,
].join('|'), 'gi');
const OBJECT_MEMBER = new RegExp([
  // after a dot, in brackets or quotes too (Open alone, without its call, is the method itself)
  MEMBER_DOT + '(?:' + OBJECT_METHODS + String.raw`(?![\w-])|open(?![\w-])(?!` + QUOTE_MARK + String.raw`?\s*\())`,
  // a string that is the name
  QUOTE_MARK + OBJECT_METHODS + QUOTE_MARK,
  NAMED_MEMBER + 'open' + QUOTE_MARK,
  // the bare name ForEach-Object takes: after -MemberName, shortened or joined by a colon too, or anywhere before a
  // block after % or foreach (-a 'y' MoveTo)
  String.raw`(?<![\w-])-m(?:e[a-z]{0,8})?[ \t:]\s*(?:` + OBJECT_METHODS + String.raw`|open)(?![\w-])`,
  FOREACH_WORD + '(?:' + OBJECT_METHODS + String.raw`|open)(?![\w.\\/-])`,
  MEMBER_DOT + OBJECT_PROPERTIES + QUOTE_MARK + String.raw`?(?:\s*\))?\s*[-+]?=(?!=)`,
  String.raw`foreach(?:-object)?\s*\(\s*` + QUOTE_MARK + OBJECT_PROPERTIES + QUOTE_MARK + String.raw`\s*,`,
  QUOTE_MARK + OBJECT_PROPERTIES + QUOTE_MARK + String.raw`[^\r\n]{0,80}?\.\s*value\s*[-+]?=(?!=)`,
  OPEN_MEMBER + String.raw`\((?!\s*` + READ_LIST + ')',
].join('|'), 'gi');
// what is plainly a string: the members of an object that return text
const TEXT_NAME = '(?:name|fullname|basename|extension|directoryname)';
const TEXT_CALL = String.raw`(?:tostring|readtoend)\s*\(\s*\)`;
const TEXT_BEFORE = new RegExp(String.raw`\.\s*(?:` + TEXT_NAME + '|' + TEXT_CALL + ')$', 'i');
// a quoted string, not a quoted member name (.'Directory'). A double-quoted one that fills in a value holds whole
// brackets only, so a quote inside its $( ) is not taken for its start
const LITERAL_BEFORE = /(?:^|[^.\w\x22\x27\s])\s*(?:\x27[^\x27\r\n]*\x27|\x22(?:[^\x22$\x60\r\n]*|(?:[^\x22()\r\n]|\((?:[^\x22()\r\n]|\([^\x22()\r\n]*\))*\))*)\x22)$/;
// [string]'s own calls that give a string
const STRING_CALL = /\[\s*(?:system\.)?string\s*\]\s*::\s*(?:join|format|concat)\s*$/i;
const TEXT_GROUP = new RegExp([
  // a literal, or Get-Content's output
  String.raw`^(?:\x27[^\x27]*\x27|\x22[^\x22$\x60]*\x22)$`,
  String.raw`^(?:get-content|gc|cat|type)(?![\w-])[^|;&{}\r\n]*$`,
  // a pipeline that ends by telling a text of each object
  String.raw`\|\s*(?:(?:%|foreach(?:-object)?)(?:\s+(?:-membername\s+)?[\x22\x27]?` + TEXT_NAME + String.raw`[\x22\x27]?|\s*\{\s*\$(?:_|psitem)\.`
    + TEXT_NAME + String.raw`\s*\})|select(?:-object)?\s+(?:[^|{}\r\n]{0,100}\s)?-exp[a-z]{0,12}\s+[\x22\x27]?` + TEXT_NAME + String.raw`[\x22\x27]?)$`,
  // a (group) or a variable whose member chain ends in one of those members
  String.raw`^(?:\((?:[^()]|\([^()]*\))*\)|\$[\w:]+)(?:\s*\.\s*\w+(?:\(\s*\))?){0,8}\s*\.\s*(?:` + TEXT_NAME + '|' + TEXT_CALL + ')$',
].join('|'), 'i');
const openings = (text) => {
  const open = [], at = new Map();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') open.push(i);
    else if (text[i] === ')' && open.length) at.set(i, open.pop());
  }
  return at;
};
// is what stands before the member's dot at this place plainly a string: a quoted literal, a member that returns text,
// or a (group) that gives one? Anything else may be the file object (fail closed)
function plainStrings(text) {
  // (brackets are paired as written, and again with whole strings blanked, as one may stand inside a string)
  const masked = text.replace(WHOLE_STRING, (s) => '_'.repeat(s.length));
  const written = openings(text), blanked = openings(masked);
  const group = (pairs, close) => {
    const from = pairs.get(close);
    if (from === undefined || close - from > 600) return false;
    const lead = text.slice(Math.max(0, from - 80), from);
    // (not the brackets of another call, .Item('x'), or of a member's name, .('Directory'))
    return STRING_CALL.test(lead) || (!/[\w\])}]$|\.\s*\$?$/.test(lead) && TEXT_GROUP.test(text.slice(from + 1, close).trim()));
  };
  return (dot) => {
    const from = Math.max(0, dot - 600);
    let before = text.slice(from, dot).trimEnd();
    if (before.endsWith('?')) before = before.slice(0, -1).trimEnd();
    if (TEXT_BEFORE.test(before)) return true;
    const end = from + before.length - 1;
    if (text[end] === ')') return group(written, end) && (masked[end] !== ')' || group(blanked, end));
    // (a slice that starts further in may have cut off the dot before the quote)
    return LITERAL_BEFORE.test(from ? `.${before}` : before);
  };
}
// PowerShell reads blanks, line ends and comments between a member's dot and its name
const DOT_GAP = /\.(?:\s+|#(?:(?!\.\s*#)[^\r\n])*[\r\n])+/g;
// does the command name a writing member, outside a plain read? object: it takes a file object for a guarded path. Read
// as written and with the gaps closed, as a .# inside a string is no comment
function writesMember(text, object) {
  const gapless = text.replace(DOT_GAP, '.');
  return (gapless === text ? [text] : [text, gapless]).some((view) => {
    const hits = (re, counts = () => true) => {
      const reads = plainReads(view);
      for (const m of view.matchAll(re)) if (!(reads(m.index) && reads(m.index + m[0].length - 1)) && counts(m)) return true;
      return false;
    };
    if (hits(ANY_MEMBER)) return true;
    if (!object) return false;
    // Replace and Create after a dot count unless what stands before it is plainly a string
    const string = plainStrings(view);
    return hits(OBJECT_MEMBER, (m) => !(m[0][0] === '.' && /(?:replace|create)$/i.test(m[0]) && string(m.index)));
  });
}
// git is a reader only through a known read subcommand (review 68-I1: git diff, log, show, blame, grep and status naming a
// fence path were blocked), found after its global options (-C dir, -c k=v, --git-dir dir, quoted or not); anything else,
// an unknown or unreadable form included, or a read with --output, is a writer (fail closed). A formatter writes only
// with its write flag.
// #4551 (review 68-m1): git is judged as a command, not as a word anywhere (rg -n git opencode.json is rg's search text).
// - In command position every form above holds, a missing or shell-filled subcommand included. Command position: the
//   segment's first word past VAR=x assignments and !, if, then, else, do, while, time, or the first word after ( { $( or
//   a backtick; any spelling of git (/usr/bin/git, git.exe, a quoted path).
// - Anywhere else (sudo git, xargs git, timeout 5 git, find -exec git, pnpm exec git: no launcher list to fall behind) it
//   is a git call when the word past its options is a bare word (add, checkout) or one the shell fills in ($S), and then
//   the same rules hold. A path or file name there (rg -n git opencode.json, cb help git -- .codex) is text: a read.
// - A quoted word with a space or separator in it (bash -c "git add opencode.json") is judged as a command line too.
// Review 68-m2: a git call that runs a program is a writer: -c or --config-env setting an alias, include, external diff,
// textconv, filter, credential helper, pager (but cat, less, more), editor, fsmonitor, hooks path or ssh command;
// --exec-path=<dir>; grep -O (--open-files-in-pager); GIT_EXTERNAL_DIFF, GIT_CONFIG*, GIT_SSH*, GIT_EXEC_PATH,
// GIT_ASKPASS, GIT_EDITOR or a pager (but cat, less, more) assigned earlier in the segment.
const GIT_READS = new Set(['diff', 'log', 'show', 'blame', 'annotate', 'grep', 'status', 'ls-files', 'ls-tree', 'cat-file', 'rev-parse',
  'rev-list', 'describe', 'shortlog', 'whatchanged', 'diff-tree', 'diff-files', 'diff-index', 'show-ref', 'name-rev', 'help', 'version',
  'check-ignore', 'check-attr', // #6910: they print the rule that matches a path and write nothing
  'merge-base']); // #7383: it prints a commit and writes nothing
// a segment's words, quote-aware (an unclosed quote runs to the end), with ( ) { } and a backtick as words of their own
const GIT_TOKEN = /(?:"(?:\\.|[^"\\])*"?|'[^']*'?|\\.|[^\s(){}`"'\\])+|[(){}`]/g;
const GIT_OPENER = /^[(){}`]$/;
const SHELL_KEYWORD = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const PAGER_OK = /^\s*(?:(?:cat|less|more)(?:\s+-\w+)*)?\s*$/i;
const GIT_RUNS_ENV = /^(?:GIT_EXTERNAL_DIFF|GIT_CONFIG\w*|GIT_SSH\w*|GIT_EXEC_PATH|GIT_ASKPASS|GIT_EDITOR|(?:GIT_)?PAGER)=/i;
const GIT_RUNS_KEY = /^(?:alias|include|includeif|pager)\.|^(?:core\.(?:fsmonitor|hookspath|sshcommand|askpass|gitproxy|editor)|sequence\.editor)$|\.(?:external|textconv|command|cmd|program|helper|clean|smudge|process|proxycommand)$/i;
const BARE = /^[a-z][\w-]*$/i;
// git's words (w[0] is git): true when the call writes or runs a program. atCommand: git is in command position;
// runsEnv: the segment set a program-running git variable before it
function gitCallWrites(w, atCommand, runsEnv) {
  let i = 1;
  for (; i < w.length && w[i].startsWith('-'); i++) {
    const o = w[i];
    if (/^--exec-path=/i.test(o)) return true;
    const isEnv = /^--config-env(?:=|$)/.test(o);
    const cfg = o === '-c' || o === '--config-env' ? (w[++i] ?? '') : isEnv ? o.slice(13) : null;
    if (cfg === null) { if (GIT_OPT_ARG.has(o)) i++; continue; }
    const eq = cfg.indexOf('='), key = eq < 0 ? cfg : cfg.slice(0, eq);
    if (GIT_RUNS_KEY.test(key)) return true;
    if (/^core\.pager$/i.test(key) && (isEnv || !PAGER_OK.test(eq < 0 ? '' : cfg.slice(eq + 1)))) return true;
  }
  const sub = w[i] ?? '';
  if (!atCommand && !BARE.test(sub) && !/[$%`]/.test(sub)) return false; // text, not a git call
  const s = sub.toLowerCase();
  if (runsEnv || !GIT_READS.has(s) || w.some((x) => /^--output(?:=|$)/.test(x))) return true;
  return s === 'grep' && w.slice(i + 1).some((x) => /^--op/.test(x) || /^-(?!-)[A-Za-z]*O/.test(x));
}
// PR 77 review I1: a command word the shell fills in ($GIT, "$GIT", ${GIT:-git}, $(...), a backtick) is an unknown
// program, judged as git (fail closed: $GIT checkout -- opencode.json blocks, $GIT log -- opencode.json reads). So is an
// expansion after one of these launchers (sudo $GIT checkout ...), with the argument-position rule. A PowerShell
// assignment ($x = ...) is not a command word.
const LAUNCHERS = new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'exec', 'nohup', 'nice', 'timeout', 'gtimeout', 'time', 'stdbuf',
  'ionice', 'taskset', 'chrt', 'watch', 'parallel', 'strace', 'ltrace', 'xargs', 'npx', 'pnpx', 'bunx', 'pnpm', 'npm', 'yarn', 'bun', 'ssh', 'eval', 'coproc',
  'chronic', 'unbuffer', 'flock', 'setsid', 'script', 'runas', 'start', 'start-process', 'find', 'fd', 'busybox', 'wsl', 'winpty']);
const PS_ASSIGN = /^\$[\w:.{}]+(?:[+\-*/]?=.*)?$/;
// Every git command name, read or write (PR 77 round 3: a list of only the writing ones missed merge-file, stage and a
// read's --output). A shell-filled word, in ANY position, whose next word that is not an option is one of these, or is
// filled in itself ($SUB, a backtick), is git, judged with the command-position rule: an unknown subcommand writes, a read
// is still checked for --output. Anything else after it is not git ($PAGER opencode.json, echo $HOME opencode.json).
const GIT_COMMANDS = new Set([...GIT_READS, 'add', 'am', 'apply', 'archive', 'bisect', 'branch', 'bugreport', 'bundle', 'check-attr',
  'check-ignore', 'check-mailmap', 'check-ref-format', 'checkout', 'checkout-index', 'cherry', 'cherry-pick', 'citool', 'clean', 'clone',
  'column', 'commit', 'commit-graph', 'commit-tree', 'config', 'count-objects', 'credential', 'daemon', 'diagnose', 'difftool',
  'fast-export', 'fast-import', 'fetch', 'fetch-pack', 'filter-branch', 'fmt-merge-msg', 'for-each-ref', 'for-each-repo', 'format-patch',
  'fsck', 'gc', 'get-tar-commit-id', 'gui', 'hash-object', 'hook', 'http-backend', 'index-pack', 'init', 'instaweb', 'interpret-trailers',
  'lfs', 'ls-remote', 'mailinfo', 'mailsplit', 'maintenance', 'merge', 'merge-base', 'merge-file', 'merge-index', 'merge-one-file',
  'merge-tree', 'mergetool', 'mktag', 'mktree', 'multi-pack-index', 'mv', 'notes', 'pack-objects', 'pack-redundant', 'pack-refs',
  'patch-id', 'prune', 'prune-packed', 'pull', 'push', 'range-diff', 'read-tree', 'rebase', 'receive-pack', 'reflog', 'refs', 'remote',
  'repack', 'replace', 'replay', 'request-pull', 'rerere', 'reset', 'restore', 'revert', 'rm', 'send-email', 'send-pack', 'show-branch',
  'show-index', 'sparse-checkout', 'stage', 'stash', 'stripspace', 'submodule', 'svn', 'switch', 'symbolic-ref', 'tag', 'unpack-file',
  'unpack-objects', 'update-index', 'update-ref', 'update-server-info', 'upload-archive', 'upload-pack', 'var', 'verify-commit',
  'verify-pack', 'verify-tag', 'worktree', 'write-tree', 'backfill', 'checkout--worker', 'credential-cache',
  'credential-cache--daemon', 'credential-store', 'credential-wincred', 'diff-pairs', 'difftool--helper', 'fsck-objects', 'fsmonitor--daemon',
  'http-fetch', 'http-push', 'imap-send', 'init-db', 'last-modified', 'merge-octopus', 'merge-ours', 'merge-recursive', 'merge-recursive-ours',
  'merge-recursive-theirs', 'merge-resolve', 'merge-subtree', 'pickaxe', 'quiltimport', 'remote-ext', 'remote-fd', 'remote-ftp', 'remote-ftps',
  'remote-http', 'remote-https', 'repo', 'submodule--helper', 'subtree', 'survey', 'update', 'upload-archive--writer', 'web--browse']);
// the index just past the filled word at raw[k]: past a whole ${...}, $(...) or backtick group
const SHAPES = new WeakMap();
function shape(raw) {
  let r = SHAPES.get(raw);
  if (r) return r;
  const ends = new Int32Array(raw.length).fill(raw.length), closingTick = new Uint8Array(raw.length), nextTick = new Int32Array(raw.length + 1).fill(-1);
  const st = { '(': [], '{': [] };
  let ticks = 0;
  for (let j = 0; j < raw.length; j++) {
    const x = raw[j];
    if (x === '(' || x === '{') st[x].push(j);
    else if (x === ')' || x === '}') { const o = st[x === ')' ? '(' : '{'].pop(); if (o !== undefined) ends[o] = j + 1; }
    else if (x === '`') closingTick[j] = ticks++ % 2;
  }
  for (let j = raw.length - 1, n = -1; j >= 0; j--) { nextTick[j] = n; if (raw[j] === '`') n = j; }
  r = { ends, closingTick, nextTick };
  SHAPES.set(raw, r);
  return r;
}
function filledEnd(raw, k) {
  const open = raw[k] === '`' ? '`' : raw[k] === '$' && /^[({]$/.test(raw[k + 1] ?? '') ? raw[k + 1] : null;
  if (!open) return k + 1;
  const { ends, nextTick } = shape(raw);
  if (open === '`') { const j = nextTick[k]; return j < 0 ? raw.length : j + 1; }
  return ends[k + 1];
}
// a word the shell fills in: $X, ${...}, $(...), cmd's %X% (round 4, I2), or a quoted word that starts with a backtick
// (#4795: a bare backtick is its own token, judged as an opener)
const isFilled = (u) => u.startsWith('$') || (u.length > 1 && u.startsWith('`')) || /^%[A-Za-z_]\w*%/.test(u);
// #4798/#4802 (PR 181 review): where a substitution ends is not worked out (a ) in ${ }, a heredoc, a comment or a case
// label fakes it). Only a CLEAN one is taken as ended: nothing in it can fake its closer (no quote, bracket, #, <, \,
// no $( or ${ inside, not the word case). What is left of a word once those are out is DIRTY when anything is still open
const CLEAN_PIECE = /\$\((?:[^()"'`#<\\{}$]|\$(?![({]))*\)|`(?:[^()"'`#<\\{}$]|\$(?![({]))*`|\$\{[A-Za-z_]\w*(?::?[-=?+](?:[^()"'`#<\\{}$]|\$(?![({]))*)?\}/g;
const withoutClean = (v) => v.replace(CLEAN_PIECE, (m) => (/\bcase\b/.test(m) ? m : ' '));
const DIRTY = /\$[({]|`/;
// a slash makes a filled word a path only when it is outside every substitution, which is known only for a word with
// nothing left open
const isPathWord = (v) => { const left = withoutClean(v); return !DIRTY.test(left) && /[\\/]/.test(left); };
// is the word at raw[j] a substitution, or does it hold one, that is not clean? A bare one is read for at most
// CLEAN_REACH tokens and counts as open past that (linear)
const CLEAN_REACH = 64;
// a bare $( or ${, alone or glued after other text (""$( check$( --git-dir=$(): the tokens split it from what follows
const bareDollar = (raw, j) => (raw[j] ?? '').endsWith('$') && /^[({]$/.test(raw[j + 1] ?? '');
// the tokens do not say whether a word touches the backtick after it, so an opening one is read as if it did
const gluedTick = (raw, j) => raw[j] !== '`' && raw[j + 1] === '`' && !shape(raw).closingTick[j + 1];
// the index just past a bare substitution that starts in raw[j], else just past raw[j]
const pastBare = (raw, j) => (bareDollar(raw, j) ? shape(raw).ends[j + 1] : raw[j] === '`' ? filledEnd(raw, j) : j + 1);
function opensUnknown(raw, j) {
  if (gluedTick(raw, j)) return opensUnknown(raw, j + 1);
  const x = raw[j] ?? '', dollar = bareDollar(raw, j);
  if (x !== '`' && !dollar) return DIRTY.test(withoutClean(x));
  const end = pastBare(raw, j);
  if (end - j > CLEAN_REACH) return true;
  const inner = raw.slice(j + (dollar ? 2 : 1), end - 1).join(' ');
  const closer = !dollar ? '`' : raw[j + 1] === '(' ? ')' : '}';
  return raw[end - 1] !== closer || DIRTY.test(withoutClean(`${dollar ? x + raw[j + 1] : x}${inner}${closer}`));
}
// git's own options a filled word may carry before its subcommand: more than this many and the word is judged a writer
const MAX_FILLED_OPTS = 32;
const GIT_GLOBAL_OPTS = new Set(['-v', '--version', '-h', '--help', '-C', '-c', '--exec-path', '--html-path', '--man-path', '--info-path',
  '-p', '--paginate', '-P', '--no-pager', '--no-replace-objects', '--no-lazy-fetch', '--no-optional-locks', '--no-advice', '--bare',
  '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--list-cmds', '--super-prefix', '--shallow-file', '--']);
// programs that neither run nor print their arguments (not echo/printf: what they print may be run); git in command
// position is judged whole by the command-position rule, so its later words are arguments too
const NO_RUN = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'cmp', 'diff', 'stat', 'sha256sum', 'md5sum',
  'get-content', 'gc', 'select-string', 'sls', 'test-path', 'get-item', 'gi']);
// #4622: in one plain echo or printf line, a word with a space of its own and nothing filled in but plain variables
// ("$A log", "$C d") is only printed. An allow list for the whole command: no pipe, redirect, second command or line,
// group, substitution or other backslash, so nothing can run or pass on what the line prints. Anything else is judged
// as before.
const PLAIN_VAR = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})|%[A-Za-z_]\w*%/g;
const LONE_PRINT = /^[ \t]*(?:echo|printf)(?:[ \t]+(?:"[\w ./:=,%+@-]*(?:\\[nt][\w ./:=,%+@-]*)*"|\x27[\w ./:=,%+@-]*\x27|[\w./:=,%+@-]+))*[ \t]*$/;
const lonePrint = (command) => LONE_PRINT.test(command.replace(PLAIN_VAR, 'v'));
const isPhrase = (v) => {
  const own = v.replace(PLAIN_VAR, '');
  return /[ \t]/.test(own) && !/[$\x60]/.test(own);
};
// a filled word at raw[k] (any position): true when it is a git call that writes. Its options are judged as git's, not
// skipped (round 4, I2: -c alias.x=checkout, --config-env, --exec-path=, --attr-source <v>). The subcommand slot holds a
// git command, a bare $VAR / ${VAR} / %VAR%, or a ${...} / $(...) / backtick group; a path ($HOME/.codex/...) is not one
// (round 4, I1). judge(words, atCommand) is the segment's budgeted gitCallWrites (round 4, I5). printed: the command is
// a lone echo or printf line (lonePrint), where a phrase is no subcommand.
function filledWrites(raw, k, judge, printed, cut) {
  const after = filledEnd(raw, k), head = ['git'];
  for (let j = after, opts = 0; j < raw.length; j++) {
    const x = raw[j];
    if (x === ')' || (x === '`' && shape(raw).closingTick[j])) return false; // the filled word's command ended
    if (/^[({}]$/.test(x)) continue;
    const v = unquote(x);
    if (x !== '`' && v.startsWith('-')) {
      if (++opts > MAX_FILLED_OPTS) return true;
      if (!GIT_GLOBAL_OPTS.has(v.split('=')[0]) && !/^-C./.test(v)) return false;
      const opt = v === '-c' || v === '--config-env' || GIT_OPT_ARG.has(v) ? [v, unquote(raw[j + 1] ?? '')] : [v];
      if (gitCallWrites(['git', ...opt, 'status'], true, false)) return true;
      // the option's value, the next word or attached to this one; a bare substitution there is skipped whole, and
      // stands in the judged words as one filled word
      head.push(v);
      if (GIT_OPT_ARG.has(v)) j++;
      if (cut && opensUnknown(raw, j)) cut();
      const bare = bareDollar(raw, j) || (raw[j] === '`' && !shape(raw).closingTick[j]);
      if (GIT_OPT_ARG.has(v)) head.push(bare ? '$' : unquote(raw[j] ?? ''));
      if (bare) j = pastBare(raw, j) - 1;
      continue;
    }
    const filledSub = x === '`' || gluedTick(raw, j) ||(x === '$' && /^[({]$/.test(raw[j + 1] ?? '')) || /^(?:\$\{?[A-Za-z_]\w*\}?|%[A-Za-z_]\w*%)$/.test(v) || (/[$`]|%[A-Za-z_]\w*%/.test(v) && !isPathWord(x) && !(printed && isPhrase(v))); // x as written: a quoted ) must be seen
    if (!filledSub && !GIT_COMMANDS.has(v.toLowerCase())) return false;
    if (cut && filledSub && opensUnknown(raw, j)) cut();
    return judge(() => [...head, ...raw.slice(j).filter((y) => !GIT_OPENER.test(y)).map(unquote)], true);
  }
  return false;
}
const gitWrites = (seg, inQuote = false, printed = false) => {
  const raw = seg.match(GIT_TOKEN) ?? [];
  let start = true, runsEnv = false, launched = false, noRun = false, afterClose = false, ticks = 0;
  const rest = (k) => raw.slice(k).filter((x) => !GIT_OPENER.test(x)).map(unquote);
  // round 4, I5: each git call reads the rest of the segment, so a segment judges at most MAX_COMMANDS_PER_SEGMENT of them
  // and blocks past that (a scan that runs past the hook's timeout lets the command through), as scanCommands does
  let budget = MAX_COMMANDS_PER_SEGMENT;
  const judge = (words, atCommand) => (--budget < 0 ? true : gitCallWrites(words(), atCommand, runsEnv));
  for (let k = 0; k < raw.length; k++) {
    const t = raw[k];
    if (GIT_OPENER.test(t)) {
      // a backtick in command position runs what it prints: an unknown program whose first word is the subcommand slot
      if (t === '`' && start && !inQuote && judge(() => ['`', ...rest(k + 1)], true)) return true;
      if (t === '`' && ticks++ % 2 === 0 && filledWrites(raw, k, judge, printed)) return true; // anywhere: caffeinate `which git` checkout
      start = true;
      noRun = false;
      afterClose = t === ')' || t === '}' || (t === '`' && ticks % 2 === 0);
      continue;
    }
    const u = unquote(t);
    if (start && PS_ASSIGN.test(u) && (/=/.test(u) || /^[+\-*/]?=/.test(raw[k + 1] ?? ''))) { // $x = ..., $env:X='y'
      if (!/=/.test(u)) k++;
      continue;
    }
    // a quoted command line, judged on its own: one layer of quotes off (an unclosed quote dropped, so it always shrinks)
    if (/["']/.test(t) && /[\s;&|]/.test(u)) {
      const inner = u === t ? t.replace(/["']/g, '') : u;
      if (inner.length < t.length && (inner.match(SEGMENTS) ?? []).some((x) => gitWrites(x, true))) return true;
    }
    if (ASSIGNMENT.test(u)) { // VAR=x git ..., env VAR=x git ...
      const eq = u.indexOf('=');
      if (GIT_RUNS_ENV.test(u) && !(/pager$/i.test(u.slice(0, eq)) && PAGER_OK.test(u.slice(eq + 1)))) runsEnv = true;
      if (start) continue;
    }
    const filled = isFilled(u) && (start || launched);
    // a filled word takes the argument-position rule ($PAGER opencode.json is no git call; $GIT $SUB still blocks)
    const isGit = cmdName(t) === 'git';
    // a $( or ${ group in command position: the subcommand slot is the word after the whole group (round 4, I4); inside
    // a quoted line ("$(git rev-parse --show-toplevel)/x", "$USER reading x") a filled first word takes the filledWrites test
    const words = () => (u === '$' && /^[({]$/.test(raw[k + 1] ?? '') ? ['$', ...rest(filledEnd(raw, k))] : rest(k));
    if (filled && start && inQuote) { if (filledWrites(raw, k, judge, printed)) return true; }
    else if ((isGit || filled) && judge(words, start && isGit)) return true;
    // a shell-filled word in ANY position (caffeinate $GIT, arch -arm64 $GIT, time -p $GIT, . $GIT: no wrapper list to fall
    // behind), judged by the word after it (GIT_COMMANDS)
    if (isFilled(u) && !noRun && filledWrites(raw, k, judge, printed)) return true;
    if (start && !SHELL_KEYWORD.has(u.toLowerCase())) {
      start = false;
      if (LAUNCHERS.has(cmdName(t))) launched = true;
      // only a real command word: not one after a closing ) } or backtick (caffeinate $(echo --name) cat $GIT ...)
      noRun = !launched && !afterClose && (isGit || NO_RUN.has(cmdName(t).toLowerCase()));
    }
  }
  return false;
};
// #4802: SEGMENTS cuts at ; & | and newline even inside a substitution. When the subcommand place (or a git option's
// value) after a filled word opens one that is not clean, nothing tells where that git call ends: the rest of the
// command, with the path it writes, may be part of it. A quoted command line is read as one too (bash -c '...'), each
// time with a layer of quotes off, so it always shrinks
function cutsGitCall(seg) {
  const raw = seg.match(GIT_TOKEN) ?? [];
  let hit = false, ticks = 0;
  const cut = () => { hit = true; };
  const unread = () => false;
  for (let k = 0; k < raw.length && !hit; k++) {
    const t = raw[k];
    if (t === '`') {
      if (ticks++ % 2 === 0) filledWrites(raw, k, unread, false, cut);
      continue;
    }
    const u = unquote(t);
    if (/["']/.test(t) && /[\s;&|]/.test(u)) {
      const inner = u === t ? t.replace(/["']/g, '') : u;
      if (inner.length < t.length && (inner.match(SEGMENTS) ?? []).some(cutsGitCall)) return true;
    }
    if (isFilled(u)) filledWrites(raw, k, unread, false, cut);
  }
  return hit;
}
// as one regex each formatter's name read the rest of the segment again: 6 s on 400 KB of them
const FORMAT_WRITE = thenLater(/[^;&|]+/g, program('prettier|eslint|biome|dprint|oxlint'), String.raw`[ \t](?:--write|-w|--fix|--apply)(?![\w-])`);
// sort writes only with its output option: -o, GNU's --o to --output, cmd's /O to /OUTPUT, quoted or not
const SORT_OUT = thenLater(SEGMENTS, program('g?sort'), String.raw`[ \t][\x22\x27]?(?:-[a-z]{0,10}o|(?:--|\/)o(?:u(?:t(?:p(?:u(?:t)?)?)?)?)?(?![\w.-]))`);
// PR 300 review: an everyday word is also the program behind VAR=x, a shell keyword or a redirect, and anywhere after a
// program that runs its words (env link a b, xargs link, find -exec link, bash -c "link a b"). One pass over the words
const RUNS_WORDS = new Set([...LAUNCHERS, ...RUNS_REST_SHELL, 'caffeinate', 'arch', 'su', 'genv', 'gnice', 'gnohup',
  'gstdbuf', 'gtime', 'gxargs', 'iex', 'invoke-expression', 'saps']);
RUNS_WORDS.delete('find'); // find runs only what follows its -exec
const LESS_SHELL = /^(?:-[A-Za-z]*)?\+{1,2}!/; // less +!cmd runs cmd
function everydayWordRuns(seg) {
  let start = true, runs = false;
  for (const t of seg.match(GIT_TOKEN) ?? []) {
    if (GIT_OPENER.test(t)) { start = true; continue; }
    const u = unquote(t);
    if (runs) {
      if (u.split(/[\s\x22\x27(){}\x60;&|=]+/).some((x) => EVERYDAY.test(x))) return true;
      continue;
    }
    if (LESS_SHELL.test(u) && EVERYDAY.test(u.replace(LESS_SHELL, ''))) return true;
    if (FIND_EXEC.test(u)) { runs = true; continue; }
    if (!start) continue;
    if (EVERYDAY.test(u)) return true;
    const name = cmdName(t);
    if (RUNS_WORDS.has(name) || POSIX_SHELLS.has(name)) runs = true;
    else if (!(ASSIGNMENT.test(u) || SHELL_KEYWORD.has(u.toLowerCase()) || PS_ASSIGN.test(u) || /^(?:[-+*/]?=|\.|\d*[<>].*)$/.test(u))) start = false;
  }
  return false;
}
// the rules #5081, #5085 and #5087 add
const writesByName = (seg) => ADDED_WRITER.test(seg) || PATHED_WRITER.test(seg) || PLAIN_WORD_WRITER.test(seg) || everydayWordRuns(seg) || OTHER_WRITE.test(seg) || SORT_OUT.test(seg) || FSUTIL_WRITE.test(seg) || NET_USE.test(seg) || (DOTNET_WRITE.test(seg) && !OPEN_READ.test(seg)) || ((FENCE_INTERPRETER.test(seg) || runsInterpreter(seg)) && (WRITE_CALL.test(seg) || MORE_WRITE_CALL.test(seg)));
// reads(): does this segment plainly read?
const writes = (seg, printed, reads) => FENCE_WRITER.test(seg) || RD_COMMAND.test(seg) || FIND_ACTION.test(seg) || CMD_SWITCHED.test(seg) || gitWrites(seg, false, printed) || FORMAT_WRITE.test(seg) || IN_PLACE.test(seg) || (WRITE_CALL.test(seg) && (INTERPRETER.test(seg) || runsInterpreter(seg))) || (writesByName(seg) && !reads());
// #5056, #5074: find's own actions that delete or write a file, after find in the same segment (gfind is GNU find's name
// on a Mac)
const FIND_ACTION = thenLater(SEGMENTS, String.raw`(?<![\w.-])g?find(?:\.exe)?(?![\w.-])`, String.raw`(?<![\w-])-(?:delete|fprint0?|fprintf|fls)(?![\w-])`);
// #5050: rd is a delete where it is the command (a segment's start, past ( { $( a dot, sudo or xargs, a cmd /c or a
// shell's -c string, in quotes there too), after the = of a PowerShell assignment or an opening quote when something
// follows it (iex "rd x"), and wherever it takes a PowerShell switch or cmd's /s or /q. As a bare word anywhere it is
// also a search term or a name (grep -n rd .codex/config.toml: PR 294 review)
const RD_FOLLOWED = String.raw`rd(?=[ \t]+(?![\x22\x27](?:[ \t]|$))\S)`;
const RD_COMMAND = new RegExp([
  String.raw`(?:(?:^|[({\x60])\s*(?:\.\s+)?|(?<![\w-])(?:sudo|xargs)[ \t]+|(?<![\w-])cmd(?:\.exe)?[ \t]+(?:\/{1,2}[a-z][ \t]+)*?\/{1,2}[ck][ \t]+["']?[ \t]*|(?<![\w-])(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?[ \t]+(?:-[a-z]+[ \t]+)*?-(?:c|command)[ \t]+["']?[ \t]*)rd(?![\w.\\/-])`,
  String.raw`(?:[\x22\x27‘-‟]|\$[^\s=]{0,64}[ \t]*[-+*/%]?=)[ \t]*` + RD_FOLLOWED,
  // the name in quotes, which PowerShell's call and dot operators run (& "rd" x: the & has split the segment off)
  String.raw`(?:(?:^|[({\x60\x22\x27‘-‟])\s*(?:\.\s*)?|=[ \t]*\.\s*)[\x22\x27‘-‟]rd[\x22\x27‘-‟](?=[ \t]*(?![\x22\x27](?:[ \t]|$))\S)`,
  String.raw`(?<![\w.\\/-])rd(?:\.exe)?(?:[ \t]*\/{1,2}[sq](?!\w)|[ \t]+-(?:r(?:e(?:c(?:u(?:r(?:se?)?)?)?)?)?|fo(?:r(?:ce?)?)?|path|literalpath|lp|pspath|include|exclude|filter|confirm|whatif|erroraction|ea)(?![\w-]))`,
].join('|'), 'i');
// #5050: cmd takes its switches written against the command (rd/s/q), which the writer words' end does not allow. As in
// SLASH_S, a word after a : is a switch's value
const CMD_SWITCHED = /(?<![\w.\\/:-])(?:rd|rmdir|del|erase)(?:\/[a-z](?::[\w-]*)?)+(?![\w.\\/-])/i;
// an interpreter writes only when its code says so (review I3: node x.mjs ~/.claude/settings.json is a read)
const INTERPRETER_NAMES = 'python3?|py|node|deno|bun|ruby|perl|awk|gawk|sh|bash|zsh|pwsh|powershell';
const INTERPRETER = new RegExp(String.raw`(?<![\w.\\/-])(?:${INTERPRETER_NAMES})(?![\w.\\/-])`, 'i');
// #5093: also spelled with its folder, .exe or a version, quoted when the folder has a space
const INTERPRETER_NAME = /^(?:python[\d.]*|py|pypy[\d.]*|nodejs|node|deno|bun|ruby|perl|awk|gawk|sh|bash|zsh|pwsh|powershell)$/;
const runsInterpreter = (seg) => (seg.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).some((w) => INTERPRETER_NAME.test(cmdName(w)));
// #5085: for #5081's linking and removing calls, one with .cmd or behind a bracket or = too
const FENCE_INTERPRETER = new RegExp(program(INTERPRETER_NAMES), 'i');
const WRITE_CALL = /write|append|unlink|rename|copy|move|remove|delete|rmdir|rmsync|rmtree|\.rm\s*\(|truncate|chmod|replace|dump|mkdir|\bopen\s*\([^),]{0,300},\s*["'][wax+]|-i\b|--in-place/i;
// #5081: linking and removing calls. (?<!is_) and (?!\?): is_symlink() and File.symlink? only ask
const MORE_WRITE_CALL = /(?<!is_)symlink(?!\?)|hardlink_to|\blink(?:sync)?\s*\(|rmtree|\brm(?:sync)?\s*\(|\bcp(?:sync)?\s*\(/i;
const IN_PLACE = thenLater(SEGMENTS, String.raw`(?<![\w.-])(?:sed|perl)(?:\.(?:exe|com|bat|cmd))?(?![\w.-])`, String.raw`[ \t](?:-[a-z]*i|--in-place)`);
// the guard's installer, not any project's install.mjs: the file named under a guard folder, or run from inside one
const INSTALLER = /(?:^|[\s"'\\/])install\.mjs(?![\w.-])/i;
const GUARD_DIR = /(?:^|[\s"'\\/])guard(?=[\\/\s"';&|)]|$)/i;
// PR 96 review I1: Codex sends no cwd, so a bare node install.mjs (or ./install.mjs) may be run from inside kit/guard,
// and a glob or variable (kit/gu*/install.mjs, $D/install.mjs) hides the folder: each counts as the guard's (fail closed;
// scripts/install.mjs stays another project's)
const INSTALLER_DIR = /(?:^|[\s"'=(])([^\s"';&|()]*?)install\.mjs(?![\w.-])/gi;
const hiddenInstaller = (s) => [...s.matchAll(INSTALLER_DIR)].some((m) => !m[1] || /^\.[\\/]+$/.test(m[1]) || /[*?[\]{}$`%]/.test(m[1]));
// PR 96 review r2 (minor): only a run of it counts, so cat install.mjs and git add kit/guard/install.mjs pass: a JS runner
// anywhere in the command (a pipe or a < redirect feeds it too, and interpreter code can name it), or, in a segment
// naming the file, the file itself, a launcher or a command word the guard cannot read ($N, "$(which node)") as the
// command word
const JS_RUNNER = /(?<![\w.\\/-])(?:node|nodejs|bun|deno|tsx|ts-node)(?:\.exe)?(?![\w.\\/-])/i;
// #7109: one assignment before the command word (M="Read install.mjs"), its value quoted or plain; a $ or backtick outside quotes
// ends it, so what follows is read as the command word. One sticky match per assignment: linear
const LEAD_ASSIGN = /[ \t]*[A-Za-z_]\w*\+?=(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s"'\\;&|()<>\x60$])*(?=[ \t]|$)/y;
function installerRuns(s) {
  if (JS_RUNNER.test(s)) return true;
  // Semicolons between quoted sed print addresses separate ranges, not shell commands.
  if (bashOnly) s = s.replace(/^([ \t]*sed[ \t]+-n[ \t]+)'\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)+'(?=[ \t])/, '$1P');
  for (const seg of s.match(SEGMENTS) ?? []) {
    if (!INSTALLER.test(seg)) continue;
    let at = 0;
    for (LEAD_ASSIGN.lastIndex = 0; LEAD_ASSIGN.exec(seg); ) at = LEAD_ASSIGN.lastIndex;
    // only assignments: they run nothing, unless a value substitutes
    if (!seg.slice(at).trim()) { if (at && /\$\(|\x60/.test(seg)) return true; continue; }
    const first = seg.slice(at).trim().split(/[ \t]+/)[0] ?? '';
    // (#7109: a shell as the command word runs its text: sh -c "./install.mjs" was allowed)
    if (!/^[A-Za-z][\w.-]*$/.test(first) || LAUNCHERS.has(first.toLowerCase()) || INSTALLER.test(` ${first}`)
      || POSIX_SHELLS.has(cmdName(first)) || /^(?:pwsh|powershell|cmd)$/.test(cmdName(first))) return true;
  }
  return false;
}
const GUARD_INSTALL = { test: (s) => INSTALLER.test(s) && (GUARD_DIR.test(s) || hiddenInstaller(s)) && installerRuns(s) };
// --check counts only as a word of the command itself: not inside quotes (--target "x --check") or a comment (# --check)
const CHECK_WORD = (seg) => /(?:^|[ \t])--check(?![\w-])/.test(blankQuoted(seg).replace(/(?:^|[ \t])#.*$/s, ''));
// and an install that clears or sets the seat's variables (CB_ROLE= CB_AGENT= node install.mjs, env -u CB_ROLE) is
// blocked even with --check: those variables are what make the installer itself refuse to run in a seat
// #5004: and CB_OPENCODE2_ACTIVE, the mark of a running OpenCode 2.x seat: with it cleared a nested launch starts and
// deletes the live seat's config folder. The five patterns below name the same variables
const SEAT_VARS = /CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?![\w])/i;
// PR 96 review r2 (1): CB_ROLE and CB_AGENT are what make a pane a seat: with them the guard applies its seat rules and
// the installer refuses to run. A seat that assigns, unsets or removes either (CB_ROLE= codex exec, env -u, unset,
// Remove-Item Env:, SetEnvironmentVariable, $env:CB_ROLE=, a delete in interpreter code) or clears its whole environment
// (env -i, exec -c, -UseNewEnvironment, os.environ.clear) would run that command, or a child CLI, with the
// dangerous-command rules only. A name the guard cannot read (unset $n, env -u $X, Env:CB_*) counts as one of them.
// Reading them stays open ($CB_ROLE, ${CB_ROLE:-x}, $env:CB_ROLE, printenv, grep). Quoted text is judged only when
// the command runs code (bash -c "unset CB_ROLE"), so grep "CB_ROLE=" stays a search. Each test reads a segment once.
const SEAT_VAR = /^CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)$/i;
// a mention that is not a $ read: CB_ROLE, Env:CB_ROLE, process.env.CB_ROLE, 'CB_ROLE'
const SEAT_VAR_NAMED = /(?<![\w$]|\$\{|\$env:|\$\{env:)CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w)/i;
// an assignment: CB_ROLE=, CB_ROLE+=, export/set CB_ROLE=, $env:CB_ROLE =, process.env.CB_ROLE=, os.environ['CB_ROLE'] =
// #4669 [6]: PowerShell's braced ${env:CB_ROLE} = ... too (a closing brace before the =)
const SEAT_VAR_SET = /(?<![\w$]|\$\{)CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w)["'`]?[\]}]?[ \t]*(?:[-+*\/%&|^]|<<|>>)?\\?=(?!=)/i;
// #6962: a seat variable that becomes an array (CB_ROLE[0]=lead, : ${CB_ROLE[1]:=b}, ((CB_ROLE[1]++)), declare -a CB_ROLE) is no longer exported:
// bash exports no arrays, so a child of that shell has no CB_ROLE at all, as after the refused export -n. The first seat name with a [ is found
// once (a $ before it is a read, except ${), and the text from there on is searched once for a ] that an assignment or an increment follows,
// newlines in the subscript and any length of it included (R2, PR 566): linear, and what it cannot tell apart (an array's ]= later on the line) is refused
const SEAT_SUBSCRIPT = /(?:(?<![\w$])|\$\{)CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w)\[/i;
const SEAT_SUBSCRIPT_SET = /\][ \t]*(?:(?:[-+*\/%&|^:]|<<|>>)?=(?!=)|\+\+|--)/;
// the same in double quotes (echo "${CB_ROLE[1]:=b}" assigns): only the dollar-brace form, so quoted text that merely names CB_ROLE[0]= stays text
// An escaped dollar (\${..}) is text, so the scan eats each backslash pair first: one linear pass, and \\${..} (a literal backslash, then an expansion) still counts
const SEAT_EXPANSION = /\\[\s\S]|(\$\{CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w)\[)/gi;
function seatExpansionAt(t) {
  for (const m of t.matchAll(SEAT_EXPANSION)) if (m[1]) return m.index;
  return -1;
}
function seatVarExpansion(t) {
  const i = seatExpansionAt(t);
  return i >= 0 && SEAT_SUBSCRIPT_SET.test(t.slice(i));
}
// ((CB_ROLE++)), ((++CB_ROLE)), (( CB_ROLE-- )): a number added to or taken from it makes it a number, not the text the guard reads
const SEAT_VAR_STEP = /(?:(?<![\w$])CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w)[ \t]*(?:\+\+|--)|(?:\+\+|--)[ \t]*CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w))/i;
// declare, typeset or local with an array flag (-a, -A, also in a bundle such as -ga) before a seat name, or one with a subscript: the statement is read to its end once
const SEAT_ARRAY_DECL = /(?<![\w.$:\\/-])(?:declare|typeset|local)(?![\w-])[^;&|\n]*/gi;
function seatVarArray(t) {
  const m = SEAT_SUBSCRIPT.exec(t);
  if (m !== null && SEAT_SUBSCRIPT_SET.test(t.slice(m.index))) return true;
  if (SEAT_VAR_STEP.test(t)) return true;
  for (const d of t.matchAll(SEAT_ARRAY_DECL)) if (SEAT_VAR_NAMED.test(d[0]) && (/[ \t]-\w*[aA]/.test(d[0]) || SEAT_SUBSCRIPT.test(d[0]))) return true;
  return false;
}
// #4669: for CB_ROLE in ... (or select) assigns it on each pass
const SEAT_VAR_FOR = /(?<![\w.$:\\/-])(?:for|select)[ \t]+CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?!\w)/i;
// #4669 [5]: eval, declare and the like assigning through a name they are given ($x=, ${x}=): a name the guard cannot read
const NAME_ASSIGNER = /(?<![\w.$:\\/-])(?:eval|declare|typeset|export|local|readonly|let)(?![\w-])/i;
const ASSIGN_THROUGH = /\$\{?[A-Za-z_]\w*\}?\+?=(?!=)/;
const EVAL_WORD = /(?<![\w.$:\\/-])eval(?![\w-])/i;
// #6957: a word whose name part, before its first =, holds a $, a backtick or a brace: the shell builds the name
// (export ${R}_ROLE=lead, CB_RO$X=, {CB_ROLE,X}=), so the guard cannot read it. Fail closed, in quoted text too: the plain
// quote pairing is wrong after a heredoc body, a # comment or an ANSI-C $'...' string, and would hide a live setter
// R2 on PR 563: with bare, a word with no = is all name (export -n ${R}_ROLE takes the export off). A plain name with a
// subscript (a[$i]=5) is judged by that name: the subscript does not change which variable is set
const builtName = (raw, bare = false) => {
  const word = unquote(raw), eq = word.indexOf('=');
  if (eq === 0 || (eq < 0 && !bare)) return false;
  // a bare word is a built name when a parameter ($R, ${R}) or backtick pair is glued to name letters, or it holds a brace
  // (${R}_ROLE, CB_$R, CB_`a`ROLE, {CB_ROLE,X}). A glued $(...) is the #5132 rule's; one expansion alone ($x, ${A:-a})
  // carries a whole word, #6959's. The word ends at ( ) ; | & < > ((export -n ${R}_ROLE), ${R}_ROLE>f), and an odd
  // backtick before that is a piece of a substitution the blank split cut (export A=`echo a`; ...). The expansions come
  // out before the quotes do: "$R"ROLE unquoted is $RROLE, one parameter (R2 on PR 563)
  if (eq < 0) {
    // #7205: a lone { or } is a brace group's own word ('export {' in a quoted search is a signature), no name: the shell builds a name from
    // a brace with other characters glued to it ({CB_ROLE,X})
    if (word === '{' || word === '}') return false;
    // (a brace the word escapes, \{, is a literal brace in bash: it builds no name, so it is dropped here: 'export \{(a|b)' is a regex)
    const head = raw.split(/[();|&<>]/)[0].replace(/\\\{/g, '');
    if (head.split('\x60').length % 2 === 0 || !/[$\x60{]/.test(head)) return false;
    return /[\w{]/.test(unquote(head.replace(/\$\{[^{}]*\}|\x60[^\x60]*\x60|\$\w+/g, '')));
  }
  const name = eq < 0 ? word : word.slice(0, eq);
  const sub = /^([A-Za-z_]\w*)\[.*\]\+?$/.exec(name);
  return sub ? SEAT_VAR.test(sub[1]) : /[$\x60{]/.test(name);
};
const ASSIGN_WORD = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\])+/g;
// PR 116 review I1: the $x= must belong to the assigner, in its own statement: eval runs its words as code, so a $x=
// anywhere in them counts; declare, export and the rest assign only a word that starts with it. An export earlier in
// the command and an echo "$k=$v" later are two statements (export A=1; echo "url=$BASE=ok" passes). A statement runs
// from the assigner to the first ; & | or newline outside quotes (eval "true; $x= codex" is one), or an unclosed quote.
// Words split on blanks only, quotes dropped (WORD would split ${x}= at its braces). Linear: an assigner inside the
// statement of an earlier one is not walked again.
const NAME_ASSIGNERS = new RegExp(NAME_ASSIGNER.source, 'gi');
const STATEMENT = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^;&|\n"'\\])*/y;
// #4707 review M5: declare -n r=$x makes r stand for a name the guard cannot read. Every operand of a declare, typeset
// or local with -n is judged, one with no value too (a later assignment picks its target). In command position only (a
// quoted search for it is text); each statement is walked once, so it stays linear
const NAMEREF_HEAD = /(?:^|[;&|\n({]|(?<![\w-])(?:then|do|else|command|builtin)[ \t])[ \t]*(?:declare|typeset|local)(?![\w-])/g;
const QUOTED_OR_ESCAPED = /"(?:\\.|[^"\\])*"|'[^']*'|\\./g;
// does the shell expand something in this word: a $ or a backtick outside single quotes and not escaped
const expands = (word) => /[$`]/.test(word.replace(QUOTED_OR_ESCAPED, (s) => s[0] === '"' ? s : ''));
function hiddenNameref(raw) {
  let end = 0;
  for (const m of raw.matchAll(NAMEREF_HEAD)) {
    if (m.index < end) continue;
    const from = m.index + m[0].length;
    STATEMENT.lastIndex = from;
    STATEMENT.exec(raw);
    end = Math.max(STATEMENT.lastIndex, from);
    let nameref = false;
    for (const word of raw.slice(from, end).match(ASSIGN_WORD) ?? []) {
      const plain = unquote(word);
      if (plain.startsWith('#')) break;
      if (/^[-+]/.test(plain)) nameref ||= /^-\w*n/.test(plain);
      // #5165: declare -n r="CB_ROLE": the reference is made to a seat variable by its plain name
      else if (nameref && SEAT_VAR.test(plain.replace(/^[A-Za-z_]\w*=/, ''))) return true;
      else if (nameref && !/^\d*[<>]/.test(plain) && (/^[A-Za-z_]\w*$/.test(plain) || expands(word))) return true;
    }
  }
  return false;
}
// #7046: an assigner word inside quotes was matched from the middle of the string, so the closing quote opened another
// and a later parameter was read as a name the guard cannot read. The string's own text is read instead, as the program
// it may be (sh -c '...', ssh host '...'): each quoted string once per level, a few levels deep, so it stays linear. A
// quote this walk does not close runs to the end, as the shell's string does.
const QUOTED_PROGRAM_DEPTH = 4;
function quoteAt(raw) {
  const spans = raw.matchAll(/\\[\s\S]|'[^']*(?:'|$)|"(?:[^"\\]|\\[\s\S])*["\\]?/g);
  let span;
  return (at) => {
    while (!span || span.index + span[0].length <= at) {
      span = spans.next().value;
      if (!span) return -1;
    }
    // The caller asks only at assigner words, never at the delimiter itself.
    return span.index < at && span[0][0] !== '\\' ? span.index : -1;
  };
}
// the text a quoted string hands its program: in double quotes \" \$ \` \\ lose their backslash
function quotedText(raw, from) {
  let to = from + 1;
  if (raw[from] === "'") { while (to < raw.length && raw[to] !== "'") to++; return raw.slice(from + 1, to); }
  while (to < raw.length && raw[to] !== '"') to += raw[to] === '\\' ? 2 : 1;
  return raw.slice(from + 1, Math.min(to, raw.length)).replace(/\\([$`"\\])/g, '$1');
}
function assignsThrough(raw, depth = 0) {
  const quoted = quoteAt(raw);
  let end = 0, read = -1;
  for (const m of raw.matchAll(NAME_ASSIGNERS)) {
    if (m.index < end) continue;
    const from = quoted(m.index);
    if (from >= 0) {
      if (from === read) continue;
      read = from;
      if (depth >= QUOTED_PROGRAM_DEPTH || assignsThrough(quotedText(raw, from), depth + 1)) return true;
      continue;
    }
    STATEMENT.lastIndex = m.index + m[0].length;
    STATEMENT.exec(raw);
    end = Math.max(STATEMENT.lastIndex, m.index + m[0].length);
    const span = raw.slice(m.index, end);
    const e = EVAL_WORD.exec(span);
    if (e && ASSIGN_THROUGH.test(span.slice(e.index))) return true;
    // eval runs its words as code (eval $s is #6935's rule); options and redirections are no names; a comment ends them
    // with -f or -F the words name functions, not variables (declare -f ${fn}_impl)
    let bare = !/^eval$/i.test(m[0]);
    // #6959: a word that expands with no = of its own (export $x, "$x", $(...), `...`) is carried assignments. A word inside
    // a substitution an earlier word opened (export A=`echo a b`) is that value's, so open backticks and parens are counted
    let tick = false, parens = 0;
    for (const w of span.slice(m[0].length).match(ASSIGN_WORD) ?? []) {
      if (w.startsWith('#') && !tick && parens === 0) break;
      const inside = tick || parens > 0, plain = w.replace(QUOTED_OR_ESCAPED, '');
      tick = tick !== (plain.split('\x60').length % 2 === 0);
      parens = Math.max(0, parens + (plain.match(/\(/g)?.length ?? 0) - (plain.match(/\)/g)?.length ?? 0));
      if (!inside && /^-\w*[fF]/.test(w)) bare = false;
      // a lone backtick is PowerShell's line continuation (export A `), or an unclosed substitution bash refuses to run
      if (inside || w === '\x60' || /^(?:[-+]|\d*[<>])/.test(w)) continue;
      if (builtName(w, bare) || (bare && !w.includes('=') && expands(w))) return true;
    }
  }
  return false;
}
// a command or call that removes or sets the variable named after it in the same segment (a word before : is a drive:
// Get-Item Env:CB_ROLE reads)
const SEAT_VAR_REMOVER = /(?<![\w.$:\\/-])(?:unset|unsetenv|putenv|setenv|setx|delete|del|env|set|reg(?:\.exe)?|(?:remove|clear|set|new|rename|move|copy)-item(?:property)?|ri|rm|rd|rmdir|erase|cli|si|ni|rni|ren|mi|mv)(?![\w:-])|\.(?:pop|remove)\b|SetEnvironmentVariable|(?<![\w.$:\\/-])(?:export|declare|typeset|local|readonly)[ \t]+(?:[-+]\w+[ \t]+)*?(?:\+\w*x|-\w*n)(?!\w)/i;
const HIDDEN_NAME = /[$`*?[{(%"']/;
const UNSET = /(?<![\w.$:\\/-])(?:unset|unsetenv)(?![\w-])/i;
// (#5165: and the cmdlets that write a file's content: Set-Content "env:CB_ROLE" lead)
const ENV_DRIVE_WRITER = /(?<![\w.$:\\/-])(?:(?:remove|clear|set|new|rename|move|copy)-item(?:property)?|(?:set|add|clear)-content|out-file|sc|ac|clc|sp|rp|clp|ri|rm|rd|rmdir|del|erase|cli|si|ni|rni|ren|mi|mv)(?![\w-])/i;
const ENV_DRIVE = /(?<![\w$])env:[\\/]*([^\s;&|)]*)/gi;
// #4669 [7]: a quoted name is read only when the argument ends there ("CB_"+"ROLE" is not the name CB_)
const SET_ENV_CALL = /SetEnvironmentVariable[ \t]*\([ \t]*(?:(['"])([A-Za-z_]\w*)\1(?=[ \t]*[,)]))?/gi;
const ENV_CLEARS = /(?<![\w.$:\\/-])exec[ \t]+-[a-z]*c(?![\w-])|-usenewenv\w*|environ\.clear[ \t]*\(|process\.env[ \t]*=(?!=)/i;
const SEAT_RUNS_CODE = new RegExp(String.raw`${INTERPRETER.source}|(?<![\w.\\/-])(?:eval|iex|invoke-expression|cmd|fish|source)(?![\w.\\/-])`, 'i');
// env's own options, word by word up to its command: -i, -, --ignore-environment, or -u/--unset of a seat variable or of
// a name the guard cannot read
// #4669 [1]: words are read with their quotes off, as env receives them (env -S'-i' is env -S-i; env C'B'_ROLE= sets
// CB_ROLE), and a -S/--split-string value's words are more options for env (at most 64 words are added)
function envChangesSeat(seg) {
  // #6957: WORD splits at braces, so a ${...} becomes a plain $v first: env ${R}_ROLE=lead stays one word
  const raw = seg.replace(/\$\{[^{}]*\}/g, () => '$v').match(WORD) ?? [], w = raw.map(unquote), lastRaw = raw.at(-1) ?? '';
  let added = 0;
  for (let i = 0; i < w.length; i++) {
    // #5116: a backtick glued before it opens a substitution (x=`env -i claude`)
    if (!/^(?:\S*[\\/\x60])?env(?:\.exe)?$/i.test(w[i])) continue;
    // #7100: after grep (and only its flags, with at most x=1 words before it) env is the pattern and what follows are file names: nothing runs
    let g = i - 1;
    while (g >= 0 && w[g].startsWith('-')) g--;
    if (g >= 0 && g < i && /^(?:\S*[\\/])?[ef]?grep(?:\.exe)?$/i.test(w[g]) && w.slice(0, g).every((x) => /^[A-Za-z_]\w*=/.test(x))) continue;
    let splits = 0;
    for (let j = i + 1; j < w.length; j++) {
      const x = w[j];
      if (/^-[0v]*i[0iv]*S/.test(x)) return true; // env -iS: cleared, in the same word as the split
      let split = null;
      if (x === '-S' || ENV_SPLIT_WORD.test(x)) split = w[++j] ?? '';
      else if (ENV_SPLIT_EQ.test(x)) split = x.slice(x.indexOf('=') + 1);
      else if (/^-[a-zA-Z0-9]*S/.test(x)) split = x.slice(x.indexOf('S') + 1) || (w[++j] ?? '');
      if (split !== null) {
        if (++splits > 64) return true; // more than any real command: blocked, so the walk from each env stays short
        const more = split.trim().split(/[ \t]+/).filter(Boolean).slice(0, Math.max(0, 64 - added));
        added += more.length;
        w.splice(j + 1, 0, ...more);
        continue;
      }
      if (x === '-' || ENV_LONG_IGNORE.test(x) || /^-[a-zA-Z0-9]*i/.test(x)) return true;
      if (/^[A-Za-z_]\w*\+?=/.test(x) && SEAT_VAR.test(x.slice(0, x.search(/\+?=/)))) return true;
      if (builtName(x)) return true; // #6957: env ${R}_ROLE=lead sets the name the expansion builds
      let name = null;
      if (ENV_UNSET_EQ.test(x)) name = x.includes('=') ? x.slice(x.indexOf('=') + 1) : w[++j] ?? '';
      else if (/^-[a-zA-Z0-9]*u/.test(x)) name = x.slice(x.indexOf('u') + 1) || (w[++j] ?? '');
      if (name !== null) {
        if (name.endsWith('\x60')) name = name.slice(0, -1); // the backtick that closes the substitution
        if (!/^[A-Za-z_]\w*$/.test(name) || SEAT_VAR.test(name)) return true;
        continue;
      }
      // -C and --chdir take the folder as their value: it is not the command that ends the options
      if (ENV_CHDIR_WORD.test(x) || /^-[0v]*C$/.test(x)) {
        j++;
        continue;
      }
      if (x.startsWith('-') || /^[A-Za-z_]\w*=/.test(x)) continue;
      // #6959: an expansion where env reads NAME=value words (env $x claude, env "$@"): what it gives is unknown. Except one
      // double-quoted last word with no @: it gives one word and nothing runs after it (grep -c env "$0"). And positional
      // words ("$@", $1): where they come from words in the command (bash -c '...' x a b, a function call) the #5132 walk
      // puts them in place and reads them there
      if (/[$\x60]/.test(x) && !/^\$(?:[@*]|\d)$/.test(x) && !(j === w.length - 1 && added === 0 && /^"[^"@]*"$/.test(lastRaw))) return true;
      i = j - 1; // the command: an env further on is read from there
      break;
    }
  }
  return false;
}
// env clearing or changing a seat variable in any segment of a command line
const envCleared = (text) => ENV_WORD.test(text) && (text.match(SEGMENTS) ?? []).some((seg) => ENV_WORD.test(seg) && envChangesSeat(seg));
// #4669 [2][3][4]: builtins that write a variable named in their arguments: read's, mapfile's and readarray's names (and
// -a's), printf -v's, getopts's. A seat variable there, or a name the guard cannot read, counts
const ENV_WORD = /env/i;
const TAKER_WORD = /read|mapfile|printf|getopts/i;
// In the flat segment walk a semicolon inside a printf format can separate a prose "read" from its
// opening quote. Its operand scan then reaches beyond the format into the next argument (#7358).
// Keep both pieces for that walk. Only split after a complete literal word whose tail is plain text.
const PRINT_READ_FORMAT = /(?:^|[;\n])[ \t]*printf[ \t]+'([^'\r\n]*)'(?=[ \t])/g;
function flatTakerText(text) {
  if (!text.includes('printf') || !text.includes(';') || !text.includes('read')) return text;
  let quoted;
  return text.replace(PRINT_READ_FORMAT, (word, format, at) => {
    const tail = format.slice(format.lastIndexOf(';') + 1);
    const read = /\bread\b/.exec(tail);
    if (tail === format || !read || !/^(?:[ A-Za-z.,:!?-]|\\n)*$/.test(tail.slice(read.index + 4))) return word;
    const open = at + word.indexOf("'");
    quoted ??= quoteAt(uncommented(text));
    return quoted(open + 1) === open ? word + ';' : word;
  });
}
const TAKER_ARG = { read: new Set(['-d', '-i', '-n', '-N', '-p', '-t', '-u']), mapfile: new Set(['-d', '-n', '-O', '-s', '-u', '-C', '-c']) };
TAKER_ARG.readarray = TAKER_ARG.mapfile;
const takenName = (t) => /[$`]/.test(t) || SEAT_VAR.test(unquote(t).split(/[<>[]/)[0]);
function nameTakers(seg) {
  const w = seg.match(WORD) ?? [];
  for (let i = 0; i < w.length; i++) {
    const name = cmdName(w[i]);
    if (TAKER_ARG[name]) {
      for (let j = i + 1; j < w.length && j <= i + 64 && !/^\d*[<>]/.test(w[j]); j++) { // a 64-word window: linear
        if (w[j] === '-a') { if (w[j + 1] && takenName(w[++j])) return true; continue; }
        if (TAKER_ARG[name].has(w[j])) { j++; continue; }
        if (w[j].startsWith('-')) continue;
        if (takenName(w[j])) return true;
      }
    } else if (name === 'printf') {
      const v = w[i + 1] === '-v' ? w[i + 2] : /^-v./.test(w[i + 1] ?? '') ? w[i + 1].slice(2) : null;
      if (v && takenName(v)) return true;
    } else if (name === 'getopts' && w[i + 2] && takenName(w[i + 2])) return true;
  }
  return false;
}
// #4758: text handed to gh, or written to a note, changes no variable. For the seat-variable rule alone: the shared
// stripping drops every quoted argument of its commands, a quoted file path too, which the rules about secrets must see.
// PR 197 reviews: gh and cat can be redefined, and a shell works words out before it looks a command up, in too many
// ways to list. So this is an allow list over the command as typed in the tool call (never a script file's text, which
// what ran before it reaches): only its first call, after at most a cd to a plain path (shell state does not carry from
// one tool call to the next, so that call is the program itself), with nothing in it that a shell expands.
// A heredoc is such text only when its header, the command's first line, is one of two whole forms (a pipe, another
// command or anything the shell fills in is neither): gh reading its body from stdin, or cat writing a .md or .txt
// file. Each pattern repeats only over words split by blanks, so it is linear
const GH_BODY_LINE = /^[ \t]*(?:cd[ \t]+[\w./:~-]+[ \t]*&&[ \t]*)?gh[ \t]+(?:pr|issue)[ \t]+(?:create|edit|comment|review)((?:[ \t]+(?:\x22[^\x22\\$\x60]*\x22|\x27[^\x27]*\x27|[\w./:@=,#+-]+))*)[ \t]*<<-?[ \t]*([\x22\x27])\w+\2\r?$/;
const BODY_FROM_STDIN = /(?:^|[ \t])(?:(?:--body-file|-F)[ \t]+-|--body-file=-)(?=[ \t]|$)/;
const NOTE_LINE = /^[ \t]*(?:cd[ \t]+[\w./:~-]+[ \t]*&&[ \t]*)?cat[ \t]*<<-?[ \t]*([\x22\x27])\w+\1[ \t]*>>?[ \t]*[\w./:~-]+\.(?:md|txt)\r?$/;
// the word --% stops PowerShell's parsing for the rest of its line, however it is spelled (STOP_WORD): what opens after it opens nothing
const isTextDoc = (line) => NOTE_LINE.test(line) || (!STOP_WORD.test(line) && BODY_FROM_STDIN.test(GH_BODY_LINE.exec(line)?.[1] ?? ''));
// gh's body and title flags on the commands the shared list does not hold. The whole first pipeline must be plain words:
// PowerShell works out the words of every stage, one on a later line too, before it looks the first command up
const GH_CALL = /^\s*(?:cd[ \t]+[\w./:~-]+[ \t]*&&[ \t]*)?gh[ \t]+(?:pr[ \t]+edit|issue[ \t]+(?:create|comment|edit))(?=[ \t])/;
const GH_TEXT_FLAG = /^(?:--body|--title|-b|-t)$/;
// a plain word: bare characters neither shell expands (no #, which may open a comment), or one whole quoted string, alone
// or after --flag=, that both end in the same place (no curly quote) and run nothing of (in double quotes no $ or
// backtick, and no \ before the closing quote). Nothing else is glued to a quote: the shells do not split such words
// alike (PowerShell ends 'a'b after the a, and in :a'b c' the quote opens nothing, so the next one does), and what then
// seems quoted runs
const PLAIN_WORD = /(?:[\w./:@=,+~-]+|(?:--[A-Za-z][\w-]*=)?(?:\x27[^\x27\u2018-\u201f]*\x27|\x22(?:[^\x22\x24\x60\u2018-\u201f]*[^\x22\x24\x60\\\u2018-\u201f])?\x22))(?=[ \t\r\n;&|]|$)/y;
const WHOLE_QUOTED = /^(?:\x22[^\x22]*\x22|\x27[^\x27]*\x27)$/;
const FD_COPY = /\d>&\d(?![^ \t\r\n;&|])/y;
// where the first pipeline ends: the end, ; && ||, or a line end with no | opening the next line that is more than blanks
// and comments. A comment runs to its line's end, so the pieces of the lookahead split one way only
const PIPELINE_END = /$|;|&&|\|\||\r?\n(?!(?:\s|#[^\n]*(?![^\n]))*\|)/y;
const OPEN_PIPE = /[ \t]*(?![^\r\n#])/y; // a | with its next command not on its line
// only a command that may hold such text is read for it
const MAY_HOLD_TEXT = /\bgh[ \t]+(?:pr|issue)[ \t]|\bcat[ \t]*<</; // cat > file <<W is already read by stripMessages
// the command with the first call's text taken out; as typed when that call holds none, or is not plain
function withoutCallText(command) {
  const opening = /^\s*([^\n]*)/.exec(command)[1];
  if (isTextDoc(opening)) {
    let later = false;
    return replaceHeredocs(command, (all, line, id) => {
      const first = !later && line.trimStart() === opening;
      later = true;
      return first ? `${line}\n${id}` : all;
    });
  }
  const head = GH_CALL.exec(command);
  if (!head) return command;
  const values = [];
  let i = head[0].length, flagged = false, piped = false;
  for (;;) {
    ARG_BLANKS.lastIndex = i;
    if (ARG_BLANKS.test(command)) i = ARG_BLANKS.lastIndex;
    PIPELINE_END.lastIndex = i;
    if (PIPELINE_END.test(command)) break;
    if (command[i] === '|') {
      OPEN_PIPE.lastIndex = ++i;
      if (OPEN_PIPE.test(command)) return command;
      piped = true;
      continue;
    }
    FD_COPY.lastIndex = i;
    if (FD_COPY.test(command)) { i = FD_COPY.lastIndex; continue; }
    PLAIN_WORD.lastIndex = i;
    const word = PLAIN_WORD.exec(command)?.[0];
    // not a plain word: something a shell may expand, a comment, or a quote with text glued to it. PowerShell carries a
    // line ending in a comma on to the next
    if (word === undefined || word.endsWith(',') || STOP_WORD.test(word)) return command;
    i += word.length;
    if (piped) continue;
    const eq = /^(?:--body|--title)=/.exec(word)?.[0].length ?? 0;
    const value = flagged ? word : eq ? word.slice(eq) : '';
    flagged = !flagged && GH_TEXT_FLAG.test(word);
    if (WHOLE_QUOTED.test(value)) values.push([i - value.length, i]);
  }
  let out = '', done = 0;
  for (const [from, to] of values) {
    out += command.slice(done, from) + '""';
    done = to;
  }
  return out + command.slice(done);
}
const seatText = (command) => stripMessages(MAY_HOLD_TEXT.test(command) ? withoutCallText(command) : command);
// #4949: python, node, deno, bun, ruby or perl reading its script from a quoted heredoc: options that leave stdin the
// script, and after a lone - the script's arguments. An argument is plain text, a quoted string on that line or a $name:
// nothing that could comment out, escape or enclose the << after it
const PLAIN_ARG = String.raw`(?:(?:[A-Za-z0-9_./:=,@%+~-]|\$(?=[A-Za-z_]))+|\x27[^\x27\n]*\x27|\x22(?:[^\x22$\x60\x5c\n]|\$(?=[A-Za-z_]))*\x22)`;
const PYTHON_SCRIPT = String.raw`(?:python3?|py(?:[ \t]+-3)?)(?:\.exe)?(?:[ \t]+-[IuBEsSOqbP]+)*`;
const OTHER_SCRIPT = String.raw`node(?:\.exe)?(?:[ \t]+--input-type=\w+)?|(?:deno|bun|ruby|perl)(?:\.exe)?`;
const SCRIPT_CALL = String.raw`(?:${PYTHON_SCRIPT}|${OTHER_SCRIPT})(?:[ \t]+-(?=[ \t<])(?:[ \t]+${PLAIN_ARG})*)?`;
// The word read in such a script's text is not the shell's builtin: a child process cannot set its parent's variables.
// So the taker walk (read, mapfile, printf -v, getopts) skips that body, and only that: every other rule still reads it.
// The header must be the command's first line, after at most a cd to a literal path: anything else before it could give
// the interpreter's name to a function or an alias, or hold the line inside a string
const LITERAL_PATH = String.raw`(?:[A-Za-z0-9_./:=,@%+~-]+|\x27[^\x27\n]*\x27|\x22[^\x22$\x60\x5c\n]*\x22)`;
const BODY_HEADER = new RegExp(String.raw`^[ \t]*(?:cd[ \t]+${LITERAL_PATH}[ \t]*&&[ \t]*)?${SCRIPT_CALL}[ \t]*<<-?[ \t]*([\x22\x27])(\w+)\1[ \t]*$`);
const BODY_HEADER_ANY = new RegExp(BODY_HEADER.source.replace(String.raw`([\x22\x27])(\w+)\1`, String.raw`([\x22\x27]?)(\w+)\1`));
// #6375: for the fresh-environment and git readers (not #4949's taker walk, whose test pins true && python3 as read), a few
// commands joined by && that can rename nothing (cd, pwd, ls, git, echo, true, date) with literal words may stand before the
// header (cd x && git branch --show-current && python3 - <<'E')
const HEADER_LEAD = String.raw`(?:(?:cd|pwd|ls|git|echo|true|date)(?:[ \t]+${LITERAL_PATH})*[ \t]*&&[ \t]*)*`;
const BODY_HEADER_LED = new RegExp(String.raw`^[ \t]*${HEADER_LEAD}${SCRIPT_CALL}[ \t]*<<-?[ \t]*([\x22\x27])(\w+)\1[ \t]*$`);
// the body of such a heredoc and the command without it, or null. unquoted (#6375): an unquoted delimiter counts too when the body
// holds no $( or backtick, so the shell runs nothing of it. led: the header may follow HEADER_LEAD
function scriptBody(command, unquoted = false, led = false) {
  const nl = command.indexOf('\n');
  const header = nl < 0 ? null : (led ? BODY_HEADER_LED : unquoted ? BODY_HEADER_ANY : BODY_HEADER).exec(command.slice(0, nl));
  if (!header) return null;
  for (let at = nl + 1, end; at < command.length; at = end + 1) {
    end = command.indexOf('\n', at);
    if (end < 0) end = command.length;
    // ended as early as any shell could end it (Git Bash drops carriage returns, bash NUL bytes): what follows is shell
    if (command.slice(at, end).replace(/[\r\0]/g, '').trim() === header[2]) {
      const body = command.slice(nl + 1, at);
      if (!header[1] && /\$\(|\x60/.test(body)) return null;
      return { body, outside: command.slice(0, nl + 1) + command.slice(at), header: header[0] };
    }
  }
  return null; // no closing line: nothing is skipped
}
// #6914: in a heredoc with a quoted delimiter the shell expands nothing, so a backtick in it is no command substitution. A python
// script read from one is judged with its backticks as blanks (a backtick pair in a string read as a command refused the card's
// markdown edit), only when the strictly bounded text allows it: the command's first line is python reading the heredoc and ends
// at the delimiter (nothing piped or substituted), and nothing in the body, strings included, names a way to start a process or
// reach one (an import, eval, a dunder or any non-ASCII character: python reads a fullwidth exec as exec). ruby and perl run
// backticks as shell; node is read as main reads it (the lead's N2 ruling on #6375: JS reaches Function by too many spellings for
// a word list to hold). Every other rule reads the body as before. One pass of each regex
const INERT_INTERPRETER = /^[ \t]*(?:python3?|py)(?:\.exe)?(?=[ \t])/;
const PYTHON_REACH = /__|[^\x00-\x7F]|\b(?:import|exec|eval|compile|getattr|setattr|delattr|vars|globals|locals|breakpoint|help)\b/;
function inertScript(command) {
  if (!command.includes('\x60')) return command;
  const nl = command.indexOf('\n');
  if (nl < 0) return command;
  const line = command.slice(0, nl);
  const header = BODY_HEADER.exec(line), who = INERT_INTERPRETER.exec(line);
  if (!header || !who) return command;
  for (let at = nl + 1, end; at < command.length; at = end + 1) {
    end = command.indexOf('\n', at);
    if (end < 0) end = command.length;
    if (command.slice(at, end).replace(/[\r\0]/g, '').trim() !== header[2]) continue;
    const body = command.slice(nl + 1, at);
    if (PYTHON_REACH.test(body)) return command;
    return command.slice(0, nl + 1) + body.replaceAll('\x60', ' ') + command.slice(at);
  }
  return command; // no closing line: nothing is read otherwise
}
const withoutScriptBody = (command) => scriptBody(command)?.outside ?? command;
// #5161: a builtin that sets or removes variables, given a seat variable with quotes or a backslash in it (export "CB_ROLE=x",
// export -n "CB_ROLE", unset 'CB_AGENT', setx "CB_ROLE" x, declare -n r="CB_ROLE"): the shell takes them off. The quoted text is blanked
// in the reading above, so the words are read with theirs off here, one command at a time (an unescaped ; & | or newline ends
// one; a backslash makes the next character part of its word, a double-quoted string runs to its own unescaped quote). In each
// command: any word that unquotes to one of the builtins (a folder and .exe allowed), or a variable or substitution where the
// command starts ($e "CB_ROLE=x" after e=export), and then a word that names a seat variable, with a value (NAME=, NAME+=), by
// itself, or as the target of a name reference (r=NAME). Nothing is assumed about what stands before the builtin. One pass: linear
const QUOTED_SET_TOKEN = /[\u0003\u0004\u0005]|[;&|\n]+|(?:[^\s"';&|(){}!\\\u0003-\u0005]|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+/g;
const QUOTED_SET_NAME = /^(?:export|declare|typeset|readonly|local|unset|env|setx|let)$/;
const QUOTED_PREFIX = /^(?:if|then|else|elif|do|while|until|time|sudo|command|builtin|nohup|[A-Za-z_]\w*\+?=.*)$/i;
const SEAT_WORD_SET = /^CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)(?:\[[^\]]*\])?(?:[-+*\/%&|^]|<<|>>)?=/i;
const SEAT_WORD_NAME = /^CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)$/i;
const SEAT_WORD_REF = /^[A-Za-z_]\w*\+?=CB_(?:ROLE|AGENT|CAPS|OPENCODE2_ACTIVE)$/i;
const COMMAND_RESERVED = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time']);
function flattenSubstitutions(raw, ps = false) {
  if (!/[$`<>]/.test(raw)) return { out: raw, open: false };
  // A separator inside a substitution ends no command of the line: blanked, so the walk below resets only at depth zero. The
  // levels are a stack of their own closers: $( ( <( >( close at ), ${ { at }, a backtick at the next backtick, a double quote at its
  // own quote; a closer pops only its own kind (a stray ) or } inside another level is text). A case arm's ) closes nothing (a
  // level counts the cases open inside it: case and esac count only where a command starts), a # that starts a word (after a blank,
  // ; & | or a paren, not after a brace: ${#x}) ends the level's line, and an escaped character is skipped. A quoted string inside a
  // level stays one word, without its quotes: its blanks and separators become a mark the token walk does not split on. A backtick
  // that ends a line opens no level in PowerShell only (its continuation); in bash it opens one. open: a level is still open at
  // the end, so the caller judges the raw text too. One pass over the characters, one stack: linear
  const MARK = '\u0001', OPEN = '\u0003', CLOSE = '\u0004', SEP = '\u0005';
  const lastTick = raw.lastIndexOf('`');
  const continuation = (i) => ps && (raw[i + 1] === undefined || raw[i + 1] === '\n' || raw[i + 1] === '\r');
  const stack = [];
  const top = () => stack[stack.length - 1];
  const inCode = () => stack.some((l) => l.close !== '"');
  const parts = [];
  const emit = (x) => parts.push(x);
  // A level inside a double-quoted word makes the quotes around it no quotes: its words are tokens of their own (export "$(echo
  // CB_ROLE=lead)"). The opening quote already written is blanked, and the closing one is dropped
  const dissolve = (q) => {
    if (q.at >= 0) parts[q.at] = ' ';
    q.at = -1;
    q.dissolved = true;
  };
  let cases = 0;
  const word = (i, w) => raw.startsWith(w, i) && !/[\w.-]/.test(raw[i - 1] ?? ' ') && !/[\w-]/.test(raw[i + w.length] ?? ' ');
  // esac ends a case only where a command starts (an esac word inside an arm, echo esac, is an argument): after a blank run that
  // follows ; & | ( { ! a newline, or a reserved word that is followed by a command. case itself counts at any word start: a false
  // count only leaves the level open, and an open level at the end judges the raw text too
  const atCommandStart = (i) => {
    let k = i - 1;
    while (k >= 0 && (raw[k] === ' ' || raw[k] === '\t')) k--;
    if (k < 0 || ';&|({!\n'.includes(raw[k])) return true;
    const e = k;
    while (k >= 0 && /[a-z]/.test(raw[k])) k--;
    return COMMAND_RESERVED.has(raw.slice(k + 1, e + 1)) && (k < 0 || !/[\w.-]/.test(raw[k]));
  };
  const literal = (c) => (/[\s;&|]/.test(c) ? MARK : c);
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i], t = top(), code = inCode();
    if (c === '\\') {
      emit(raw.slice(i, i + 2));
      i++;
    } else if (t?.close === '"') {
      // inside double quotes: only a substitution, a backtick or the closing quote matter
      if (c === '"') {
        const q = stack.pop();
        emit(code || q.dissolved ? '' : c);
      } else if (c === '$' && (raw[i + 1] === '(' || raw[i + 1] === '{')) {
        dissolve(t);
        stack.push({ close: raw[i + 1] === '(' ? ')' : '}', cases });
        emit('$ ' + OPEN);
        i++;
      } else if (c === '`' && i < lastTick && !continuation(i)) {
        dissolve(t);
        stack.push({ close: '`', cases });
        emit('` ' + OPEN);
      } else emit(code ? literal(c) : c);
    } else if (c === "'") {
      const end = raw.indexOf("'", i + 1), stop = end < 0 ? raw.length : end;
      if (code) emit(Array.from(raw.slice(i + 1, stop), literal).join(''));
      else emit(raw.slice(i, Math.min(stop + 1, raw.length)));
      i = Math.min(stop, raw.length - 1);
    } else if (c === '"') {
      stack.push({ close: '"', cases, at: code ? -1 : parts.length });
      emit(code ? '' : c);
    } else if (c === '$' && (raw[i + 1] === '(' || raw[i + 1] === '{')) {
      stack.push({ close: raw[i + 1] === '(' ? ')' : '}', cases });
      emit('$ ' + OPEN);
      i++;
    } else if ((c === '<' || c === '>') && raw[i + 1] === '(') {
      stack.push({ close: ')', cases });
      emit(c + ' ' + OPEN);
      i++;
    } else if (c === '`' && t?.close === '`') {
      stack.pop();
      emit(' `' + CLOSE);
    } else if (c === '`' && i < lastTick && !continuation(i)) {
      stack.push({ close: '`', cases });
      emit('` ' + OPEN);
    } else if (code && c === '#' && (/[\s;&|(]/.test(raw[i - 1] ?? ' '))) {
      // a comment: to the end of the line, blanked
      const nl = raw.indexOf('\n', i), stop = nl < 0 ? raw.length : nl;
      emit(' '.repeat(stop - i));
      i = stop - 1;
    } else if (code && c === '(') {
      stack.push({ close: ')', cases });
      emit(c + OPEN);
    } else if (code && c === '{') {
      stack.push({ close: '}', cases });
      emit(c + OPEN);
    } else if (code && (c === ')' || c === '}')) {
      // a case arm's ) closes nothing; a closer of another kind is text
      if (t.close === c && !(c === ')' && cases > t.cases)) {
        stack.pop();
        emit(' ' + CLOSE);
      } else emit(' ');
    } else if (code && c === 'c' && word(i, 'case')) {
      cases++;
      emit(c);
    } else if (code && c === 'e' && word(i, 'esac') && atCommandStart(i)) {
      if (cases > 0) cases--;
      emit(c);
    } else emit(code && /[;&|\n]/.test(c) ? SEP : c);
  }
  return { out: parts.join(''), open: stack.length > 0 };
}
function quotedSeatSet(raw, ps = false) {
  if (!/"|'|\\|\$/.test(raw) || !/export|declare|typeset|readonly|local|unset|env|setx|let|\$|`/i.test(raw)) return false;
  // (the walk only ever refuses a word that names a seat variable, with its quotes and backslashes off: a command with no such name is not
  // walked, so a big quoted note of open substitutions costs what it cost before the quoted reading, PR 329 batch finding)
  if (!/cb_(?:role|agent|caps|opencode2_active)/i.test(raw.replace(/["'\\]/g, ''))) return false;
  const { out, open } = flattenSubstitutions(raw, ps);
  // a level still open at the end: the text is judged as it stands too (fail closed)
  return quotedSeatWalk(out) || (open && quotedSeatWalk(raw));
}
// -p only prints for declare and typeset (export -p and readonly -p still set: refused)
const SET_PRINTS = new Set(['declare', 'typeset']);
function quotedSeatWalk(text) {
  // seen: a set word came earlier in this command. The levels (marks from flattenSubstitutions) are commands of their own that also
  // feed the word they stand in: at a level's opening and at each of its separators the state is the outer command's again, so a
  // set word inside a level does not reach the words after its separator, while an outer export still reaches a seat name inside
  let seen = false, atCommand = true, builtin = '';
  const outer = [];
  for (const word of text.match(QUOTED_SET_TOKEN) ?? []) {
    if (word === '\u0003') {
      outer.push({ seen, atCommand });
      atCommand = true;
      continue;
    }
    if (word === '\u0004') {
      const o = outer.pop();
      if (o) ({ seen, atCommand } = o);
      continue;
    }
    if (word === '\u0005') {
      seen = outer.at(-1)?.seen ?? false;
      atCommand = true;
      continue;
    }
    if (/^[;&|\n]/.test(word)) {
      seen = false;
      atCommand = true;
      continue;
    }
    const bare = word.replace(/["'\\]/g, '');
    // declare -p, export -p and the like only print
    if (seen && SET_PRINTS.has(builtin) && bare === '-p') {
      seen = false;
      continue;
    }
    if (seen && (SEAT_WORD_SET.test(bare) || SEAT_WORD_NAME.test(bare) || SEAT_WORD_REF.test(bare))) return true;
    const program = bare.split('/').pop().toLowerCase().replace(/\.exe$/, '');
    if (QUOTED_SET_NAME.test(program)) {
      seen = true;
      builtin = program;
    }
    if (atCommand) {
      // a prefix keeps the command position; the first other word is the command, and a variable or substitution there may be a builtin
      if (QUOTED_PREFIX.test(bare)) continue;
      if (/^[$`]/.test(bare)) seen = true;
      atCommand = false;
    }
  }
  return false;
}
// #7107: a single-quoted value is one word on one line, and a line end inside it made the next line a statement of its own
// (M=' $X<nl>read'; echo "$M" read as `read "$M"`). Here such a value's line ends become blanks, so the taker walk reads it like its
// one-line twin, but only where the scan and the shell cannot pair quotes differently and no word can run the value: every quote
// pairs, nothing outside the quoted values holds a comment, a backslash, a backtick, $( ), $' or $", a here-document or string, or a
// parenthesis, and every command word is one of TAKER_PLAIN (a runner, eval and sh -c among the others, keeps the old reading, as does
// a lone quote in a comment (#4777)). One pass
const TAKER_PLAIN = new Set(['echo', 'printf', 'cb', 'gh', 'git', 'tail', 'head', 'cat', 'tee', 'wc', 'grep', 'export', 'declare', 'local', 'readonly', 'cd', 'true',
  'read', 'mapfile', 'readarray', 'getopts']);
function oneLineSingles(text) {
  if (!text.includes("'") || !text.includes('\n')) return text;
  let out = '', outside = '', from = 0, joined = false;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const j = text.indexOf(c, i + 1);
      if (j < 0) return text;
      const inner = text.slice(i + 1, j);
      if (c === '"' && /["'`\\]|\$[('"]/.test(inner)) return text;
      if (c === "'" && inner.includes('\n')) {
        out += text.slice(from, i) + c + inner.replace(/\r?\n/g, ' ') + c;
        from = j + 1;
        joined = true;
      }
      outside += '\u0001';
      i = j + 1;
      continue;
    }
    if (c === '#' || c === '\\' || c === '`' || c === '(' || c === ')' || (c === '$' && /['"(]/.test(text[i + 1] ?? '')) || (c === '<' && text[i + 1] === '<')) return text;
    outside += c;
    i++;
  }
  if (!joined) return text;
  for (const statement of outside.split(/[;&|\n]+/)) {
    const words = statement.split(/[ \t\r]+/).filter(Boolean);
    let k = 0;
    while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k])) k++;
    if (k < words.length && !TAKER_PLAIN.has(words[k])) return text;
  }
  return out + text.slice(from);
}
// takerText: what the taker walk reads (#4949). typed: the command is the tool call's own, not a script file's text (#4758)
function seatVarChangeOne(command, takerText, typed = true, ps = false) {
  const raw = (typed ? seatText : (text) => stripMessages(text))(String(command ?? ''));
  const t = SEAT_RUNS_CODE.test(raw) ? raw : blankQuoted(raw);
  if (quotedSeatSet(raw, ps)) return SEAT_VARS_CHANGE;
  if (SEAT_VAR_SET.test(t) || SEAT_VAR_FOR.test(t) || ENV_CLEARS.test(t) || seatVarArray(t) || seatVarExpansion(raw)) return SEAT_VARS_CHANGE;
  if (NAME_ASSIGNER.test(raw) && (hiddenNameref(raw) || assignsThrough(raw))) return SEAT_VARS_CHANGE;
  for (const seg of /cb_|unset/i.test(t) ? t.match(SEGMENTS) ?? [] : []) {
    const r = SEAT_VAR_REMOVER.exec(seg);
    if (r && SEAT_VAR_NAMED.test(seg.slice(r.index))) return SEAT_VARS_CHANGE;
    const u = UNSET.exec(seg);
    if (u && HIDDEN_NAME.test(seg.slice(u.index + u[0].length))) return SEAT_VARS_CHANGE;
  }
  // the word walks run only where their command names appear (a cheap test first keeps big commands fast)
  if (envCleared(raw)) return SEAT_VARS_CHANGE;
  const takers = oneLineSingles(takerText === command ? raw : stripMessages(takerText));
  // #4952: and cut quote-aware too, as a quoted ; | & in an earlier value (x="a;b" read "$n") cuts the plain split inside its string
  const flat = !typed && bashOnly ? flatTakerText(takers) : takers;
  for (const seg of [...(flat.match(SEGMENTS) ?? []), ...(TAKER_WORD.test(takers) ? quotedSegments(takers) : [])]) {
    if (TAKER_WORD.test(seg) && scriptPart(nameTakers, seg)) return SEAT_VARS_CHANGE;
  }
  // the Env: drive and .NET take the name as text: judged unblanked (Remove-Item ("Env:" + $n), Env:CB_*)
  for (const seg of /env:|setenvironmentvariable/i.test(raw) ? raw.match(SEGMENTS) ?? [] : []) {
    if (ENV_DRIVE_WRITER.test(seg)) {
      for (const m of seg.matchAll(ENV_DRIVE)) {
        const name = m[1].replace(/["')]+$/, '');
        if (!/^[A-Za-z_]\w*$/.test(name) || SEAT_VAR.test(name)) return SEAT_VARS_CHANGE;
      }
    }
    for (const m of seg.matchAll(SET_ENV_CALL)) if (!m[2] || SEAT_VAR.test(m[2])) return SEAT_VARS_CHANGE;
  }
  return null;
}
// #4669 (R3-I2 and the PR 96 residual list): a process started with a fresh environment carries neither seat variable, so
// it runs outside the seat. Judged in command position: another user (sudo, doas, su, runuser, pkexec, runas, psexec); ssh
// or mosh to this machine (loopback, a name in `hosts`, or a host the guard cannot read); a scheduler (systemd-run, at,
// batch, crontab, launchctl submit|load|bootstrap|start|kickstart|asuser, schtasks /create|/run|/change,
// Register-/Start-/Set-ScheduledTask); wsl; explorer opening a script; tmux, screen and herdr commands that start a pane
// or type into one (the server's env, not the seat's). Their read-only forms pass (sudo --version, crontab -l, tmux ls,
// herdr pane read, wsl -l, schtasks /query). Anywhere: WMI's Win32_Process Create and wmic process call create. In code
// an interpreter runs: a child given an env of its own (env: {} or env= without process.env or os.environ, clearEnv,
// unsetenv_others, os.exec*e and os.spawn*e), a delete or pop of a name the guard cannot read, EnvironmentVariables.Clear().
const FRESH_WRAP = new Set(['nohup', 'time', 'nice', 'command', 'builtin', 'exec', 'xargs', 'setsid', 'stdbuf', 'ionice', 'taskset', 'chrt', 'then', 'do', 'else', 'if', 'while',
  'until', '!', '{', 'call', 'start', 'start-process', 'saps', 'busybox', 'coproc']);
// a cheap first test: a segment that names none of the launchers is not walked word by word
const FRESH_NAME = /sudo|doas|su\b|runuser|pkexec|runas|psexec|ssh|mosh|systemd-run|\bat\b|batch|crontab|launchctl|wsl|schtasks|scheduled|explorer|tmux|screen|herdr/i;
const OTHER_USER = new Set(['sudo', 'doas', 'su', 'runuser', 'pkexec', 'runas', 'psexec', 'psexec64']);
const LOCAL_HOST = /^(?:localhost|[\w.-]*\.localhost|127(?:\.\d{1,3}){3}|::1|\[::1\]|0|0\.0\.0\.0|::|ip6-localhost)$/i;
const SSH_ARG = new Set(['-b', '-B', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
const TMUX_SAFE = new Set(['ls', 'list-sessions', 'list-windows', 'lsw', 'list-panes', 'lsp', 'list-clients', 'lsc', 'list-buffers', 'lsb', 'list-keys', 'lsk',
  'list-commands', 'lscm', 'has-session', 'has', 'display-message', 'display', 'capture-pane', 'capturep', 'show-options', 'show', 'show-window-options', 'showw',
  'show-environment', 'showenv', 'info', 'server-info', 'kill-session', 'kill-window', 'kill-pane', 'kill-server', 'select-pane', 'selectp', 'select-window',
  'selectw', 'resize-pane', 'resizep', 'rename-session', 'rename', 'rename-window', 'renamew', 'detach-client', 'detach', '-V']);
const HERDR_RUNS = new Set(['run', 'send', 'send-keys', 'send-text', 'type', 'paste', 'start', 'create', 'new', 'exec', 'prompt', 'spawn', 'split', 'respawn', 'keys']);
// the {env} shorthand, anywhere in an option object ({stdio: 'inherit', env}); the lookbehind runs only after "env"
const ENV_SHORTHAND = /(?:spawn|exec|fork|Command)\w*[\s\S]{0,400}?env(?<=[{,]\s*env)\s*(?=[,}])/;
const ENV_SET = /(?<![\w.])env\s*=(?!=)/g;
const ENV_COPY = /\s*(?:\{\s*\.\.\.\s*)?process\.env\b(?!\s*[.[])/y;
// every "env =" in the code is a copy of process.env, so the shorthand hands the child that copy
const envIsCopy = (code) => {
  const sets = [...code.matchAll(ENV_SET)];
  return sets.length > 0 && sets.every((m) => { ENV_COPY.lastIndex = m.index + m[0].length; return ENV_COPY.test(code); });
};
const FRESH_CODE = [
  /(?:spawn|exec|fork|Command)\w*[\s\S]{0,400}?\benv\s*:(?!\s*process\.env\b|\s*\{\s*\.\.\.\s*process\.env\b)/,
  /(?:subprocess|Popen|create_subprocess)[\s\S]{0,400}?\benv\s*=(?!=|\s*os\.environ\b|\s*dict\(\s*os\.environ\b|\s*\{\s*\*\*\s*os\.environ\b)/,
  /\bclearEnv\s*:\s*true/, /\bunsetenv_others\b/, /\.Environment(?:Variables)?\.Clear\s*\(/i,
  /delete\s+process\.env\s*\[(?!\s*['"][A-Za-z_]\w*['"]\s*\])/, /del\s+os\.environ\s*\[(?!\s*['"][A-Za-z_]\w*['"]\s*\])/,
  /environ\.pop\(\s*(?!['"][A-Za-z_]\w*['"]\s*[,)])/, /unsetenv\(\s*(?!['"][A-Za-z_]\w*['"]\s*\))/,
];
const OS_EXEC_E = /os\.(?:exec|spawn)\w*e\s*\(/;
// URL's IPv4 parser accepts the short, octal, hex and integer forms the OS resolver accepts.
const hostName = (h) => String(h).toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
// (an IPv6 address needs brackets there, and has no %zone)
const hostAddress = (h) => {
  const bare = h.split('%')[0];
  try { return new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}`).hostname; } catch { return h; }
};
// an IPv4 loopback or zero address written as IPv6, as URL normalizes it
const MAPPED_LOCAL = /^::ffff:(?:7f[0-9a-f]{2}|0):[0-9a-f]{1,4}$/;
// the host in an ssh destination: [ssh://][user@]host[:port], the user ending at the last @ (as OpenSSH splits it)
const sshHost = (word) => {
  const uri = /^ssh:\/\//i.test(word);
  const h = word.replace(/^ssh:\/\//i, '').replace(/^.*@/s, '');
  if (!uri) return h;
  const authority = h.split('/')[0];
  return authority.startsWith('[') ? authority.replace(/\]:\d*$/, ']') : authority.replace(/^([^:]*):\d*$/, '$1');
};
// ssh -o Key=value: HostName replaces the destination, and ProxyCommand may tunnel back to this machine's sshd
const sshOptionLocal = (option, hosts) => {
  // OpenSSH drops quotes wherever they stand in an option; a host name is its value's first word
  const m = /^\s*([A-Za-z]+)(?:\s*=\s*|\s+)([\s\S]*)$/.exec(option.replace(/["']/g, ''));
  const key = m?.[1].toLowerCase();
  if (key === 'hostname') {
    const host = m[2].trim().split(/\s+/)[0];
    return host !== '%h' && (/[$`]/.test(host) || localHost(sshHost(host), hosts));
  }
  if (key !== 'proxycommand') return false;
  return m[2].split(/[\s;&|'"]+/).some((w) => w && !/^(?:-|\d+$)/.test(w) && localHost(sshHost(w).replace(/^([^:]*):\d+$/, '$1'), hosts));
};
const localHost = (h, hosts) => {
  const n = hostName(h), address = hostName(hostAddress(n));
  return LOCAL_HOST.test(n) || LOCAL_HOST.test(address) || MAPPED_LOCAL.test(address) || /^127\./.test(address) || hosts.some((v) => {
    if (typeof v !== 'string' || !v) return false;
    const own = hostName(v), short = own.split('.')[0];
    return own === n || hostName(hostAddress(own)) === address ||
      (!/^[\d.:]+$/.test(own) && (n === short || n.startsWith(short + '.')));
  });
};
// No DNS/network requests in a hook: the shims provide the hostname and all interface addresses.
export const localHosts = (name, interfaces) => [name, ...Object.values(interfaces).flatMap((items) => (items ?? []).map((item) => item.address))];
// herdr's global options that take a value (herdr --machine <m> pane run ...): skipped before its subcommand is read
const HERDR_OPT_ARG = new Set(['--machine', '-m', '--session', '--remote', '--remote-keybindings']);
// N1 / #4707 R2-1: the lead keeps herdr prompt/send-keys. A variable SSH host must resolve to the deploy script's
// default target; an arbitrary inherited variable is no exemption. Only VPS is supplied by the shims.
const LEAD_HERDR = new Set(['agent prompt', 'pane send-keys']);
const LEAD_SSH_HOST = /^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)$/;
const OWN_HOST_VAR = /^\$\{?(?:HOSTNAME|HOST|COMPUTERNAME)\}?$/i;
const DEPLOY_TARGET = 'vps2'; // deploy/copy-to-vps.sh's default; pinned to that file by the tests
function freshLaunch(name, a, hosts, role, vars) {
  const only = (ok) => a.length > 0 && a.every((x) => ok.test(x));
  if (OTHER_USER.has(name)) return only(/^(?:--version|-V|-h|--help|-l|--list|-k|-K)$/) ? null : name;
  if (name === 'ssh' || name === 'mosh') {
    let destination = null;
    for (let i = 0; i < a.length; i++) {
      const option = /^-[46AaCfGgKkMNnqsTtVvXxYy]*o(.*)$/s.exec(a[i]);
      if (option) {
        const value = option[1] || (a[++i] ?? '');
        if (sshOptionLocal(value, hosts)) return `${name} -o ${value.slice(0, 60)}`;
        continue;
      }
      if (SSH_ARG.has(a[i])) { i++; continue; }
      if (a[i].startsWith('-')) continue;
      if (destination !== null) break; // the remote command: ssh still reads options between the host and it
      destination = a[i];
    }
    if (destination === null) return null;
    let host = sshHost(unquote(destination));
    if (can(role, 'lead') && name === 'ssh' && LEAD_SSH_HOST.test(host) && !OWN_HOST_VAR.test(host)) {
      const key = host.replace(/^\$\{?|\}$/g, '');
      host = vars.get(key);
      if (host !== DEPLOY_TARGET || localHost(host, hosts)) return `${name} variable host outside the deploy target`;
    }
    return /[$`]/.test(host) || !host || localHost(host, hosts) ? `${name} ${destination.slice(0, 60)}` : null;
  }
  if (name === 'wsl') return only(/^(?:-l|--list|-v|--verbose|--status|--version|--help|-q|--quiet|--shutdown|--update|--all|--running)$/) ? null : name;
  if (name === 'launchctl') return a.some((x) => /^(?:submit|load|bootstrap|start|kickstart|asuser)$/.test(x)) ? name : null;
  if (name === 'at') return a.length === 0 || !only(/^-[lrdc]$|^\d+$/) ? name : null;
  if (name === 'crontab') return a.some((x) => /^-[lr]$/.test(x)) ? null : name;
  if (name === 'systemd-run') return only(/^(?:--version|-h|--help)$/) ? null : name;
  if (name === 'batch') return name;
  if (name === 'schtasks') return a.some((x) => /^[/-](?:create|run|change)$/i.test(x)) ? name : null;
  if (/^(?:register|start|set)-scheduled(?:task|job)$/.test(name)) return name;
  if (name === 'explorer' && a.some((x) => /\.(?:bat|cmd|ps1|exe|com|lnk|vbs|js|hta|msi|sh|py)$/i.test(unquote(x)))) return name;
  // #5160: tmux has no --help of its own (-h on a subcommand is an option: split-window -h): only a bare -h, --help or -V reads the usage
  if (name === 'tmux' && only(/^(?:-h|--help|-V)$/)) return null;
  if (name === 'tmux') {
    let i = 0;
    while (i < a.length && a[i].startsWith('-') && a[i] !== '-V') i += /^-[LSfcT]$/.test(a[i]) ? 2 : 1;
    return a[i] !== undefined && TMUX_SAFE.has(a[i]) ? null : `tmux${a[i] ? ` ${a[i]}` : ''}`;
  }
  if (name === 'screen') return only(/^(?:-ls|-list|-v|--version|-h|--help)$/) ? null : name;
  if (name === 'herdr') {
    // PR 116 review I2: global options and their values first (herdr -m macbook pane run passed as "macbook pane")
    let i = 0;
    while (i < a.length && a[i].startsWith('-')) i += HERDR_OPT_ARG.has(a[i]) ? 2 : 1;
    const sub = a.slice(i).filter((x) => !x.startsWith('-')).slice(0, 2).map(unquote);
    if (can(role, 'lead') && LEAD_HERDR.has(sub.join(' '))) return null;
    // #5160: --help or -h after the subcommand's own words (at most two), and nothing else, prints a manual and starts nothing:
    // a third word is a target, any other flag may carry text
    // a redirect (2>&1, 2>/dev/null, > file) is not a word of the command; a lone > or 2> takes the next word as its file
    const rest = [];
    for (let k = i; k < a.length; k++) {
      if (/^(?:\d?>>?|&>>?)$/.test(a[k])) k++;
      else if (!/^(?:\d?>>?|&>>?)\S/.test(a[k])) rest.push(a[k]);
    }
    if (rest.some((x) => /^(?:--help|-h)$/.test(x)) && rest.filter((x) => x.startsWith('-')).every((x) => /^(?:--help|-h)$/.test(x)) && rest.length - rest.filter((x) => x.startsWith('-')).length <= 2) return null;
    return sub.some((x) => HERDR_RUNS.has(x)) ? `herdr ${sub.join(' ')}` : null;
  }
  return null;
}
// a short option that takes a value may close a run of flags that take none (-vs 9, -0n 1, -vS 'cmd')
const TIMEOUT_OPT_ARG = /^(?:-[fpv]*[sk]|--signal|--kill-after)$/;
// #6640: launchers that run the command after their options, each read by its own option rules (from each tool's source:
// rlwrap's and util-linux's getopt strings, proxychains' flag loop, the torsocks script). A short cluster is read letter by
// letter: flags take no value; the first value letter takes the rest of the cluster, or the next word when it ends the
// cluster; an optional value (opt) is only ever attached. Long options: longVal takes the next word unless written with =,
// longFlag none ('any': every --name, for tools that take a value only with =). exact: the tool reads whole words only (no
// clusters). proxy: proxychains reads the second character of at most two dash words (q quiet, f the next word is its file).
// Any other option may take a value, so the word after it is also read as the command (fail closed). pos: the launcher's own
// arguments before the command (chroot's new root)
const lset = (...names) => new Set(names);
const WRAP_SPECS = new Map([
  ['caffeinate', { flags: 'dimsu', vals: 'wt', opt: '', longVal: lset(), longFlag: lset(), pos: 0 }],
  ['firejail', { flags: '', vals: '', opt: '', longVal: lset(), longFlag: 'any', pos: 0 }],
  ['rlwrap', { flags: 'cEhiInNorRTUvWX', vals: 'bCDefFgHlMOPqsStwz', opt: 'aAdmp',
    longVal: lset('break-chars', 'command-name', 'extra-char-after-completion', 'file', 'history-format', 'forget-matching', 'history-filename',
      'logfile', 'multi-line-ext', 'only-cook', 'pre-given', 'quote-characters', 'histsize', 'substitute-prompt', 'set-terminal-name', 'wait-before-prompt', 'filter'),
    longFlag: lset('always-readline', 'ansi-colour-aware', 'ansi-color-aware', 'debug', 'multi-line', 'prompt-colour', 'prompt-color', 'case-insensitive',
      'complete-filenames', 'help', 'renice', 'no-children', 'no-warnings', 'one-shot', 'polling', 'remember', 'version', 'always-echo', 'test-terminal'),
    pos: 0 }],
  ['torsocks', { exact: true, flags: lset('-i', '-d', '-q', '-6', '--isolate', '--shell', '--debug', '--quiet', '--version', '--help'),
    vals: lset('-u', '-p', '-a', '-P', '--user', '--pass', '--address', '--port'), pos: 0 }],
  ['unshare', { flags: 'fhVmuinpCTUrc', vals: 'RwSGl', opt: '',
    longVal: lset('setuid', 'setgid', 'root', 'wd', 'propagation', 'setgroups', 'map-user', 'map-group', 'map-users', 'map-groups', 'load-interp', 'monotonic', 'boottime'),
    longFlag: lset('mount', 'uts', 'ipc', 'net', 'pid', 'user', 'cgroup', 'time', 'fork', 'map-root-user', 'map-current-user', 'map-auto', 'mount-proc',
      'mount-binfmt', 'kill-child', 'keep-caps', 'help', 'version'), pos: 0 }],
  ['chroot', { flags: '', vals: '', opt: '', longVal: lset('userspec', 'groups'), longFlag: lset('skip-chdir', 'help', 'version'), pos: 1 }],
  ['nsenter', { flags: 'ahVeFZ', vals: 'tSG', opt: 'muinpCUTrwW', longVal: lset('target', 'setuid', 'setgid'),
    longFlag: lset('all', 'mount', 'uts', 'ipc', 'net', 'pid', 'cgroup', 'user', 'time', 'root', 'wd', 'wdns', 'preserve-credentials', 'no-fork',
      'follow-context', 'user-parent', 'env', 'help', 'version'), pos: 0 }],
  ['valgrind', { flags: 'qvd', vals: '', opt: '', longVal: lset(), longFlag: 'any', pos: 0 }],
  ['proxychains', { proxy: true, pos: 0 }],
  ['proxychains4', { proxy: true, pos: 0 }],
]);
// how a launcher reads one option word: 'flag' (no value), 'value' (the next word is its value) or 'unknown'. dashes: the
// dash words read before this one (proxychains reads two at most: past them a dash word is the command, 'end')
function wrapOption(spec, o, dashes) {
  if (spec.proxy) {
    if (dashes >= 2) return 'end';
    return o[1] === 'q' ? 'flag' : o[1] === 'f' ? 'value' : 'unknown';
  }
  if (spec.exact) return spec.flags.has(o) ? 'flag' : spec.vals.has(o) ? 'value' : 'unknown';
  if (o.startsWith('--')) {
    const eq = o.indexOf('='), name = o.slice(2, eq < 0 ? undefined : eq);
    if (spec.longVal.has(name)) return eq < 0 ? 'value' : 'flag';
    return spec.longFlag === 'any' || spec.longFlag.has(name) ? 'flag' : 'unknown';
  }
  for (let k = 1; k < o.length; k++) {
    const c = o[k];
    if (spec.flags.includes(c)) continue;
    if (spec.opt.includes(c)) return 'flag'; // its value, if any, is the rest of the word
    if (spec.vals.includes(c)) return k === o.length - 1 ? 'value' : 'flag';
    return 'unknown';
  }
  return 'flag';
}
// for xargs alone: elsewhere the second letter can be the first one's value (stdbuf -oL)
const XARGS_OPT_ARG = /^-[0oprtx]*[adEIJLnPs]$/;
// #5131: env takes each long option by any prefix that is not another option's: --c, --ch ... --chdir; --s ... --split-string;
// --u ... --unset; --ignore-e ... --ignore-environment
const prefixes = (full, min) => Array.from({ length: full.length - min + 1 }, (_, k) => full.slice(0, min + k)).join('|');
const ENV_LONG_SPLIT = prefixes('--split-string', 3), ENV_LONG_UNSET = prefixes('--unset', 3), ENV_LONG_CHDIR = prefixes('--chdir', 3);
const ENV_LONG_IGNORE = new RegExp('^(?:' + prefixes('--ignore-environment', 10) + ')$');
const ENV_SPLIT_WORD = new RegExp('^(?:' + ENV_LONG_SPLIT + ')$'), ENV_SPLIT_EQ = new RegExp('^(?:' + ENV_LONG_SPLIT + ')=');
const ENV_UNSET_EQ = new RegExp('^(?:' + ENV_LONG_UNSET + ')(?:=|$)'), ENV_CHDIR_WORD = new RegExp('^(?:' + ENV_LONG_CHDIR + ')$');
const ENV_SPLIT = new RegExp('^(?:-[0iv]*S|(?:' + ENV_LONG_SPLIT + ')(?:=|$))');
const ENV_OPT_ARG = new RegExp('^(?:-[0iv]*[uC]|' + ENV_LONG_UNSET + '|' + ENV_LONG_CHDIR + ')$');
const FRESH_OPT_ARG = new Set(['-a', '--arg-file', '-d', '--delimiter', '--process-slot-var', '-I', '-J', '-L', '-n', '-P', '-s', '-E', '--eof', '--replace', '--max-args', '--max-procs', '--max-lines', '--max-chars']);
const SHELL_COMMENT = /"(?:\\.|[^"\\])*"|'[^']*'|\\.|(?:^|[ \t])#[^\n]*/gm;
// comments as spaces, so every later position still holds
const blankComments = (t) => t.replace(SHELL_COMMENT, (s) => /^[ \t]*#/.test(s) ? ' '.repeat(s.length) : s);
const sshValue = (key, value, inherited) => key === 'VPS' && value === '${VPS:-vps2}' ? (inherited || DEPLOY_TARGET) : value;
// set, but to something the guard cannot know: never the deploy target (and not "unset", which takes the script default)
const UNKNOWN_HOST = '$?';
const PLAIN_SET = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const DECLARES = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
const WRITES_NAMES = new Set(['read', 'mapfile', 'readarray', 'getopts', 'unset', 'for', 'select', 'let', 'printf']);
// a block or a function body may not run, may run again or runs apart: from its first word on, no assignment is certain
const OPENS_BLOCK = /^(?:if|while|until|for|select|case|function|\{)$|^\(|\(\)/;
// #4707 R2-1: the variable writes of a command, in order, each from the end of its statement. Only a statement that is
// nothing but assignments (after export and the like), run for certain in this shell, gives a value. A prefix
// (X=1 cmd) leaves the shell's variable as it was. Any other writer, a condition, a pipe or a subshell makes the name
// unknown; eval and source make every name unknown, and a nameref does so for the rest of the command. Linear.
// #7238: the value a for loop over literal words (for f in tests/*.sh) gives its name: one of those words. #7242: the words follow the mark
// (LOOP_WORD, then each word unquoted, each after \x01), so a word with no glob character is read like a named script
const LOOP_WORD = '\0loop';
const LOOP_READ_MAX = 33;
function varWrites(text) {
  const out = [];
  let nameref = false, compound = false, before = '';
  for (let at = 0; at < text.length;) {
    STATEMENT.lastIndex = at;
    STATEMENT.exec(text);
    const end = Math.max(STATEMENT.lastIndex, at);
    let next = end;
    while (next < text.length && ';&|\n'.includes(text[next])) next++;
    const after = text.slice(end, next);
    const statement = scriptPart(statementWrites, text.slice(at, end));
    // run only on a condition (&& || before it, or inside a block), or in a subshell (a pipe on either side, or sent to
    // the background)
    compound ||= statement.compound;
    nameref ||= statement.nameref;
    const unsure = compound || /&&|\|/.test(before) || /^(?:\|(?!\|)|&(?!&))/.test(after);
    for (const { key, value } of statement.writes) out.push({ at: end, key, value: nameref || (unsure && !(typeof value === 'string' && value.startsWith(LOOP_WORD))) ? undefined : value });
    before = after;
    at = Math.max(next, at + 1);
  }
  return out;
}
function statementWrites(text) {
  const words = text.match(ASSIGN_WORD) ?? [];
  const compound = words.some((word) => OPENS_BLOCK.test(word));
  let nameref = false;
  const writes = [];
  const set = (key, value) => writes.push({ key, value });
  let k = 0;
  if (DECLARES.has(words[0])) {
    for (k = 1; /^[-+]/.test(words[k] ?? ''); k++) {
      if (words[0] !== 'export' && words[0] !== 'readonly' && /n/.test(words[k])) { nameref = true; set('*'); }
    }
  }
  let first = k;
  while (PLAIN_SET.test(words[first] ?? '')) first++;
  if (first === words.length) {
    for (let i = k; i < words.length; i++) {
      const [, key, plus, value] = PLAIN_SET.exec(words[i]);
      set(key, plus ? undefined : unquote(value));
    }
  } else if (unquote(words[first] ?? '').replace(/^[({]+/, '') === 'for' && /^[A-Za-z_]\w*$/.test(words[first + 1] ?? '') && words[first + 2] === 'in'
    && words.slice(first + 3).every((word) => !/[$\x60]/.test(word.replace(/'[^']*'/g, '')))) {
    // (R1 on PR 723: once per loop, only the words that can be read, each once, and at most one more than the guard reads in all: a
    // thousand globs or repeats cost nothing per use of the name)
    const readable = new Set();
    for (let k = first + 3; k < words.length && readable.size <= LOOP_READ_MAX; k++) {
      const word = unquote(words[k]);
      if (!/[*?[{]/.test(word)) readable.add(word);
    }
    set(words[first + 1], [LOOP_WORD, ...readable].join('\x01'));
  } else {
    const printsInto = words.includes('-v');
    let writes = false;
    for (let i = first; i < words.length; i++) {
      const word = unquote(words[i]).replace(/^[({]+/, '');
      if (word === 'eval' || word === 'source' || (word === '.' && i === first)) set('*');
      if (writes || (WRITES_NAMES.has(word) && (word !== 'printf' || printsInto))) {
        writes = true;
        const name = /^[A-Za-z_]\w*/.exec(word);
        if (name) set(name[0]);
      }
      const assigned = /^[({]*([A-Za-z_]\w*)\+?=/.exec(words[i]);
      if (assigned) set(assigned[1]);
    }
  }
  return { writes, compound, nameref };
}
function applyWrite(vars, { key, value }) {
  if (key === '*') { // every name is unknown now: any but VPS is simply forgotten, and a forgotten name is no host
    vars.clear();
    vars.set('VPS', UNKNOWN_HOST);
  } else vars.set(key, value === undefined ? UNKNOWN_HOST : sshValue(key, value, vars.get(key)));
}
// #4741: what the walk below does not follow by itself, because the command string is one word, unquoted, behind
// another option, or glued from pieces: a shell's -c string, eval's and iex's arguments, what follows cmd /c or pwsh -c
// (any prefix of -Command or -CommandWithArgs, and -cwa), and rg's --pre program. Each is judged like a command line
const CODE_CARRIER = /sh|eval|iex|invoke-expression|cmd|\brg\b|\b(?:watch|script|flock)\b/i;
const SHELL_PIECE = /\$?'([^']*)'|\$?"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])|([^'"\\$]+|[\s\S])/g;
// a word as the shell hands it on: quotes gone, 's'"udo x" joined
const shellValue = (w) => w.replace(SHELL_PIECE, (_m, single, double, escaped, plain) => single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? escaped ?? plain);
const PS_COMMAND = (x) => /^(?:--?|\/)c/i.test(x) && ((f) => f === 'cwa' || '-commandwithargs'.startsWith(`-${f}`))(x.replace(/^(?:--?|\/)/, '').toLowerCase());
// -Verbose and -Debug, however far abbreviated
const PS_SWITCH = (f) => /^-(?:vb|db)$/i.test(f) || ['-verbose', '-debug'].some((s) => f.length > 1 && s.startsWith(f.toLowerCase()));
// #4789: where Windows PowerShell's bare command starts, past its options; args.length when it has none (-File runs a
// script, -Command is read above). An option that takes a value takes the next word, unless it holds it after a colon
const PS_VALUED = ['executionpolicy', 'windowstyle', 'version', 'outputformat', 'inputformat', 'configurationname', 'psconsolefile', 'encodedcommand', 'encodedarguments', 'workingdirectory'];
function psBare(args) {
  for (let k = 0; k < args.length; k++) {
    const x = shellValue(args[k]);
    if (!/^(?:--?|\/)./.test(x)) return k;
    const flag = x.replace(/^(?:--?|\/)/, '').toLowerCase();
    if (PS_COMMAND(x) || 'file'.startsWith(flag)) break;
    // short names that are no prefix of the long one
    if (['ep', 'of', 'if', 'ec', 'ea', 'wd'].includes(flag) || PS_VALUED.some((s) => s.startsWith(flag))) k++;
  }
  return args.length;
}
// #4789: whether the -- at args[k] ends rg's options. After an option that may take a value (-e --) it is that value,
// so the word before must be a switch that takes none, an option holding its value (=), or a plain word. That word must
// reach rg as written: a glob, a splat or a variable may turn into -e, and after a redirect it is the target, no
// argument at all. One character per step, so it stays linear
// Windows PowerShell puts a word on the native command line unescaped: a double quote inside it, or a backslash before
// the quote it adds, can swallow the mark however far back the word is. So every word before the mark must be one that
// cannot: bare with no quote, variable, splat or bracketed expression, or quoted pieces holding no double quote
const WHOLE_WORD = /^(?:'[^'"]*'(?<!\\')|"[^"$`\\]*"(?!")|[A-Za-z0-9_./\\:=*?!,%+~^[\]<>&|-])+$/;
const RG_SWITCH = /^(?:-[nNiFwxsSlcoHIUPpqva.uz0L]+|--(?:line-number|no-line-number|ignore-case|fixed-strings|word-regexp|line-regexp|case-sensitive|smart-case|files-with-matches|count|only-matching|hidden|no-ignore|multiline|pcre2|no-heading|json|files|quiet))$/;
const LITERAL_WORD = /^(?:'[^']*'|"[^"$`\\]*"|[A-Za-z0-9_./:=-])+$/;
function rgEnds(args, k) {
  if (k === 0) return true;
  const before = args[k - 1];
  if (!LITERAL_WORD.test(before) || /[<>]$/.test(args[k - 2] ?? '')) return false;
  const x = shellValue(before);
  // Windows PowerShell drops an empty argument, so after -e "" the -- is -e's value
  return x !== '' && (!x.startsWith('-') || x.includes('=') || RG_SWITCH.test(x));
}
// find's actions that run the words after them as a command
const FRESH_FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/;
// a segment naming find is walked even with no launcher in it: the next one may go on from it. find goes on over braces,
// where a segment also ends, and over its own end mark, \; or a quoted ; (the flat reading cuts at that ; too)
const FRESH_FIND_WORD = /\bfind\b/i;
const FRESH_FIND_END = /^(?:\\;|';'|";")/;
// cut: the second reading split this command inside a quote, so a shell's command string may be every word that is left
function codeStrings(name, args, cut, value = shellValue) {
  const rest = (k) => (k < args.length ? [args.slice(k).map(value).join(' ')] : []);
  if (name === 'eval') return rest(value(args[0] ?? '') === '--' ? 1 : 0);
  if (name === 'iex' || name === 'invoke-expression') {
    // it takes -Command and PowerShell's common parameters: two are switches, the rest take a value, any may bind it with a colon
    let k = 0;
    while (k < args.length) {
      const x = value(args[k]);
      if (x === '--') return rest(k + 1);
      if (!x.startsWith('-') && !PS_COMMAND(x)) break;
      const colon = x.indexOf(':'), flag = colon < 0 ? x : x.slice(0, colon);
      if (PS_COMMAND(flag)) {
        return colon < 0 ? rest(k + 1) : [[x.slice(colon + 1), ...args.slice(k + 1).map(value)].join(' ').trim()];
      }
      k += colon >= 0 || PS_SWITCH(flag) ? 1 : 2;
    }
    return rest(k);
  }
  if (name === 'cmd') {
    for (let k = 0; k < args.length; k++) {
      // a second slash is Git Bash's way to write one
      const m = /^\/\/?(?:[a-z](?::[^\s/]*)?\/\/?)*[ck](.*)$/i.exec(value(args[k]));
      if (m) return m[1] ? [[m[1], ...args.slice(k + 1)].map(value).join(' ')] : rest(k + 1);
    }
    return [];
  }
  if (name === 'pwsh' || name === 'powershell') {
    const k = args.findIndex((x) => PS_COMMAND(value(x)));
    const after = k < 0 ? [] : rest(k + 1);
    // #4789: Windows PowerShell runs its first bare word, with all after it, as the command (pwsh reads a file there)
    return name === 'powershell' ? [...after, ...rest(psBare(args))] : after;
  }
  // #5116: what watch runs through sh -c, and what script or flock -c hands a shell, quoted, escaped or neither
  if (name === 'watch') {
    let k = 0;
    while (k < args.length) {
      const x = value(args[k]);
      if (x === '--') return rest(k + 1);
      if (!/^-./.test(x)) break;
      k += WATCH_OPT_ARG.test(x) ? 2 : 1;
    }
    return rest(k);
  }
  if (STRING_RUNNERS.has(name)) {
    return args.flatMap((x, k) => {
      const m = STRING_OPTION.exec(value(x));
      return m ? [m[1] || value(args[k + 1] ?? '')] : [];
    });
  }
  if (name === 'rg') {
    const found = [];
    for (let k = 0, torn = false; k < args.length; torn ||= !WHOLE_WORD.test(args[k]), k++) {
      const x = value(args[k]);
      // #4789: nothing after the end of the options is one; a cut reading cannot tell where that is, so it reads on
      if (x === '--' && !cut && !torn && rgEnds(args, k)) break;
      const m = /^--pre(?:=(.*))?$/.exec(x);
      if (m) found.push(m[1] ?? value(args[k + 1] ?? ''));
    }
    return found;
  }
  if (!SCRIPT_SHELLS.has(name)) return [];
  const word = (k) => (cut ? rest(k) : k < args.length ? [value(args[k])] : []);
  let runs = false;
  for (let k = 0; k < args.length; k++) {
    const x = value(args[k]);
    if (x === '--' || x === '-') return runs ? word(k + 1) : [];
    const fish = name === 'fish' ? /^--command(?:=([\s\S]*))?$/.exec(x) : null;
    // #4789: cut inside the string, its other words are the rest of it
    if (fish?.[1] !== undefined) return cut ? [[fish[1], ...args.slice(k + 1).map(value)].join(' ')] : [fish[1]];
    if (fish) runs = true;
    if (!/^[-+]./.test(x)) return runs ? word(k) : []; // the first operand: the command after -c, else a script file
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(x)) runs = true;
    if (/^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/.test(x)) k++;
  }
  return [];
}
// #4767: reading quotes as bash does is right for plain text only. Where bash and PowerShell count them differently (a
// smart quote, a backslash before a quote, a here-string, <# #>, --%), where bash nests them ("$( )", "${ }"), where a
// quote may not be one at all (a comment, a heredoc body, one left open), or where a search runs its own text (an alias
// or function, git grep -O, rg --pre), that reading can take a real command for quoted data. Such a command is read a
// second time, flat: cut at every ; & | and newline, as before PR 124. The second reading can only add a block
const MISCOUNTS = /#|-[\x22\x27\x60\u2018-\u201f]*-[\x22\x27\x60\u2018-\u201f]*%|`|\$[({[']|@["']|\\["']|[\u2018-\u201E]/;
// a word that makes another word run something else, anywhere in the text; or name() and any body bash takes, on the
// same line or a later one. [ \t\r\n]* follows a ) of its own each time, so it stays linear
const REDEFINES = /(?<![\w-])(?:alias|function|set-alias|new-alias|sal|nal)(?![\w-])|\([ \t]*\)[ \t\r\n]*(?:[({]|\[\[|(?:if|while|until|for|case|select)(?![\w-]))/i;
const SEARCH_PROGRAM = /(?:^|[ \t])(?:--pre(?![\w-])|--op|-[A-Za-z]{0,8}O)/;
const CLOSED_TEXT = /(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^"'\\]+)*/y;
const leftOpen = (text) => {
  CLOSED_TEXT.lastIndex = 0;
  CLOSED_TEXT.exec(text);
  return text[CLOSED_TEXT.lastIndex] === '"' || text[CLOSED_TEXT.lastIndex] === "'";
};
// a heredoc's << (not <<< or <<=), and the one header form the guard can place: a plain word, quoted or not, then a
// blank, a redirect, an operator or the line's end
const HEREDOC_MARK = /(?<!<)<<(?![<=])/;
const HEREDOC_HEADER = /<<(-?)[ \t]*(["']?)(\w+)\2(?=[ \t;&|<>()]|$)/y;
// a heredoc body is not shell text, so a quote it leaves open pairs with a later one. Anything about a heredoc that the
// guard cannot place counts as lost. The end line is bash's: the word exactly (<<- drops leading tabs), with no other
// blank: a looser match would end the body early and leave the rest unchecked. Each line is read once
function bodyLeavesQuote(text) {
  // Git Bash drops a carriage return, so there EOF plus one ends a heredoc, which on Linux it does not: lost either way
  if (text.includes('\r')) return true;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i].search(HEREDOC_MARK);
    if (at < 0) continue;
    HEREDOC_HEADER.lastIndex = at;
    const header = HEREDOC_HEADER.exec(lines[i]);
    if (!header || HEREDOC_MARK.test(lines[i].slice(HEREDOC_HEADER.lastIndex)) || leftOpen(lines[i].slice(0, at))) return true;
    const [, tabs, , word] = header;
    let end = i + 1;
    while (end < lines.length && (tabs ? lines[end].replace(/^\t+/, '') : lines[end]) !== word) end++;
    if (end === lines.length || leftOpen(lines.slice(i + 1, end).join('\n'))) return true;
    i = end;
  }
  return false;
}
// #6927: a quoted string that both readings end at the same quote and take as plain text gives no miscount from inside it:
// single quotes holding no smart quote (PowerShell ends a string at one), not after $ or @ ($'..' and @'..' read their own
// way); double quotes holding no $, backtick, backslash or smart double quote (literal to both, the same length); with bash
// known (the hook says so), double quotes holding nothing bash expands or substitutes once its escapes are out. Only up to the first mark found outside such strings: from there on, where a string starts is not known.
// One pass over the text; each mark is tested on its token and the two characters before it
const QUOTE_TOKEN = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^"'\\]+|["']/y;
function quoteMiscounts(text, bash) {
  if (!MISCOUNTS.test(text)) return false;
  QUOTE_TOKEN.lastIndex = 0;
  for (let m, before = ''; (m = QUOTE_TOKEN.exec(text));) {
    const t = m[0], prev = before.slice(-1);
    // (an @ beside either quote may be a PowerShell here-string's start or end, "@ or @": not plain)
    const plain = t.length > 1 && prev !== '$' && prev !== '@' && t[1] !== '@' && t.at(-2) !== '@' && text[QUOTE_TOKEN.lastIndex] !== '@' && (
      (t[0] === "'" && t.endsWith("'") && !/[\u2018-\u201B]/.test(t)) ||
      (t[0] === '"' && t.endsWith('"') && (bash ? !/[$\x60]/.test(t.slice(1, -1).replace(/\\[\s\S]/g, ''))
        : !/[$\x60\\“-‟]/.test(t.slice(1, -1)))));
    if (!plain && MISCOUNTS.test(before.slice(-2) + t)) return true;
    before = plain ? "''" : t;
  }
  return false;
}
// (bash's own double quotes only on a line that only prints: a program renamed on the line (cp /bin/sh ~/bin/grep; grep "...")
// may read the text as code, #6375's rows)
const countLost = (text, bash = false) => quoteMiscounts(text, bash && !REDEFINES_PRINT.test(text) && onlyPrints(text)) || REDEFINES.test(text) || leftOpen(text)
  || (/grep|\brg\b/i.test(text) && SEARCH_PROGRAM.test(text.replace(/["'\\]/g, ''))) || (text.includes('<<') && bodyLeavesQuote(text));
// walked: the strings already followed, over all levels of one command. Two ways to find one (eval's words joined, and
// a quoted one of them alone) lead to the same strings below, so without it the work doubles at every level of nesting.
// One seen before was walked and passed: a block would have ended the whole walk
function freshRead(command, hosts, role, deployHost, depth = 0, walked = new Set()) {
  return freshEnvOne(command, hosts, role, deployHost, depth, false, walked)
    ?? (countLost(stripMessages(String(command ?? ''), depth > 0), depth === 0 && walked.bash === true) ? freshEnvOne(command, hosts, role, deployHost, depth, true, walked) : null);
}
// #4823: the words that reach a shell on its stdin. A segment before a stage that is piped into a shell (or iex) feeds it,
// whatever lies between (tee, a ( ) or { } group): failing closed costs only a quoted line that starts with a launcher.
// So does a here-string in a stage that names a shell. Returns (segment index) -> fed. One pass over the words
const MORE_STDIN_SHELLS = new Set(['fish', 'ash', 'mksh', 'yash', 'tcsh', 'csh', 'posh']);
// a stage that starts with one of these searches its input for the word sh: it runs none of it (rg --pre runs files)
const SEARCHES = new Set(['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string']);
// a shell given its code by -c reads its stdin as commands only if that code goes on to, and the ways to do that have no
// end. So a stage is let off only for a shell at its start (after env and assignments, never under xargs) whose code is
// written out in quotes and is nothing but commands known to take stdin as data
const CODE_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const DATA_ONLY = new Set(['cat', 'grep', 'wc', 'head', 'tail', 'sort', 'uniq', 'cut', 'tr', 'tee', 'jq']);
const takesData = (code) => !/[$\x60(){}<\\\x22\x27]/.test(code) && code.split(/[;&|\n]+/).every((part) => !part.trim() || DATA_ONLY.has(part.trim().split(/\s+/)[0]));
function runsOwnCode(words) {
  let i = 0;
  while (i < words.length && (cmdName(words[i]) === 'env' || ASSIGNMENT.test(words[i]))) i++;
  // #4859: BASH_ENV and ENV name a file a shell runs first: /dev/stdin there makes its input commands, whatever its code
  if (words.slice(0, i).some((x) => /^(?:BASH_ENV|ENV)=/i.test(unquote(x)))) return false;
  if (!CODE_SHELLS.has(cmdName(words[i] ?? ''))) return false;
  for (i++; /^-./.test(words[i] ?? '') && words[i] !== '--' && words[i] !== '-s'; i++) {
    if (/^-[a-z]*c$/.test(words[i])) return /^(?:\x22[^\x22]*\x22|\x27[^\x27]*\x27)$/.test(words[i + 1] ?? '') && takesData(words[i + 1].slice(1, -1));
  }
  return false;
}
// #5253 (R3 on PR 744): a stage piped into a shell is not always given its code by that pipe. A shell with a script file operand (bash x.sh) reads
// its code from the file, which the script reader judges; a -c string is the code, and stdin is data unless the string reads it. Only a shell with
// neither (bash, bash -s, sh -, bash -e), or source or . of the stdin device, runs what the pipe carries. A stage the guard cannot place counts:
// failing closed. The -c strings let off are written out in quotes with only commands known to ignore their stdin (the ways to read it have no end)
const NO_STDIN_CODE = new Set([...DATA_ONLY, 'ls', 'pwd', 'echo', 'date', 'true', 'false', 'id', 'whoami', 'uname', 'hostname', 'sleep', 'printf', 'test']);
function readsCodeFromStdin(seg) {
  const w = seg.match(GIT_TOKEN) ?? [];
  const i = commandStart(w);
  const name = cmdName((w[i] ?? '').replace(/^[({!]+/, ''));
  if (!CODE_SHELLS.has(name)) return true; // source or . of the stdin device, fish, csh, ssh, script: the pipe is their input
  for (let j = i + 1; j < w.length; j++) {
    const a = unquote(w[j]);
    if (/^\d*[<>]/.test(a)) break; // a redirect ends the operands
    if (a === '--') { j++; return j >= w.length || /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(unquote(w[j])); } // the next word is the script, or - (stdin)
    if (a === '-') return true;
    if (/^[-+]O$|^[-+]o$|^--(?:rcfile|init-file)$/.test(a)) { j++; continue; } // an option with a value
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) { // -c: the next word is the code
      const code = w[j + 1] ?? '';
      if (!/^(?:\x22[^\x22]*\x22|\x27[^\x27]*\x27)$/.test(code)) return true;
      const text = code.slice(1, -1);
      return /[$\x60(){}<\\\x22\x27]/.test(text) || !text.split(/[;&|\n]+/).every((part) => !part.trim() || NO_STDIN_CODE.has(part.trim().split(/\s+/)[0]));
    }
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(a)) return true; // -s: read the commands from stdin
    if (a.startsWith('-') || a.startsWith('+')) continue;
    return /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(a); // the first operand is a script file, unless it is the stdin device (what <( ) is rewritten to)
  }
  return true; // no operand: the shell reads its commands from stdin
}
// source or . in command position (behind a bracket, a keyword, builtin or command, a prefix assignment), read as the shell reads
// the word: its quotes and backslashes off. It runs its input as commands when its file is under /dev or /proc in any
// spelling (// and /./ and /../ folded, -- skipped), a substitution (source <(cat)) or something the guard cannot read ($F)
const SOURCE_LEAD = /^(?:[({]|if|then|else|elif|do|while|until|time|!|builtin|command|exec|[A-Za-z_]\w*=\S*)$/;
function sourcesInput(seg) {
  const words = seg.match(GIT_TOKEN) ?? [];
  let i = 0;
  while (i < words.length && i < 24 && SOURCE_LEAD.test(handedOn(words[i]))) i++;
  const head = handedOn(words[i] ?? '');
  if (head !== 'source' && head !== '.') return false;
  // (a redirect before the path is skipped: source 0<&0 /dev/stdin; a < ( is a process substitution, read below)
  for (i++; i < words.length && (handedOn(words[i]) === '--' || (/^\d*[<>]/.test(handedOn(words[i])) && !(words[i] === '<' && words[i + 1] === '('))); i++);
  // (a redirect that the cut at & ends, source 0<& 0 /dev/stdin: the path is in the next segment, so it is read as the input)
  if (i >= words.length) return /[<>]$/.test(words.at(-1) ?? '') && i > 1;
  const path = handedOn(words[i]);
  if (/^[<>]?\(|^[$\x60<]/.test(path) || words[i] === '<' || /<\(/.test(seg.slice(seg.indexOf(words[i - 1]) + words[i - 1].length))) return true;
  const folded = path.replace(/\/{2,}/g, '/').replace(/(?:\/\.)+(?=\/|$)/g, '');
  const parts = [];
  for (const p of folded.split('/')) { if (p === '..') parts.pop(); else parts.push(p); }
  return /^\/(?:dev|proc)(?:\/|$)/i.test(parts.join('/'));
}
const PIPE_END = /(?<!\|)\|&?[\s{}]*$/;
// #7021: ssh with a destination and no remote command runs the remote user's shell on its stdin, so a pipe or a
// here-string into it is judged as that shell. -n and -f read /dev/null, -N runs nothing, -W forwards the stream to a
// port; a word after the destination is the remote program (ssh host cat, ssh host bash) and is not this.
const SSH_TAKES = new Set('BbcDEeFIiJLlmOopQRSWw');
const SSH_PREFIX = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time']);
function sshReadsStdin(segment) {
  const words = segment.match(WORD) ?? [];
  let i = 0;
  while (i < words.length && (ASSIGNMENT.test(words[i]) || SSH_PREFIX.has(cmdName(words[i])))) {
    const n = cmdName(words[i++]);
    if (n === 'env') while (i < words.length && words[i].startsWith('-')) i += /^(?:-u|--unset|-C|--chdir)$/.test(words[i]) ? 2 : 1;
    else if (n === 'command') while (i < words.length && /^-[pvV]$/.test(words[i])) i++;
  }
  if (cmdName(words[i] ?? '') !== 'ssh') return false;
  let host = false, drop = false;
  for (i++; i < words.length; i++) {
    const a = words[i].replace(/["']/g, '');
    if (a === '<' || a === '>' || a === '>>' || a === '<<<' || /^[0-9]*[<>]/.test(a)) break;
    if (host) return false; // a word after the destination is the remote command
    if (a === '--') continue;
    if (a.startsWith('-') && a !== '-') {
      let flags = '';
      for (const c of a.slice(1)) {
        if (!/[A-Za-z]/.test(c)) break;
        flags += c;
        if (SSH_TAKES.has(c)) break;
      }
      if (/[nfNW]/.test(flags)) drop = true;
      const last = flags.at(-1);
      if (last && SSH_TAKES.has(last) && a.length === flags.length + 1) i++;
      continue;
    }
    host = true;
  }
  return host && !drop;
}
function runsStdin(segment) {
  const names = (segment.replace(/[<>]+/g, ' ').match(WORD) ?? []).map(cmdName);
  const shell = names[0] === 'script' || names.some((n) => PIPE_RUNNERS.has(n) || MORE_STDIN_SHELLS.has(n)) || sourcesInput(segment) || sshReadsStdin(segment);
  return shell && !SEARCHES.has(names[0]) && !runsOwnCode(segment.match(GIT_TOKEN) ?? []);
}
function stdinFed(raw, segments) {
  const runs = new Set();
  // #5253: start[k] is where segment k's pipeline begins (a segment piped into continues the one before it); codeFeeds are the segments whose
  // output reaches a shell that takes its CODE from stdin (the stages before it in its pipeline, or a here-string's own stage); stdinShells are the
  // shells that do (piped into, or fed a here-string)
  let lastPiped = 0, pending = false, end = 0, stdinCode = false, pipeStart = 0, added = 0;
  const start = [], codeFeeds = new Set(), stdinShells = new Set();
  for (const [k, m] of segments.entries()) {
    pending ||= PIPE_END.test(raw.slice(end, m.index));
    end = m.index + m[0].length;
    if (!pending) { pipeStart = k; added = k; }
    start[k] = pipeStart;
    if (!m[0].trim()) continue;
    const here = m[0].includes('<<<');
    if (!pending && !here) continue;
    // script runs a shell on its input; further on in a stage the word is only a name (tee script)
    // (and source or . of the stdin device, which runs what it is given)
    if (scriptPart(runsStdin, m[0])) {
      if (pending) lastPiped = k;
      if (here) runs.add(k);
      if (readsCodeFromStdin(m[0])) {
        if (pending) { for (let q = Math.max(pipeStart, added); q < k; q++) codeFeeds.add(q); added = Math.max(added, k); }
        else codeFeeds.add(k);
        stdinCode = true;
        stdinShells.add(k);
      }
    }
    // the & of 2>&1 and the braces of xargs -I{} cut a stage in two: its tail is the same stage
    pending &&= /[<>]$/.test(m[0]) || raw[end] === '{' || raw[end] === '}';
  }
  const fed = (k) => k < lastPiped || runs.has(k);
  Object.assign(fed, { stdinCode, start, codeFeeds, stdinShells });
  return fed;
}
// the command lines a fed segment hands over: each quoted word, each here-string word (quoted or not), and what echo or
// printf print. null: a printf whose output is too long to work out
const FEED_PRINTERS = new Set(['echo', 'printf', 'write-output', 'write-host']);
// a word as the shell hands it on (#4849 review): outside quotes a backslash goes and the next character stays; single quotes
// are verbatim; inside double quotes only \$, a backtick, \", \\ and a newline lose their backslash; $'..' reads its escapes and
// $".." is a double-quoted string. One pass
const SHELL_ESCAPED_IN_DOUBLE = new Set(['$', '\x60', '"', '\\', '\n']);
function handedOn(word) {
  let out = '';
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === '\\') { if (i + 1 < word.length && word[i + 1] !== '\n') out += word[++i]; else i++; } else if (c === "'") {
      const end = word.indexOf("'", i + 1);
      out += word.slice(i + 1, end < 0 ? word.length : end);
      i = end < 0 ? word.length : end;
    } else if (c === '"') {
      for (i++; i < word.length && word[i] !== '"'; i++) {
        if (word[i] === '\\' && i + 1 < word.length && SHELL_ESCAPED_IN_DOUBLE.has(word[i + 1])) { if (word[++i] !== '\n') out += word[i]; } else out += word[i];
      }
    } else if (c === '$' && (word[i + 1] === "'" || word[i + 1] === '"')) {
      if (word[i + 1] === '"') continue; // the quote that follows is read as a double quote
      let j = i + 2, raw = '';
      for (; j < word.length && word[j] !== "'"; j++) { if (word[j] === '\\' && j + 1 < word.length) raw += word[j++]; raw += word[j]; }
      out += decodeEscapes(raw);
      i = j;
    } else out += c;
  }
  return out;
}
const PRINTF_SPEC = /%(?:%|[-+ #0]*[\d*]*(?:\.[\d*]*)?[a-zA-Z])/g;
// #4859: the escapes printf (in its format and for %b) and echo -e turn into characters: \xHH, \NNN and \0NNN octal, \uHHHH,
// \UHHHHHHHH, \a \b \e \f \n \r \t \v and \\; any other \x is x. A reading of its own beside handedOn's, which drops the
// backslash and so loses the character (\x67 is g)
const ESCAPES = { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' };
const decodeEscapes = (t) => t.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|0?([0-7]{1,3})|([\s\S]))/g,
  (all, x, u, big, o, c) => {
    const code = x ?? u ?? big;
    if (code !== undefined) { const n = parseInt(code, 16); return n <= 0x10ffff ? String.fromCodePoint(n) : ''; }
    if (o !== undefined) return String.fromCharCode(parseInt(o, 8) & 255);
    return ESCAPES[c] ?? c;
  });
// the format is used again while arguments remain. Each round adds its own text, so the room bounds the work. decode: the
// escapes are read as printf reads them (#4859); a precision (%.4s) cuts the argument to that many characters
function printfOutput([format = '', ...args], room, decode = false) {
  let out = '', next = 0, unknown = false;
  const text = decode ? decodeEscapes(handedOn(format)) : handedOn(format);
  for (;;) {
    const before = next;
    out += text.replace(PRINTF_SPEC, (spec) => {
      if (spec === '%%') return '%';
      // a * takes its number from the next argument (width, then precision); one that is not a number is unknown
      const numbers = [];
      for (let n = (spec.match(/\*/g) ?? []).length; n > 0; n--) {
        const given = handedOn(args[next++] ?? '');
        if (!/^-?\d{1,9}$/.test(given)) unknown = true;
        numbers.push(Number(given));
      }
      let v = args[next++] ?? '';
      v = decode && spec.endsWith('b') ? decodeEscapes(handedOn(v)) : handedOn(v);
      const star = spec.includes('.*');
      const cut = /\.(\d+)[a-zA-Z]$/.exec(spec);
      if (star) { const p = numbers.at(-1); if (p >= 0) v = v.slice(0, p); } else if (cut) v = v.slice(0, Number(cut[1]));
      else if (/\.[a-zA-Z]$/.test(spec)) v = '';
      return v;
    });
    if (unknown || out.length > room) return null;
    if (next === before || next >= args.length) return out;
  }
}
function fedLines(seg, decode = false) {
  const w = seg.replace(/<<</g, ' <<< ').match(GIT_TOKEN) ?? [];
  const hand = (x) => (decode ? decodeEscapes(handedOn(x)) : handedOn(x));
  const lines = new Set(w.flatMap((x, i) => (/[\x22\x27]/.test(x) || w[i - 1] === '<<<' ? [hand(x)] : [])));
  const at = w.findIndex((x) => FEED_PRINTERS.has(cmdName(x)));
  if (at >= 0) {
    const name = cmdName(w[at]);
    let from = at + 1;
    if (name === 'printf') {
      while (w[from] === '-v' || w[from] === '--') from += w[from] === '-v' ? 2 : 1;
      const out = printfOutput(w.slice(from), 4 * seg.length + 1000, decode);
      if (out === null) return null;
      lines.add(out);
    } else {
      while ((name === 'echo' ? /^-[neE]+$/ : /^-\w+$/).test(w[from] ?? '')) from++;
      lines.add(w.slice(from).map(hand).join(' '));
    }
  }
  return [...lines].join('\n');
}
// #4849: the texts a command hands to shells on their stdin, each to be judged as a typed command: one per fed segment (what
// fedLines reads). null: a printf whose output is too long to work out, which refuses
const FED_UNREADABLE = 'text fed into a shell (a printf or a here-string too long to work out, a command substitution in it, or a stage that decodes or fetches it: base64 -d, gzip -dc, xxd -r, openssl, curl) is text the guard cannot work out, so it cannot see the command the shell would run: write the command out, or run it without the pipe';
const FED_TOO_DEEP = 'commands fed into shells, themselves fed into shells, nested deeper than the guard reads: write the command out';
// #5253: a stage that feeds a shell makes text the guard cannot work out when it decodes or fetches it. Always: those that only decode or fetch;
// by option: base64 -d, gzip -dc, xxd -r, unzip -p, tar -O, which are ordinary data tools without them. The command word is found past wrappers
// and their options (sudo, env A=1, time, nice -n 5, a ( or {); a word later in the stage is an argument
const FED_SOURCE_ALWAYS = new Set(['uudecode', 'rev', 'zcat', 'gzcat', 'bzcat', 'xzcat', 'lzcat', 'zstdcat', 'gunzip', 'bunzip2', 'unxz', 'unzstd', 'unlzma', 'openssl', 'curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet']);
const DECODE_FLAG = /^(?:-[a-zA-Z]*d[a-zA-Z]*|--decode|--decompress|--uncompress)$/;
const FED_SOURCE_FLAG = {
  base64: /^(?:-[a-zA-Z]*[dD][a-zA-Z]*|--decode)$/, base32: DECODE_FLAG, basenc: DECODE_FLAG, gzip: DECODE_FLAG, bzip2: DECODE_FLAG, xz: DECODE_FLAG, lzma: DECODE_FLAG, zstd: DECODE_FLAG, lz4: DECODE_FLAG,
  xxd: /^-[a-zA-Z]*r[a-zA-Z]*$/, unzip: /^-[a-zA-Z]*p[a-zA-Z]*$/, tar: /^(?:-[a-zA-Z]*O[a-zA-Z]*|--to-stdout|[a-zA-Z]*[xt][a-zA-Z]*O[a-zA-Z]*)$/,
};
// each wrapper's options that take a value in the next word (an attached value, -n5 or --signal=KILL, is one word); timeout and flock then take one
// plain word (the duration, the lock file) before the command. A wrapper not in this table has no option with a separate value
const FED_WRAPPERS = { time: [], command: [], builtin: [], exec: ['-a'], env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'], nice: ['-n', '--adjustment'], nohup: [], setsid: [], chronic: [], unbuffer: [],
  sudo: ['-u', '-g', '-h', '-p', '-C', '-U', '-r', '-t', '-D', '-R', '--user', '--group'], doas: ['-u', '-C'], timeout: ['-s', '-k', '--signal', '--kill-after'], stdbuf: ['-i', '-o', '-e'],
  ionice: ['-c', '-n', '-p', '-P', '-u', '-t', '--class', '--classdata'], flock: ['-w', '-E', '-c', '--timeout', '--conflict-exit-code'] };
function commandStart(w) {
  let i = 0;
  for (let guard = 0; i < w.length && guard < 40; guard++) {
    const head = w[i].replace(/^[({!]+/, '');
    if (head === '' || /^[A-Za-z_]\w*=/.test(head)) { i++; continue; } // a group opener, a negation, a prefix assignment
    const wrapper = cmdName(head);
    if (!Object.hasOwn(FED_WRAPPERS, wrapper)) break;
    const valued = FED_WRAPPERS[wrapper];
    i++;
    while (i < w.length && w[i].startsWith('-') && w[i].length > 1) {
      const o = w[i];
      i += valued.includes(o) ? 2 : 1;
      if (o === '--') break;
    }
    if (wrapper === 'timeout' || wrapper === 'flock') i++; // the duration, the lock file
    while (i < w.length && /^[A-Za-z_]\w*=/.test(w[i]) && (wrapper === 'env' || wrapper === 'sudo' || wrapper === 'doas')) i++;
  }
  return i;
}
function feedsUnread(seg) {
  const w = seg.match(GIT_TOKEN) ?? [];
  const i = commandStart(w);
  const name = cmdName((w[i] ?? '').replace(/^[({!]+/, ''));
  if (FED_SOURCE_ALWAYS.has(name)) return true;
  const flag = FED_SOURCE_FLAG[name];
  return flag !== undefined && w.slice(i + 1, i + 24).some((a) => flag.test(a));
}
const SUBSTITUTES_TEXT = /\$\(|\x60/;
const TEXT_FILTERS = new Set(['awk', 'gawk', 'mawk', 'nawk', 'sed']);
const FILTER_UNREAD = 'awk or sed may run a shell command the guard cannot read: write the literal command out';
const AWK_ARGS = { val: 'Fv', code: 'ef', lval: ['--assign', '--field-separator'], lcode: ['--source', '--file'] };
const AWK_LITERAL = /\s*\(\s*"([^"\\\n]*)"\s*\)/y;
// Only skip slash literals where an expression can start. Ambiguous slashes stay unread.
const AWK_STRING = /"(?:[^"\\\r\n]|\\[^\r\n])*"/y;
const AWK_PATTERN = /\/(?:[^/\\[\r\n]|\\[^\r\n])*\//y;
function awkPipePayload(program, out) {
  if (!program.includes('|')) return true;
  let prev = '', pipe = -1;
  for (let i = 0; i < program.length; i++) {
    const c = program[i];
    if (/\s/.test(c)) continue;
    if (c === '"' || c === '/') {
      if (c === '/' && prev && !['~', '(', ',', '!', '&&', '||'].includes(prev)) return false;
      const literal = c === '"' ? AWK_STRING : AWK_PATTERN;
      literal.lastIndex = i;
      if (!literal.test(program)) return false;
      i = literal.lastIndex - 1;
    } else if (c === '#' || c === '\\') return false;
    else if ((c === '|' || c === '&') && program[i + 1] === c) {
      prev = c + c;
      i++;
      continue;
    } else if (c === '|') {
      if (pipe < 0) pipe = i;
      else return false;
    }
    prev = c;
  }
  if (pipe < 0) return true;
  const action = program.trim().replace(/^(?:BEGIN|END)\s*/, '');
  if (!action.startsWith('{') || !action.endsWith('}')) return false;
  const body = action.slice(1, -1).trim().replace(/;$/, '').trimEnd();
  const source = /^"([^"\\\r\n]+)"\s*\|&?\s*getline(?:[ \t]+[A-Za-z_]\w*)?(?:\s*;\s*print[ \t]+[A-Za-z_]\w*)?$/.exec(body);
  if (source) {
    if (namesShell(source[1]) || SCRIPT_LANG.test(source[1])) return false;
    out.push(source[1]);
    return true;
  }
  if (!/^printf?\b/.test(body)) return false;
  const sink = /^\|&?\s*"([a-z]+)((?:[ \t]+-[a-zA-Z]+)*)"\s*;?\s*}\s*$/.exec(program.slice(pipe));
  if (!sink || !(SHOWS_ONLY.test(sink[1]) || /^(?:sort|uniq)$/.test(sink[1]) && !sink[2])) return false;
  out.push(sink[1] + sink[2]);
  return true;
}
// #7297: a read-only print is addresses and one command, nothing else: an address (a number, first~step, $, or /pattern/ with its I and M
// flags, a \/ inside it escaped), then optionally , and a second one (a number, $, a pattern, +N or ~N), blanks, an optional !, and p, = or d.
// What stands between the slashes is a pattern, whatever letters it holds: an e there runs nothing. Anything else after the addresses, above
// all e, w, r, y, s with its flags, a block, a second command or a comment, is no print and is read as before. One pass: each pattern is an
// alternation of disjoint parts, so the regex does not backtrack
const SED_PATTERN = String.raw`/(?:[^/\\\n]|\\[^\n])*/[IM]*`;
const SED_PRINT = new RegExp(String.raw`^[ \t]*(?:\d+(?:~\d+)?|\$|${SED_PATTERN})(?:[ \t]*,[ \t]*(?:\d+|\$|${SED_PATTERN}|[+~]\d+))?[ \t]*(?:![ \t]*)?[p=d][ \t]*$`);
// GNU sed executes the pattern space for a bare e or an e substitution flag. Input may supply any part of it.
function sedPayload(script, out, literal = false) { // literal: the program is one single-quoted word, so a $ or backtick in it is text
  if (!script.includes('e')) return true;
  const command = /^(?:\d+(?:,\d+)?|\$)?[ \t]*!?[ \t]*e[ \t]+([^\r\n]+)$/.exec(script.trim());
  if (command) { out.push(command[1]); return true; }
  const whole = /^s([^\\\s\w])\^\.\*\$\1((?:(?!\1)[^&\\\r\n])+)\1e$/.exec(script);
  if (whole) { out.push(whole[2]); return true; }
  // Only skip a whole ordinary substitution or addressed print. An unplaced e stays unread.
  return /^(?:\d+(?:,\d+)?|\$)?s([^\\\s\w])(?:(?!\1)[^\\\n]|\\[^\n])*\1(?:(?!\1)[^\\\n]|\\[^\n])*\1[0-9gpIiMm]*$/.test(script)
    || /^\/(?:[^/\\\n]|\\[^\n])*\/[pd]$/.test(script)
    || ((literal || !/[$\x60]/.test(script)) && SED_PRINT.test(script)); // #7297 (a $ or backtick the shell may fill in is a script nobody has read)
}
function filterPayloads(command) {
  if (!/(?:awk|sed)/i.test(command.replace(/["'\\\x60^]/g, ''))) return [];
  const out = [];
  const unread = scanCommands(command, TEXT_FILTERS, (words, i, raw) => {
    if (!isCommandWord(words, i)) return null;
    const sed = cmdName(words[i]) === 'sed', programs = [], args = words.slice(i + 1);
    const spec = sed ? PASS_ARGS.sed : AWK_ARGS;
    // GNU accepts abbreviated long option names. A shortened program selector may carry its script after '='.
    if (args.some((arg) => arg.startsWith('--') && arg !== '--' && spec.lcode.some((flag) => {
      const name = arg.split('=', 1)[0];
      return name !== flag && flag.startsWith(name);
    }))) return FILTER_UNREAD;
    const { pos, code, firstPos } = passOperands(spec, args, (flag, value, at) =>
      programs.push([flag === 'f' || flag === '--file' ? null : value, at]));
    if (!code && pos.length) programs.push([pos[0], firstPos]);
    for (const [program, at] of programs) {
      if (sed && /^\$[dp]$/.test(program) && /^(?:-[a-zA-Z]*e|--expression=)?'\$[dp]'$/.test(raw[i + 1 + at])) continue;
      if (program == null || /^\$\{?\w+\}?$/.test(program)) return FILTER_UNREAD;
      if (sed) { if (!sedPayload(program, out, /^(?:-[a-zA-Z]*e|--expression=)?'[^']*'$/.test(raw?.[i + 1 + at] ?? ''))) return FILTER_UNREAD; continue; }
      if (!awkPipePayload(program, out)) return FILTER_UNREAD;
      for (const m of program.matchAll(/\bsystem\b/g)) {
        AWK_LITERAL.lastIndex = m.index + m[0].length;
        const literal = AWK_LITERAL.exec(program);
        if (!literal) return FILTER_UNREAD;
        out.push(literal[1]);
      }
    }
    return null;
  }, runnerArg);
  return unread ? null : out;
}
// A long payload of plain commands that stand alone (no cd, assignment, group, loop, here-document or the like, which a later
// line could depend on) is judged one line at a time, so a line that repeats is judged once: printf '%s\n' x x x ... is a hundred
// thousand copies of one command. Linear; a payload with any such word is judged whole
const LINES_DEPEND = /#|=|<<|[{}()`$]|(?:^|[\s;&|])(?:cd|chdir|pushd|popd|sl|set-location|push-location|pop-location|eval|source|\.|alias|function|export|unset|declare|typeset|local|readonly|read|trap|shopt|set|exec|builtin|command|env|if|then|else|elif|fi|for|while|until|do|done|case|esac|select|time|coproc)(?![\w.-])/;
function sameLinesOnce(text) {
  if (text.length < 20000 || LINES_DEPEND.test(text)) return text;
  const lines = text.split('\n');
  // a line that ends or starts with a pipe, a continuation, && or ||, or leaves a quote open, goes on into its neighbour
  for (const line of lines) {
    const t = line.trim();
    if (/(?:\||\\|&&|&)$/.test(t) || /^(?:\||&&)/.test(t)) return text;
    let open = '';
    for (let i = 0; i < t.length; i++) { const c = t[i]; if (open) { if (c === open) open = ''; } else if (c === '"' || c === "'") open = c; }
    if (open) return text;
  }
  return [...new Set(lines)].join('\n');
}
const PRINTF_STAGE = /^[\s({]*(?:(?:[A-Za-z_]\w*=\S*|builtin|command)\s+)*printf(?![\w-])/;
// #6474: a redirect into a process substitution (> >(sh), >>(bash), 2> >(sh), &> >(sh), tee >(sh)) hands the output to the
// command inside it, as a pipe does: read as | ( ... ), so a shell there is fed like | sh. Only adds a reading
// (each run bounded, so the scan stays linear over a long run of digits or blanks: PR 522 review)
const PROC_SUB_OUT = /(?:&>>?|\d{0,9}>>?|>\|)?[ \t]{0,64}>\(/g;
const procSubPiped = (text) => text.replace(PROC_SUB_OUT, ' | (');
// PR 522 review: exec with no command (exec > >(sh), exec 2>&1 > >(sh), exec {fd}> >(sh)) sends what the shell prints
// from then on into the substitution. Nothing before a >( is parsed (round 3: quotes, escapes, $( ), options; round 4:
// exec spelled 'exec', e''xec, ${x}ec, or inside eval): each >( also gives the reading { the text after it } | ( ... ).
// Over-reading only adds a reading; more than EXEC_SUBS_MAX of them is refused
const EXEC_SUBS_MAX = 16;
function execPipedAll(given) {
  // a >( in message text (cb log "...", git commit -m "...") runs nothing: read from the text without the messages
  const text = stripMessages(given);
  const out = [];
  for (let open = text.indexOf('>('); open >= 0; open = text.indexOf('>(', open + 2)) {
    if (out.length >= EXEC_SUBS_MAX) return null;
    out.push(execPiped(text, open));
  }
  return out;
}
function execPiped(text, open) {
  let end = groupEnd(text, open + 2); // the substitution's own ), not the word's end: a quote may follow it in one word
  if (end < 0) { const close = text.indexOf(')', open); end = close < 0 ? text.length : close + 1; } // as far as the first ) then
  const inner = text.slice(open + 2, Math.max(open + 2, end - 1)), rest = text.slice(end).replace(/^[\s;&'"]*/, ''); // (a quote there closed a string the >( sat in: eval 'exec > >(sh)')
  return `{ ${rest}\n} | (${inner})`;
}
// PR 522 review (HIGH 3): an input substitution is a file the command reads (bash <(X), source <(X)) or its stdin
// (sh < <(X)), so what X prints may be run as a script. Each is also read as (X) | <the command with /dev/stdin in its place>,
// which the stdin-fed rule judges as | sh. One pass finds the statements; more than IN_SUBS_MAX substitutions are refused
const IN_SUBS_MAX = 16;
function inSubReadings(text) {
  const out = [];
  let start = 0, seen = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === ';' || c === '&' || c === '|' || c === '\n') { start = i + 1; continue; }
    if (c !== '<' || text[i + 1] !== '(' || text[i - 1] === '<') continue;
    if (++seen > IN_SUBS_MAX) return null; // each one is a scan to its end: past the cap, refused (linear time)
    const end = wordEnd(text, i, false);
    if (end < 0) continue; // no end: text in quotes, or a line bash refuses to run
    const inner = text.slice(i + 2, end - 1);
    const from = /<[ \t]{0,64}$/.test(text.slice(Math.max(start, i - 65), i)) ? text.lastIndexOf('<', i - 1) : i; // sh < <(X)
    out.push(`${text.slice(0, start)}(${inner}) | ${text.slice(start, from)}${from < i ? '< ' : ''}/dev/stdin${text.slice(end)}`);
    i = end - 1;
  }
  return out;
}
// the texts read beside the command as written: its process substitutions as pipes. null: more than the guard reads
function procSubReadings(text) {
  const out = [];
  if (text.includes('>(')) {
    const piped = execPipedAll(text);
    if (piped === null) return null;
    out.push(procSubPiped(text), ...piped);
  }
  if (text.includes('<(')) {
    const fed = inSubReadings(text);
    if (fed === null) return null;
    out.push(...fed);
  }
  return out;
}
function fedPayloads(command, strict = true) {
  // #6474: the command as written, and beside it each reading of its process substitutions as pipes
  const given = String(command ?? '');
  const out = [];
  const subs = procSubReadings(given);
  if (subs === null) return null; // more substitutions than the guard reads, or one whose end cannot be told: refused
  for (const text of [given, ...subs]) {
    const got = fedPayloadsOf(text, strict);
    if (got === null) return null;
    for (const p of got) if (!out.includes(p)) out.push(p);
  }
  return out;
}
// #5253: whether a decoder or fetcher feeds a shell that takes its code from stdin: one of the stages before it in its own pipeline is one. Another
// pipeline of the line (base64 -d f | wc -c; date | bash) is no feed. What reaches the shell through a file the line wrote, or a variable, is
// not followed here (a variable main already refuses; the file case is its own card: following names along a line made false refusals). One pass
function decoderReachesShell(segments, fed) {
  let carrying = false;
  for (const [k, m] of segments.entries()) {
    if (!m[0].trim()) continue;
    if (fed.start[k] === k) carrying = false;
    if (fed.stdinShells.has(k) && carrying) return true;
    if (feedsUnread(m[0])) carrying = true;
  }
  return false;
}
function fedPayloadsOf(typed, strict = true) { // strict: a seat (a role); #5253's reads of text the guard cannot work out bind a seat only
  // (stripping only removes text, so a command with none of these marks has none after it: the strip is the costly step)
  if (!typed.includes('|') && !typed.includes('<<<')) return [];
  const raw = blankComments(stripMessages(typed));
  if (!raw.includes('|') && !raw.includes('<<<')) return [];
  const segments = [...raw.matchAll(SEGMENT)];
  const fed = stdinFed(raw, segments);
  const out = [];
  // #5253: only where a shell takes its code from the pipe or the here-string (bash x.sh and bash -c "ls" ignore them), and only for what is in
  // that shell's own pipeline (R3: another pipeline of the line is no feed)
  if (strict && fed.stdinCode && decoderReachesShell(segments, fed)) return null;
  for (const [k, m] of segments.entries()) {
    if (!fed(k)) continue;
    const here = strict && fed.codeFeeds.has(k);
    // (a substitution in what an echo, printf or here-string hands over, however it is quoted but in single quotes, is code the guard cannot read)
    if (here && SUBSTITUTES_TEXT.test(m[0].replace(/'[^']*'/g, '')) && (m[0].includes('<<<') || (m[0].match(GIT_TOKEN) ?? []).some((x) => FEED_PRINTERS.has(cmdName(x))))) return null;
    // printf always decodes its format and %b arguments, which is the decoding reading exactly: the plain one adds only a second
    // full-size copy of a long payload to judge
    const printf = PRINTF_STAGE.test(m[0]);
    for (const decode of printf ? [true] : [false, true]) {
      const text = fedLines(m[0], decode);
      if (text === null || (here && text && SUBSTITUTES_TEXT.test(text))) return null; // #5253: a substitution's output is code the guard cannot read
      const payload = text && sameLinesOnce(text);
      if (payload && payload !== m[0] && !out.includes(payload)) out.push(payload);
    }
  }
  return out;
}
// #6629: a script body (a heredoc or a -c / -e string) whose code can start a process hands its strings to a shell or to a
// program: os.system("git push -f origin feat"), subprocess.run(["git", "push", "-f"]), execSync(`...`), perl's system LIST.
// No list of call names is kept (spawn, execFile, IO.popen, Deno.Command, getattr ...: too many spellings): every string
// literal in such a command is judged as a typed command instead, by every rule, as a fed payload is. A literal is read
// with its escapes decoded too (\x2d, -, octal), strings joined by +, . or .. (or set side by side) as one, and a
// list or argument list of literals (["git", "push"], system("git", "push")) as one command of quoted words. An
// interpolation (f"{g}", ${g}, #{g}) reads as a filled word, $X, so the filled-program rule sees it. Each literal is read
// again for the literals inside it (a -c string holds the code's own), a few levels down. The text is read whole and one
// line at a time, so a quote in a comment that pairs wrongly in one reading is right in the other.
// shortcut: a string the code computes (chr, base64, a name built at run time, getattr(os, "sys" + "tem")) is not read,
// nor a script file (python3 x.py) or code fed on a pipe; the danger is the literal command, which these readings catch.
// Upgrade to a real parse per language if a seat is seen building commands to get past this.
const SCRIPT_LANG = /(?<![\w.-])(?:python[\d.]*|py|pypy[\d.]*|ipython[\d.]*|node|nodejs|deno|bun|ruby|perl|php|lua|luajit|rscript|julia|osascript)(?:\.exe)?(?![\w.\\/-])/i;
const PY_WORD = /(?<![\w.-])(?:python[\d.]*|py|pypy[\d.]*)(?:\.exe)?(?![\w.\\/-])/i;
// a python -c string, as bash or PowerShell quotes it (other options may come first)
const PY_C_ARG = /(?<![\w.-])(?:python[\d.]*|py|pypy[\d.]*)(?:\.exe)?["']?(?:[ \t]+-[A-Za-z0-9]+)*?[ \t]+-[A-Za-z]*c[ \t]*(\x22(?:[^\x22\\\x60]|[\\\x60][\s\S])*\x22|\x27[^\x27]*\x27)/gi;
// Python code that can start no process (the test #6375's skip of a body as data uses too): the statements (cut at ; and line
// ends) that import come before every other one (an import word anywhere else, if x: import y or inside a string, counts as a
// late import), every import is of a module below, and no word reaches another module or code (os, also as pathlib.os;
// sys.modules; a dunder; getattr; eval; a frame's f_builtins ...). sys only as a plain import sys, and only its argv, exit and
// standard streams. help() and license() start a pager. A coding cookie or a byte order mark: python decodes the source by it
// (UTF-7 spells import os as +AGkAbQBwAG8AcgB0ACAAbwBz-), so it counts as able. Node, deno, bun, ruby, perl and the rest are
// always able: JS reaches Function by too many spellings for a list of words to hold.
// (main's #6375 pyRunsNothing is the same check, with its review C2 rule for characters outside printable ASCII)
const pyStartsNothing = (code) => pyRunsNothing(code);
// whether the command's scripts may start a process: any script language but python does; python does unless every python
// body found (each heredoc whose header names python and no other language, each -c string) starts nothing. A command that names
// python but none of whose bodies are found is held able: its code is somewhere the guard did not place
// every python word of a header (python3 - <<'PY': the delimiter PY is no second language)
const PY_WORDS = new RegExp(PY_WORD.source, 'gi');
function scriptsMayStart(text) {
  const bodies = [];
  let other = false;
  replaceHeredocs(text, (all, line, id) => {
    if (SCRIPT_LANG.test(line.replace(PY_WORDS, ' '))) other = true;
    else if (PY_WORD.test(line)) bodies.push(all.slice(line.length + 1, Math.max(line.length + 1, all.length - id.length)));
    return all;
  });
  if (other || SCRIPT_LANG.test(text.replace(new RegExp(PY_WORD.source, 'gi'), ' '))) return true;
  // the whole text too: a body cut wrongly from a quoting the guard misreads must not pass for one that starts nothing
  // (an import line's own names are checked by pyStartsNothing: import pathlib, sys names sys as a module, not its reach)
  if (PY_REACH.test(text.replace(/^[ \t]*(?:from[ \t]+[\w.]+[ \t]+)?import(?![\w.])[^\n;]*/gm, '')) || PY_COOKIE.test(text)) return true;
  for (const m of text.matchAll(PY_C_ARG)) bodies.push(m[1].slice(1, -1).replace(/[\\\x60](?=[\x22\\\x60$])/g, ''));
  // an unquoted heredoc whose body the reader above does not follow (a quote in the body): #6375's scriptBody takes it when the
  // body holds no $( or backtick, so the shell fills in nothing that runs
  if (!bodies.length) {
    const split = scriptBody(text, true);
    if (split && PY_WORD.test(split.header) && !SCRIPT_LANG.test(split.header.replace(PY_WORDS, ' '))) bodies.push(split.body);
  }
  return bodies.length === 0 || !bodies.every(pyStartsNothing);
}
const SCRIPT_UNREADABLE = 'a script here can start a process and holds more strings than the guard reads, so it cannot see the commands it may run: write the command out, or split the script';
const EXE_UNREAD = 'executable= is not a quoted path beside an argument list, so the program is unknown and can be git or gh: write the path in quotes, or use sys.executable';
// strings in all (each is short work: the room bounds their text), and strings judged one by one: those with a quote, a
// backslash, a here-document, a substitution or an open bracket, which could carry into a neighbour. The rest cannot, and are
// judged together as the lines of one text (a 200-line edit script holds some 600)
const SCRIPT_STRINGS_MAX = 20000;
const SCRIPT_ALONE_MAX = 512;
const STANDS_ALONE = (s) => !/[\x22\x27\x60\\\n]|<<|\$\(/.test(s) && (s.match(/\(/g)?.length ?? 0) === (s.match(/\)/g)?.length ?? 0)
  && (s.match(/\{/g)?.length ?? 0) === (s.match(/\}/g)?.length ?? 0);
// one opening quote: perhaps a python prefix (r, b, f, u and pairs), then a triple or single quote, or a backtick. A quote right
// after a word opens too (ruby and perl take system"..." and system'...')
const LITERAL_OPEN = /(?:(?<![A-Za-z0-9_])([rRbBuUfF]{1,2}))?(\x22\x22\x22|\x27\x27\x27|\x22|\x27|\x60)/g;
// printf's escapes (#4859), and JS's \u{...}
const codeEscapes = (s) => decodeEscapes(s.replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_all, h) => `\\U${h.padStart(8, '0')}`));
// an interpolation is a word the shell fills in, as far as the rules go
const INTERPOLATION = /\$\{[^}\n]{0,200}\}|#\{[^}\n]{0,200}\}/g;
const F_FIELD = /\{[^{}\n]{0,200}\}/g;
// a format's fields ("git push {} origin x".format("-f"), "%s push" % g) read as filled words too
// (#7404: {{ and }} are literal braces, and a { } is a field only where the command calls a format: an awk program, a Go template or
// JS text is not one)
const FORMAT_FIELD = /(?<!\{)\{[^{}\n]{0,200}\}(?!\})|%[-#0 +]*\d*(?:\.\d+)?[sdrifgxXoc]/g;
const FORMAT_CALL = /format|\b[rR]?[fF][rR]?["']/; // (or an f-string, whose same-quote fields the fence rules read: #5123)
// #7404 (R2 on 815): a script that sets its own environment may run a name it set, which no fresh shell's allowance covers
// (and, at the lead's ruling on 815, a script that starts a process: os.system("$P"), system(q{$G a}), execSync('$G a'): a name handed to a shell is no text)
const SETS_ENV = new RegExp(String.raw`process\.env|os\.environ|\$ENV\s*\{|\benv\s*[\[:,}]|putenv|setenv|SetEnvironmentVariable|\b(?:system|exec\w*|popen\w*|spawn\w*|shell_exec|passthru|proc_open)\s*(?:\(|["']|q[{(\/])|\b(?:subprocess|Popen|check_output|check_call|child_process|Open3)\b`, 'i');
const shellWord = (s) => `\x27${s.replace(/\x27/g, '\x27\\\x27\x27')}\x27`;
function emitArgList(list, executables, out) {
  if (list.some((r) => r.words)) list = list.flatMap((r) => r.words ? r.words.map((decoded) => ({ decoded })) : [r]);
  if (!list.some((r) => r.repeatsPath)) out.add(list.map((r) => shellWord(r.decoded)).join(' '));
  const argv0 = list.find((r) => r.argvZero);
  if (argv0) {
    const kept = list.filter((r) => !r.argvZero);
    if (kept.length > 1) out.add(kept.map((r) => shellWord(r.decoded)).join(' '));
    const sub = kept[0] && gitArgvSub(kept[0].decoded, argv0.decoded);
    if (sub) out.add([kept[0].decoded, sub, ...kept.slice(1).map((r) => r.decoded)].map(shellWord).join(' '));
    return;
  }
  for (const path of executables) {
    const tail = list.slice(1).map((r) => r.decoded);
    const sub = gitArgvSub(path, list[0].decoded);
    const words = sub ? [path, sub, ...tail] : [path, ...tail];
    if (words.length > 1) out.add(words.map(shellWord).join(' '));
  }
}
// perl's and ruby's quote operators (q qq qx qw, %q %Q %w %x %(...)): no quote character marks them
const QUOTE_OP = /(?<![\w$@%&])(?:qq|qx|qw|q|%[qQwWxi]?)[ \t]*([(\[{<\/|!#])/g;
const QUOTE_CLOSE = { '(': ')', '[': ']', '{': '}', '<': '>' };
const STRING_HEREDOC = /<<(?:[~-]|<[ \t]*)?(\x22|\x27|\x60)?([A-Za-z_]\w*)\1?/g;
// a code flag right before a quote: python -c, node -e/-p/--eval, perl -e/-pe/-E, ruby -e, php -r, pwsh -Command
const CODE_FLAG_BEFORE = /(?<![\w-])-(?:[A-Za-z]*[cerEp]|-eval|-print|-command)[ \t]+$/i;
// a script language as a program: the word starts a command (after a separator, an opening quote or a wrapper word such as
// env, sudo or xargs and their options), not a word of a message (cb log 1 "pkill node")
const SCRIPT_LANG_ALL = new RegExp(SCRIPT_LANG.source, 'gi');
// The only quoted words here bind or name the executable. The call has one literal filename and no inline script.
const BOUND_FILE_CALL = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w{0,199})=(["']?)[\w./-]+\2[ \t]*(?:;|&&)[ \t]*("?)\$\1\3[ \t]+[\w./][\w./-]*[ \t]*$/;
// #7157: an interpreter given a literal entry file receives the remaining words as argv.
// Only set aside a chain we can place completely; inline code, stdin and uncertain quoting keep the full scan.
const FILE_PROGRAM = /^(?:node(?:js)?|python[\d.]*|pypy[\d.]*|ruby|perl)(?:\.exe)?[ \t]+[\w./][\w./-]*\.(?:[cm]?[jt]s|py|rb|pl)(?=[ \t]|$)/;
const DATA_PROGRAM = /^(?:echo|printf|cat)(?=[ \t]|$)/;
// Other quoted argv can contain a command for the script to run; leave those to the existing role checks.
const PLAIN_SCRIPT_ARGS = /^(?:[ \t]+(?:[\w./,:=-]+|'\{\}'|"\$[A-Za-z_]\w*"))*$/;
const FILE_OPERAND = /[ \t]+|>>?|[\w./,:=-]+|'[\w \t{}":,./$=-]*'|"[\w \t{},./:=-]*"|"\$[A-Za-z_]\w*"/y;
function onlyScriptFiles(text) {
  if (/[|\x60\\]|&(?!&)|<</.test(text.replaceAll('&&', ';'))) return false;
  let file = false;
  for (const part of quotedSegments(text)) {
    const segment = part.trim();
    if (!segment) continue;
    const entry = FILE_PROGRAM.exec(segment);
    if (entry) {
      if (!PLAIN_SCRIPT_ARGS.test(segment.slice(entry[0].length))) return false;
      file = true;
      continue;
    }
    const head = DATA_PROGRAM.exec(segment);
    if (!head) {
      // Plain words in a non-interpreter step supply no script text. Other guard rules still check the step.
      if (SCRIPT_LANG.test(segment) || !/^[\w./~:=-]+(?:[ \t]+[\w./~:=-]+)*$/.test(segment)) return false;
      continue;
    }
    FILE_OPERAND.lastIndex = head[0].length;
    while (FILE_OPERAND.lastIndex < segment.length) {
      if (!FILE_OPERAND.test(segment)) return false;
    }
  }
  return file;
}
const LANG_WRAPPER = /^(?:sudo|exec|env|time|nice|nohup|command|xargs|-\S*|[A-Za-z_]\w*=\S*)$/;
function scriptLangAt(text) {
  for (const m of text.matchAll(SCRIPT_LANG_ALL)) {
    let k = m.index;
    if (k && /[\\/]/.test(text[k - 1])) {
      // A quoted executable path may contain spaces. A path too long to place is conservatively read as a program.
      if (/["']/.test(text[k + m[0].length] ?? '')) return true;
      const limit = Math.max(0, k - 4096);
      while (k > limit && !/[\s;&|(){}\x60\x22\x27=]/.test(text[k - 1])) k--;
      if (limit && k === limit) return true;
    }
    for (let hops = 0; hops < 8; hops++) {
      while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
      if (k === 0 || /[;&|(){}\n\x60\x22\x27=]/.test(text[k - 1])) return true;
      let w = k;
      while (w > 0 && !/\s/.test(text[w - 1])) w--;
      const wrapper = text.slice(w, k);
      if (!LANG_WRAPPER.test(wrapper) && cmdName(wrapper) !== 'env') break;
      k = w;
    }
  }
  return false;
}
// POSIX shlex.split with its default comments=False. Quoted empty strings are arguments too.
function shlexWords(value) {
  const words = [];
  let word = '', quote = '', started = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (!quote && /[ \t\r\n]/.test(c)) {
      if (started) words.push(word);
      word = ''; started = false;
      continue;
    }
    started = true;
    if (quote && c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (c === '\\' && quote !== "'") {
      if (++i === value.length) return null;
      const next = value[i];
      word += quote && next !== quote && next !== '\\' ? '\\' + next : next;
    } else word += c;
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}
const LIST_PLUS_SPLIT = /^\s*(?:,\s*)?\]\s*\+\s*(?:(shlex)\s*\.\s*split\s*\(\s*)?$/;
const METHOD_DOT = /\s*\./y;
const SPLIT_METHOD = /\s*(splitlines|rsplit|split)\s*\(/y;
const SPLIT_ARGUMENT = /\s*(?:(?:None|"([^"\\\r\n]+)"|'([^'\\\r\n]+)')\s*,?\s*)?\)/y;
const EMPTY_CLOSE = /\s*\)/y;
function splitWords(value, method, separator) {
  if (method === 'splitlines') {
    const lines = value.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
    if (lines.at(-1) === '') lines.pop();
    return lines;
  }
  if (separator === undefined) return value.split(/[\p{White_Space}\x1c-\x1f]+/u).filter(Boolean);
  if (method === 'split' || separator.length === 1) return value.split(separator, SCRIPT_STRINGS_MAX + 1);
  // Overlapping separators match from the right in rsplit.
  const reverse = (s) => Array.from(s).reverse().join('');
  return reverse(value).split(reverse(separator), SCRIPT_STRINGS_MAX + 1).reverse().map(reverse);
}
// The strings of one reading of the text: each literal as a string (raw and decoded), each run joined by + . .. or nothing, and
// each comma list of them as a command of quoted words. Calls itself on each string, depth levels down; room bounds the work.
// line: the reading is one line, whose strings are also read joined by blanks (os.system("git push" + chr(32) + "-f ..."))
// js: [from, to) of this text that is a node, deno or bun body read as written (#7077), or null
function scriptStringsOf(text, depth, out, room, line = false, js = null) {
  room.left -= text.length;
  if (room.left < 0) return false;
  const groups = []; // a list: { strings: [..] } per comma-separated run
  const execPaths = new Set();
  for (const m of text.matchAll(/\b(?:exec[lv]p?e?\s*\(|spawn[lv]p?e?\s*\(\s*[\w.]+\s*,|(?:exec|system)\s*\{)\s*(?=["'])/g)) {
    execPaths.add(m.index + m[0].length);
  }
  // each operator's text runs to its closing mark (pairs nest); the next one is looked for after it, so the walk stays linear
  for (let m, after = 0; (QUOTE_OP.lastIndex = after), (m = QUOTE_OP.exec(text)); ) {
    const open = m[1], shut = QUOTE_CLOSE[open] ?? open, from = m.index + m[0].length;
    let to = from;
    for (let nest = 0; to < text.length; to++) {
      if (text[to] === '\\') { to++; continue; }
      if (text[to] === shut && nest-- === 0) break;
      if (open !== shut && text[to] === open) nest++;
    }
    const raw = text.slice(from, to).replace(INTERPOLATION, '$X');
    groups.push({ raw, decoded: codeEscapes(raw) });
    after = Math.min(text.length, to + 1);
  }
  // inside a string (a -c / -e code argument), a here-document of the code (ruby <<~C, perl <<"C", php <<<EOT): its lines are
  // a string. Not at the top, where << is the shell's own here-document, the script itself. room bounds the scans
  if (depth < 3) for (const m of text.matchAll(STRING_HEREDOC)) {
    const start = text.indexOf('\n', m.index);
    if (start < 0) continue;
    const rest = text.slice(start + 1);
    room.left -= rest.length;
    if (room.left < 0) return false;
    const at = rest.search(new RegExp(String.raw`^[ \t]*${m[2]}\b`, 'm'));
    const raw = (at < 0 ? rest : rest.slice(0, at)).replace(INTERPOLATION, '$X');
    groups.push({ raw, decoded: codeEscapes(raw) });
  }
  // #7003: executable= names the program of the list beside it, and the list's first element is only argv[0]. A prefix, a +
  // join or adjacent literals are one path (the walker already joins them); the keyword's list is emitted after the walk so
  // that join is finished. A value that is not a literal hides the program. At most 8 paths.
  const executables = [...text.matchAll(EXECUTABLE_KW)].slice(0, 8).map((m) => codeEscapes(m[2]));
  for (const m of text.matchAll(/(?<![\w.])executable\s*=\s*/g)) {
    const rest = text.slice(m.index + m[0].length);
    if (/^sys\.executable\b/.test(rest) || /^[rRbBuUfF]{0,2}["']/.test(rest)) continue;
    room.nonLiteralExe = true;
    break;
  }
  const argLists = [];
  let list = [], run = null, end = -1;
  const close = () => {
    if (run) list.push(run);
    run = null;
    if (list.length === 1 && list[0].executable) {
      if (/[$`]/.test(list[0].decoded)) room.filledExe = true;
      else if (executables.length < 8 && !executables.includes(list[0].decoded)) executables.push(list[0].decoded);
    } else if (list.length > 1) {
      room.longList = true;
      argLists.push(list);
    }
    for (const r of list) groups.push(r);
    list = [];
  };
  LITERAL_OPEN.lastIndex = 0;
  for (let m; (m = LITERAL_OPEN.exec(text)); ) {
    const [, prefix = '', quote] = m, from = m.index + m[0].length;
    let to;
    if (quote.length === 3) to = text.indexOf(quote, from);
    else for (to = from; to < text.length && text[to] !== quote; to++) if (text[to] === '\\') to++;
    if (to < 0 || to >= text.length) to = text.length; // never closed: the rest is its text
    let raw = text.slice(from, to);
    if (/f/i.test(prefix)) raw = raw.replace(F_FIELD, '$X');
    // (only a template that closes in the body: one that runs past the delimiter holds shell lines)
    if (quote === '\x60' && js && m.index >= js[0] && to < js[1]) raw = raw.replace(INTERPOLATION, JS_FIELD);
    raw = raw.replace(INTERPOLATION, '$X');
    const decoded = codeEscapes(raw); // a raw string's text is raw itself, read too
    const gap = end < 0 ? null : text.slice(end, m.index);
    end = Math.min(text.length, to + quote.length);
    // #7367: a quoted variable that is the command word of the line ("$P" -e 1 after P=node;) is the program, which the variable rules read; it is no string a script
    // hands to a shell, and judged alone as one ($P) it was an unread variable, which refused P=node; "$P" -e 1 (allowed before #6629)
    if (quote === '"' && /^\$(?:\w+|\{\w+\})$/.test(raw) && (m.index > 64 ? /[;&|\n][ \t]*$/ : /(?:^|[;&|\n])[ \t]*$/).test(text.slice(Math.max(0, m.index - 64), m.index)) && /^[ \t]+\S/.test(text.slice(end, end + 8))) {
      LITERAL_OPEN.lastIndex = end;
      continue;
    }
    const joined = run && gap && LIST_PLUS_SPLIT.exec(gap);
    if (joined) {
      METHOD_DOT.lastIndex = end;
      if (joined[1] || METHOD_DOT.test(text)) {
        SPLIT_METHOD.lastIndex = METHOD_DOT.lastIndex;
        const method = joined[1] || SPLIT_METHOD.exec(text)?.[1];
        if (!method) return false;
        const suffix = method === 'shlex' || method === 'splitlines' ? EMPTY_CLOSE : SPLIT_ARGUMENT;
        suffix.lastIndex = joined[1] ? end : SPLIT_METHOD.lastIndex;
        const argument = suffix.exec(text);
        if (!argument) return false;
        const value = /r/i.test(prefix) ? raw : decoded;
        const separator = argument[1] ?? argument[2];
        const words = joined[1] ? shlexWords(value) : splitWords(value, method, separator);
        if (!words || words.length > SCRIPT_STRINGS_MAX) return false;
        list.push(run);
        run = { raw, decoded, words };
        LITERAL_OPEN.lastIndex = end = suffix.lastIndex;
        continue;
      }
    }
    // the code argument itself (python -c '...', node -e "..."): the script, whose own strings are read, not a string of it
    if (!prefix && CODE_FLAG_BEFORE.test(text.slice(Math.max(0, m.index - 24), m.index))) {
      close();
      groups.push({ raw, decoded, code: true });
    } else if (gap !== null && /^\s*(?:\+|\.\.?)?\s*$/.test(gap) && run) { run.raw += raw; run.decoded += decoded; }
    else if (run?.execPath && /^\s*(?:,\s*[[(]?|})\s*$/.test(gap)) {
      // The name can also denote a user function that consumes every argument. Keep both readings for a distinct argv[0].
      // emitArgList puts a git-<command> argv[0] back as the subcommand (#7012, the same gitArgvSub as the shell).
      list.push(run);
      run = { raw, decoded, argvZero: true, repeatsPath: decoded === run.decoded };
    }
    else {
      // one comma, with brackets around it: the same argument list (execFileSync("git", ["push", "-f"]))
      if (gap === null || !/^[\s[\]()]*,[\s[\]()]*$/.test(gap)) close();
      else if (run) list.push(run);
      const before = text.slice(Math.max(0, m.index - 64), m.index);
      run = { raw, decoded, execPath: execPaths.has(m.index), executable: /(?<![\w.])executable\s*=\s*$/.test(before) };
    }
    LITERAL_OPEN.lastIndex = end;
    if (out.size > SCRIPT_STRINGS_MAX) return false;
  }
  close();
  for (const args of argLists) emitArgList(args, executables, out);
  if (line && groups.filter((g) => !g.code).length > 1) out.add(groups.filter((g) => !g.code).map((g) => g.decoded).join(' '));
  for (const g of groups) {
    if (!g.code) for (const s of new Set([g.raw, g.decoded, g.decoded.replace(FORMAT_FIELD, (f) => f[0] === '{' && !FORMAT_CALL.test(text) ? f : '$X')])) if (/\S/.test(s)) out.add(s);
    // the strings inside it, once: from the decoded text, which holds what the raw one does
    // (a code argument always: its quote operators and here-documents hold strings with no quote character)
    if (depth > 0 && (g.code || /[\x22\x27\x60]|<</.test(g.decoded)) && !scriptStringsOf(g.decoded, depth - 1, out, room)) return false;
    if (out.size > SCRIPT_STRINGS_MAX) return false;
  }
  return true;
}
const EXECUTABLE_KW = /(?<![\w.])executable\s*=\s*[rbuRBU]?(["'])(?!\1)((?:(?!\1)[^\\\n]|\\.)*)\1/g;
// the strings a command's scripts may hand to a shell, each to be judged as typed; [] when the command runs no script that can
// start a process; null when there are too many to judge
function scriptPayloads(command, shell) {
  // no language word anywhere: nothing to do (cheap, before the stripping passes over a long command)
  if (!SCRIPT_LANG.test(command) && !SCRIPT_LANG.test(String(command ?? '').replace(/[\x22\x27\\\x60^]/g, ''))) return [];
  if (BOUND_FILE_CALL.test(command) || onlyScriptFiles(command)) return [];
  const text = sparePatterns(stripMessages(String(command ?? '')), shell); // a search pattern or a message is no script
  if (!(scriptLangAt(text) || scriptLangAt(text.replace(/[\x22\x27\\\x60^]/g, ''))) || !scriptsMayStart(text)) return [];
  const out = new Set(), room = { left: 16 * text.length + 4000 };
  const js = jsBody(text);
  if (!scriptStringsOf(text, 3, out, room, !text.includes('\n'), js)) return null;
  let at = 0;
  if (text.includes('\n')) for (const r of text.split('\n')) {
    if (!scriptStringsOf(r, 3, out, room, true, js && [js[0] - at, js[1] - at])) return null;
    at += r.length + 1;
  }
  if ((room.nonLiteralExe || room.filledExe) && room.longList) return EXE_UNREAD;
  out.delete(text);
  return [...out];
}
// #7077: node, deno or bun reading its script from a quoted heredoc on the command's first line (#4949's header) gets the body as
// written, so a backtick there opens a JS template: data, whose ${...} fields the script fills in, not a shell. Such a field is
// marked JS_FIELD in the strings read; the judge reads it as a filled word ($X) for every rule but the unread-variable one (a
// program word the script computes is no more readable than g + " push", which is not read either). Ruby and perl run a
// backtick string as a shell command, and a bare delimiter lets bash run the backticks: neither is marked. Only the first
// heredoc is placed; a text that holds the mark character already is never marked
const JS_FIELD = '\uE000';
const LEAD_FIELD = /^(\s*)\uE000/;
const JS_HEADER = new RegExp(String.raw`^[ \t]*(?:cd[ \t]+${LITERAL_PATH}[ \t]*&&[ \t]*)?(?:node|deno|bun)(?:\.exe)?(?![\w.-])`);
function jsBody(text) {
  if (text.includes(JS_FIELD) || !text.includes('\x60')) return null;
  const split = scriptBody(text);
  if (!split || !JS_HEADER.test(split.header)) return null;
  const from = text.indexOf('\n') + 1;
  return [from, from + split.body.length];
}
// flat: the second reading. It follows the same strings as the first, since after a lost quote count only it sees them.
// A string it follows gets the second reading only, so the readings never multiply from one level to the next
// #6927: one command with no ; & | newline or backtick outside quotes, no <, and each > to a plain data file name (.txt .md .log
// .json .csv). Quoted strings are blanked first (bash quoting: '...' whole, "..." with its escapes). One pass each: linear
const BLANK_QUOTED = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
const DATA_TARGET = />>?[ \t]*[\w./-]+\.(?:txt|md|log|json|csv)(?=[ \t]|$)/g;
function onlyWritesText(command) {
  const bare = command.replace(BLANK_QUOTED, '""');
  return !/[;&|\n\r<\x60\\]/.test(bare) && !bare.replace(DATA_TARGET, ' ').includes('>') && !REDEFINES_PRINT.test(command) && onlyPrints(command);
}
function freshWords(seg, flat) {
  const candidate = (s) => FRESH_NAME.test(s) || CODE_CARRIER.test(s) || FRESH_FIND_WORD.test(s);
  if (!candidate(seg) && !candidate(unhide(seg.replace(/["']/g, ''))) && !FRESH_NAME.test(unhide(seg))) return null;
  const tokens = [...seg.matchAll(flat ? WORD : GIT_TOKEN)], w = tokens.map((m) => m[0]);
  const u = w.map(unquote), names = w.map(cmdName);
  return { tokens, w, u, names, runsQuote: runnerArg(w, u, names, false), cut: flat && leftOpen(seg) };
}
const flatFreshWords = (seg) => freshWords(seg, true);
function freshEnvOne(command, hosts, role, deployHost, depth, flat, walked) {
  if (depth > 8) return FRESH_ENV('commands nested deeper than the guard reads');
  const stripped = stripMessages(String(command ?? ''), depth > 0); // past 0 it is the inside of a followed string
  const raw = flat ? stripped : blankComments(stripped);
  const vars = new Map(deployHost === undefined ? [] : [['VPS', deployHost]]);
  // variables are tracked on the text without comments in both readings (same positions): what is set is bash's to say
  let writes;
  let written = 0, finds = false, after = 0; // finds: inside a find command; after: where the segment before ended (#4789)
  const segments = [...raw.matchAll(flat ? SEGMENTS : SEGMENT)];
  const fed = raw.includes('|') || raw.includes('<<<') ? stdinFed(raw, segments) : () => false;
  // kind: as runnerArg answers. 'code' and 'shell' are strings a shell runs for certain; true is one it may run (a word
  // after ssh or xargs may be data, as in xargs grep "env -i")
  // #6622: what a bash -c or eval string runs holds backtick pairs bash runs too: read as written, then with them as $( )
  const followWith = (text, kind = 'code') => {
    const ticked = ticksRead(text);
    return followText(text, kind) ?? (ticked === null ? null : followText(ticked, kind));
  };
  const followText = (text, kind) => {
    if (walked.leaves) walked.follows++;
    // #4844: the seat-variable walk of env reads the words as typed, where a command string is one word
    if (kind === 'code' && envCleared(stripMessages(text, true))) return SEAT_VARS_CHANGE;
    const key = `${flat}\0${kind === 'shell'}\0${vars.get('VPS')}\0${text}`; // the reading and the deploy host change the verdict
    if (walked.has(key)) return null;
    walked.add(key);
    // A leaf that consumed no walk budget depends only on its entry state. Keep visits and budget checks for every non-leaf.
    const leaf = walked.leaves && text.length <= 2048 && JSON.stringify([depth, flat, kind, vars.get('VPS'), text]);
    if (leaf && walked.leaves.has(leaf)) return null;
    const follows = walked.follows, unsure = walked.unsure;
    // #5116: nothing else reads what script, flock or watch hand a shell, so it gets the whole seat-variable rule
    const changes = kind === 'shell' ? seatVarChangeOne(text, text, false) : null;
    if (changes) return changes;
    const why = flat ? freshEnvOne(text, hosts, role, vars.get('VPS'), depth + 1, true, walked) : freshRead(text, hosts, role, vars.get('VPS'), depth + 1, walked);
    if (!why && leaf && follows === walked.follows && unsure === walked.unsure && walked.leaves.size < 1024) walked.leaves.add(leaf);
    return why;
  };
  for (const [k, segment] of segments.entries()) {
    let seg = segment[0];
    if (finds) {
      // find goes on over braces, where a segment also ends, and over its own end mark, \; or a quoted ; (the flat reading cuts at that ; too)
      const mark = FRESH_FIND_END.exec(raw.slice(after - 1, after + 2))?.[0];
      if (/[;&|\n]/.test(raw.slice(after + (mark ? 1 : 0), segment.index))) finds = false;
      // the flat reading cuts a quoted ; in two: left in, its closing quote would pair with the next one
      else if (flat && mark && mark !== '\\;') seg = ` ${seg.slice(1)}`;
    }
    after = segment.index + seg.length;
    if (/win32_process|\bwmic\b/i.test(seg) && /\bcreate\b/i.test(seg)) return FRESH_ENV('WMI Win32_Process Create');
    if (fed(k)) {
      writes ??= varWrites(flat ? blankComments(stripped) : raw);
      while (written < writes.length && writes[written].at <= segment.index) applyWrite(vars, writes[written++]);
      const text = scriptPart(fedLines, seg);
      if (text === null) return FRESH_ENV('a printf into a shell whose output is longer than the guard reads');
      const why = text && text !== seg ? followWith(text) : null;
      if (why) return why;
    }
    const parsed = scriptPart(flat ? flatFreshWords : freshWords, seg);
    if (!parsed) continue;
    writes ??= varWrites(flat ? blankComments(stripped) : raw);
    const { tokens, w, u, names, runsQuote, cut } = parsed;
    const follow = followWith;
    // find's ; ends an action's words, so each word is read once; open: actions since the last one
    const ends = (k) => finds && shellValue(w[k]) === ';';
    let cmd = true, open = 0;
    for (let i = 0; i < w.length; i++) {
      while (written < writes.length && writes[written].at <= segment.index + tokens[i].index) applyWrite(vars, writes[written++]);
      if (finds && FRESH_FIND_EXEC.test(shellValue(w[i]))) {
        // with no ; between them each action's words run to the end of the segment: past a handful, refused unread
        if (++open > MAX_COMMANDS_PER_SEGMENT) return FRESH_ENV('more find actions with no ; between them than the guard reads');
        cmd = true; // what follows is a command of its own
        continue;
      }
      if (ends(i)) open = 0;
      // #6622: a $( ) in the word counts too, with no space in it: "$(batch)" runs batch
      let runs = /["'\\]/.test(w[i]) && (/[\s;&|]/.test(u[i]) || u[i].includes('$(')) && runsQuote(i);
      // #6927: with bash known, a double-quoted word whose every $ and backtick is escaped (\$( ), \`at\`) substitutes nothing
      // (PowerShell has no such escape, so only where the hook says bash)
      // and only when the line is one echo/printf whose output goes nowhere or to a data file (> s.sh; bash s.sh would run it)
      if (runs === 'expands' && depth === 0 && walked.bash === true && !/[$\x60]/.test(w[i].slice(1, -1).replace(/\\[\s\S]/g, ''))
        && onlyWritesText(String(command ?? ''))) runs = false;
      if (runs) {
        const why = follow(u[i].slice(gluedLength(w[i], u[i])), runs);
        if (why) return why;
      }
      if (/^[({`]$/.test(w[i])) { cmd = true; continue; }
      if (/^[)}]$/.test(w[i])) { cmd = false; continue; }
      if (!cmd) continue;
      const originalName = names[i], name = FRESH_NAME.test(originalName) ? originalName : cmdName(unhide(u[i]));
      if (ASSIGNMENT.test(u[i])) continue;
      if (u[i] === '!') continue; // cmdName takes the ! off, so the set below never saw it (#4823)
      if (name === 'find') finds = true; // (find is a wrapper too: its -exec words are a command of their own, read above)
      if (FRESH_WRAP.has(name)) {
        // Wrapper option values (xargs -a file sudo) are not command words.
        while (u[i + 1]?.startsWith('-')) {
          const opt = u[++i];
          if (FRESH_OPT_ARG.has(opt) || (name === 'xargs' && XARGS_OPT_ARG.test(opt))) i++;
        }
        continue;
      }
      if (name === 'env') {
        while (w[i + 1] && (w[i + 1].startsWith('-') || ASSIGNMENT.test(w[i + 1]))) {
          const option = u[++i];
          // env -S splits its value into the command and arguments that run
          const s = ENV_SPLIT.exec(option);
          if (s) {
            const split = option.slice(s[0].length) || (u[++i] ?? '');
            let stop = i + 1;
            while (stop < w.length && !ends(stop)) stop++;
            const why = follow([split, ...w.slice(i + 1, stop)].join(' '));
            if (why) return why;
            cmd = false;
            break;
          }
          if (ENV_OPT_ARG.test(option)) i++;
        }
        continue;
      }
      if (name === 'timeout') { while (w[i + 1]?.startsWith('-')) { if (TIMEOUT_OPT_ARG.test(u[++i])) i++; } i++; continue; }
      const spec = WRAP_SPECS.get(name);
      if (spec) {
        // #6640: its options (a value after the ones that take one), then its own arguments (chroot's root), then the command
        let pos = spec.pos, dashes = 0, options = true;
        while (i + 1 < w.length && !ends(i + 1) && !/^[(){}`]$/.test(w[i + 1])) {
          const o = u[i + 1];
          if (options && o.length > 1 && o.startsWith('-')) {
            if (o === '--') { i++; options = false; continue; }
            const how = wrapOption(spec, o, dashes++);
            if (how === 'end') break;
            i++;
            if (how === 'value') { i++; continue; }
            if (how === 'flag') continue;
            // an option the guard does not know may take the next word as its value: that word is read as the command too.
            // One count for the whole command (each read takes the rest of the segment), so the work stays linear
            const next = u[i + 1];
            if (next === undefined || next.startsWith('-') || ends(i + 1)) continue;
            walked.unsure = (walked.unsure ?? 0) + 1;
            if (walked.unsure > 4) return FRESH_ENV('more unknown options of launchers than the guard reads');
            let stop = i + 1;
            while (stop < w.length && !ends(stop) && !/^[(){}`]$/.test(w[stop])) stop++;
            const why = follow(w.slice(i + 1, stop).join(' '));
            if (why) return why;
            i++;
            continue;
          }
          if (pos > 0) { pos--; i++; continue; }
          break;
        }
        continue;
      }
      const why = freshLaunch(name, u.slice(i + 1, i + 41), hosts, role, vars);
      if (why) return FRESH_ENV(why);
      if (name === 'find') finds = true;
      // its arguments end at the next ( ) { } or backtick, where another command word may start: each word is read once
      let end = i + 1;
      while (end < w.length && !/^[(){}`]$/.test(w[end]) && !ends(end)) end++;
      const kind = name === 'watch' || STRING_RUNNERS.has(name) ? 'shell' : 'code';
      for (const code of codeStrings(name, w.slice(i + 1, end), cut)) {
        const inner = follow(code, kind);
        if (inner) return inner;
      }
      cmd = false;
    }
  }
  if (SEAT_RUNS_CODE.test(raw)) {
    if (FRESH_CODE.some((re) => re.test(raw)) || (ENV_SHORTHAND.test(raw) && !envIsCopy(raw))) return FRESH_ENV('interpreter code that gives a child an environment of its own');
    if (OS_EXEC_E.test(raw) && !/os\.environ/.test(raw)) return FRESH_ENV('os.exec*e or os.spawn*e with an environment of its own');
  }
  return null;
}
// #6622: in bash a backtick substitution inside double quotes runs, like $( ). The fresh-environment rules follow a double-quoted word that
// holds $( ) but not one that holds a backtick pair, so echo "x `at now`" started the scheduler unseen. This writes the pairs bash runs
// as $( ). It is a SECOND reading, beside the command as written, never instead of it (PR 441 review): a shape it follows wrongly can
// then only add a refusal. Single quotes stay literal; a pair outside quotes is read on its own, so a quote inside it ends nothing
// outside; comments and heredoc bodies are stepped over, except that the outer shell expands the pairs of an unquoted heredoc body, and
// a quoted body that a shell reads (bash <<'EOF') is that shell's script. PowerShell, where the backtick is the escape character, is
// not read so: only where the hook says so (any other shell, or none, is bash here: refusing a PowerShell escape costs less than
// starting the scheduler). One pass; a heredoc whose end line is missing is not one (a shift: $((1<<2))).
const TICK_HEREDOC = /<<(-?)[ \t]*(?:([\x22\x27])([\w.-]+)\2|(\\?)([\w.-]+))(?=[ \t\r\n;&|<>()]|$)/y;
const TICK_SHELL = /(?:^|[\s;&|(/])(?:(?:ba|z|da|k)?sh|ssh|source|eval|su)(?:\.exe)?(?=$|[\s;&|<>()\x27\x22])|\/dev\/stdin|\/proc\/self\/fd\/0/;
const TICK_GOES_ON = /(?:\||\\)[ \t\r]*$/;
const TICK_DEEPEST = 8;
// the closing backtick of the pair opened at i (the next one with no backslash in front of it), or -1
function tickEnd(text, i) {
  for (let end = i + 1; end < text.length; end++) {
    if (text[end] === '\\') end++;
    else if (text[end] === '\x60') return end;
  }
  return -1;
}
// the pair from i to end as $( ): the body unescaped as bash does (a double quote only where the pair stands in double quotes), and
// read the same way itself
function tickPair(text, i, end, quoted, shell, depth) {
  const raw = text.slice(i + 1, end); // most pairs hold no backslash: an 800 KB note of them is read in time (#4932)
  const body = !raw.includes('\\') ? raw : raw.replace(quoted ? /\\([\x60\\$\x22])/g : /\\([\x60\\$])/g, '$1');
  return '$(' + (depth < TICK_DEEPEST ? bashTicks(body, shell, depth + 1) : body) + ')';
}
// an unquoted heredoc body: the outer shell expands its pairs wherever they stand, quotes being plain text there. Where a shell reads the
// body as its script, what the outer shell leaves (an escaped backtick, dollar or backslash, a joined line) is then that script's text
// and is read as such (PR 441 round 2)
function tickBody(body, shell, depth, shellReads) {
  let out = '', from = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') {
      if (shellReads && (body[i + 1] === '\x60' || body[i + 1] === '$' || body[i + 1] === '\\' || body[i + 1] === '\n')) {
        out += body.slice(from, i) + (body[i + 1] === '\n' ? '' : body[i + 1]);
        from = i + 2;
      }
      i++;
    } else if (body[i] === '\x60') {
      const end = tickEnd(body, i);
      if (end < 0) break;
      out += body.slice(from, i) + tickPair(body, i, end, false, shell, depth);
      from = end + 1;
      i = end;
    }
  }
  const left = from ? out + body.slice(from) : body;
  return shellReads && depth < TICK_DEEPEST ? bashTicks(left, shell, depth + 1) : left;
}
function bashTicks(text, shell, depth = 0) {
  if (shell === 'powershell' || !text.includes('\x60')) return text;
  let out = '', from = 0, escaped = -1; // escaped: where the last character a backslash holds stands
  const modes = []; // 'q': inside double quotes; a number: the open ( ) of a $( ) still to close; nothing: plain code
  let docs = []; // the heredocs whose bodies start at the next line end
  let lines = null; // the lines of the text by what they hold (as is, and without leading tabs): read once, when first needed
  const endOf = (doc, at) => {
    if (!lines) {
      lines = [new Map(), new Map()];
      let pos = 0;
      for (const l of text.split('\n')) {
        const bare = l.endsWith('\r') ? l.slice(0, -1) : l, span = [pos, pos + bare.length];
        [bare, bare.replace(/^\t+/, '')].forEach((key, tabs) => { if (!lines[tabs].has(key)) lines[tabs].set(key, []); lines[tabs].get(key).push(span); });
        pos += l.length + 1;
      }
    }
    const list = lines[doc.tabs ? 1 : 0].get(doc.word) ?? [];
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid][0] < at) lo = mid + 1; else hi = mid; }
    return list[lo];
  };
  const put = (start, end, value) => { out += text.slice(from, start) + value; from = end; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i], top = modes[modes.length - 1];
    if (c === '\\') escaped = ++i;
    else if (c === '\x60') {
      const end = tickEnd(text, i);
      if (end < 0) break; // no closing one: none later either (it would have closed this)
      const pair = tickPair(text, i, end, top === 'q', shell, depth);
      // outside quotes the rules read the pair as it stands: it is rewritten only where something inside it was
      if (top === 'q' || pair !== '$(' + text.slice(i + 1, end) + ')') put(i, end + 1, pair);
      i = end;
    } else if (top === '{' && c === '}') modes.pop(); // #6925: a ) inside ${ } closes no $( )
    else if (c === '$' && text[i + 1] === '$') i++; // $$ is the process id, one token: a { after it is plain text, and in $$${ the pairs are $$ and ${ (PR 536 review)
    else if (c === '$' && text[i + 1] === '{') { modes.push('{'); i++; }
    else if (top === 'q') {
      if (c === '"') modes.pop();
      else if (c === '$' && text[i + 1] === '(') { modes.push(1); i++; }
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) { // bash runs no line with a quote left open: the walk is out of step (a case pattern ) it counted, #6925). Every pair after it is read
        for (let j = i + 1; j < text.length; j++) {
          if (text[j] === '\\') j++;
          else if (text[j] === '\x60') {
            const e = tickEnd(text, j);
            if (e < 0) break;
            put(j, e + 1, tickPair(text, j, e, false, shell, depth)); // as $( ) wherever it stands: the quotes round it are not known
            j = e;
          }
        }
        break;
      }
      i = end;
    } else if (c === '$' && text[i + 1] === "'") { // $'...': a backslash holds the next character, a quote too
      for (i += 2; i < text.length && text[i] !== "'"; i++) if (text[i] === '\\') i++;
    } else if (c === '"') modes.push('q');
    else if (c === '$' && text[i + 1] === '(') { modes.push(1); i++; }
    else if (c === '#' && (i === 0 || (' \t\n;&|('.includes(text[i - 1]) && escaped !== i - 1))) {
      const nl = text.indexOf('\n', i);
      if (nl < 0) break;
      i = nl - 1;
    } else if (c === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') { i += 2; continue; }
      TICK_HEREDOC.lastIndex = i;
      const h = TICK_HEREDOC.exec(text);
      if (h) docs.push({ tabs: h[1], word: h[3] ?? h[5], quoted: Boolean(h[2] || h[4]), at: i });
      i = h ? TICK_HEREDOC.lastIndex - 1 : i + 1;
    } else if (c === '\n' && docs.length) {
      let at = i + 1;
      const bodies = [];
      for (const doc of docs) {
        const end = endOf(doc, at);
        if (!end) continue;
        bodies.push({ doc, start: at, end: end[0] });
        at = end[1] + (text[end[1]] === '\r' ? 2 : 1);
      }
      if (bodies.length) {
        const header = text.slice(text.lastIndexOf('\n', docs[0].at) + 1, i);
        // a pipe or a joined line goes on after the bodies: the shell may stand there
        const next = TICK_GOES_ON.test(header) ? text.slice(at, (text.indexOf('\n', at) + 1 || text.length + 1) - 1) : '';
        const toShell = TICK_SHELL.test(header) || TICK_SHELL.test(next);
        for (const b of bodies) b.shellReads = toShell;
      }
      for (const { doc, start, end, shellReads } of bodies) {
        const body = text.slice(start, end);
        const read = !doc.quoted ? tickBody(body, shell, depth, shellReads) : shellReads && depth < TICK_DEEPEST ? bashTicks(body, shell, depth + 1) : body;
        if (read !== body) put(start, end, read);
      }
      docs = [];
      if (at > i + 1) i = at - 2; // on the line end of the last end line, so the next line is read as code
    } else if (typeof top === 'number') {
      if (c === '(') modes[modes.length - 1] = top + 1;
      else if (c === ')') { if (top === 1) modes.pop(); else modes[modes.length - 1] = top - 1; }
    }
  }
  return from ? out + text.slice(from) : text;
}
// the second reading is made only where it could find something the first did not: a command that names a launcher, a carrier or env,
// with the quotes and backslashes taken out as the walk does. The rewrite adds no name, so a long note of backticks that names none
// costs nothing (#4932). Returns the second text, or null where there is none to walk
function ticksRead(written, shell) {
  if (!written.includes('\x60')) return null;
  const read = bashTicks(written, shell);
  if (read === written) return null;
  // a name may stand only once bash has taken the escapes off a pair (a\<newline>t, b\\atch, ba\x22\x22tch): the gate looks at the second text too,
  // with its line joins taken out, as the rules read it (PR 441 round 2)
  const joined = joinLines(read);
  const named = [written, unhide(written.replace(/[\x22\x27]/g, '')), read, joined, unhide(joined.replace(/[\x22\x27]/g, ''))]
    .some((t) => FRESH_NAME.test(t) || CODE_CARRIER.test(t) || FRESH_FIND_WORD.test(t) || /(?<![\w.-])env(?![\w.-])|win32|wmic/i.test(t));
  return named ? read : null;
}
// shell: the hook's word for the shell ('bash' lets the miscount test take bash's own quoting at the top level, #6927)
const freshEnv = (raw, hosts, role = null, deployHost, shell, checked, leaves) => {
  const joined = joinLines(raw);
  const read = (text) => {
    if (checked?.has(text)) return null;
    const why = freshRead(text, hosts, role, deployHost, 0, Object.assign(new Set(), { bash: shell === 'bash', leaves, follows: 0 }));
    if (!why && checked && checked.size < 256) checked.add(text);
    return why;
  };
  return read(raw) ?? (joined === raw ? null : read(joined));
};
// #6375: the body of a quoted heredoc a script interpreter reads (#4949's header) is that language's text: `batch = 15` or a
// TypeScript string holding delete process.env[X] there is data, no scheduler and no child. Only a body that can start no process
// is skipped; any other is read as before, so a string the script runs is still judged. Python: every import is of a module
// below, and no word reaches another module or code (os, also as pathlib.os; sys.modules; a dunder; getattr; eval; a frame's
// f_builtins ...). Node, deno, bun, ruby and perl bodies are always read (review N2: JS reaches Function by too many spellings,
// computed destructuring keys and property descriptors among them, for a list of words to hold).
// Words are cut at _ too (asyncio.create_subprocess_exec names subprocess); db.execute is no exec
// (modules that run code or commands of their own are left out: uuid, string's Formatter, operator, typing, dataclasses). sys only
// as a plain import sys, and only its argv, exit and standard streams: sys._getframe() reaches the builtins and sys.path decides
// what a later import loads. help() and license() start a pager. A name imported from a module is held to the same words
// (from pathlib import os as q). Every import comes before any other statement: a module the script writes
// (open("json.py", "w")) and then imports would run that text
const PY_SAFE_MODULE = /^(?:pathlib|sys|re|json|textwrap|collections|itertools|functools|datetime|math|difflib|glob|fnmatch|csv|hashlib|base64|io|unicodedata|random|time|decimal|copy|pprint|enum|tomllib)$/;
const PY_REACH = /(?<![A-Za-z0-9])(?:os|posix|nt|sys(?!\.(?:argv|exit|stdout|stderr|stdin)(?![A-Za-z0-9]))|subprocess|pty|ctypes|importlib|builtins|modules|getattr|setattr|globals|locals|vars|eval|exec|compile|breakpoint|help|license|credits|copyright|gi_frame|f_builtins|f_globals|f_locals|tb_frame|cr_frame|ag_frame|system|popen|spawn\w*|fork\w*|multiprocessing|pydoc|webbrowser|runpy|pickle|marshal|code|codeop|types|platform|shutil)(?![A-Za-z0-9])|__/i;
const PY_IMPORT_LINE = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+)?import(?![\w.])(.*)$/;
const PY_IMPORT_WORD = /(?<![\w.])import(?![\w.])/;
const PY_HEADER = new RegExp(String.raw`(?:^|&&)[ \t]*${PYTHON_SCRIPT}(?![\w.-])`);
// python code that can start no process: the statements (cut at ; and line ends) that import come before every other one
// (an import word anywhere else, if x: import y or inside a string, counts as a late import). The reach words are looked for in
// every statement but the imports, whose names are checked as modules
// A coding cookie on any comment line (# coding: utf-7, -*- coding: x -*-, vim's fileencoding=) or a byte order mark: python
// decodes the source by it, and UTF-7 writes import os as +AGkAbQBwAG8AcgB0ACAAbwBz-, so no word would be seen (review C1).
// Python reads a cookie on lines 1 and 2 only; any line is simpler and costs nothing real. encoding="utf-8" in code is no comment
const PY_COOKIE = /^[ \t\f\v]*#[^\n\r]*coding[:=]|\uFEFF/m;
// review C2: python reads identifiers as NFKC (fullwidth ｏｓ, bold 𝐨𝐬, _＿class_＿ name os, system and __), so a body with any
// character outside printable ASCII (tab, CR, LF, FF aside) is read as written. One test, linear
const PY_NOT_ASCII = /[^\x20-\x7e\t\r\n\f]/;
function pyRunsNothing(code) {
  if (PY_COOKIE.test(code) || PY_NOT_ASCII.test(code)) return false;
  let other = false;
  for (const statement of code.split(/[;\n]/)) {
    if (!/\S/.test(statement) || /^[ \t]*#/.test(statement)) continue;
    const m = PY_IMPORT_LINE.exec(statement);
    if (!m) {
      if (PY_REACH.test(statement) || PY_IMPORT_WORD.test(statement)) return false;
      other = true;
      continue;
    }
    if (other) return false;
    const [, from, names] = m;
    if (from) {
      if (!PY_SAFE_MODULE.test(from.split('.')[0]) || from.split('.')[0] === 'sys' || PY_REACH.test(names)) return false;
    } else if (!names.replace(/#.*/, '').split(',').map((n) => n.trim()).every((e) => { const name = e.split(/[ \t.]/)[0]; return PY_SAFE_MODULE.test(name) && (name !== 'sys' || e === 'sys'); })) return false;
  }
  return true;
}
const scriptRunsNothing = (split) => PY_HEADER.test(split.header) && pyRunsNothing(split.body);
// #6375: a code string python is given (python3 -c '...') that can start no process, by the same rules as a script heredoc's
// body. Any other program, flag or language (node -e too, review N2): false
const PY_NAME = /^(?:python[\d.]*|py|pypy3?)$/;
const codeRunsNothing = (head, flag, code) => PY_NAME.test(head ?? '') && /^-[A-Za-z]*c$/.test(flag) && pyRunsNothing(code);
const freshEnvOutsideScript = (raw, hosts, role, deployHost, shell) => {
  const split = scriptBody(raw, false, true);
  return freshEnv(split && scriptRunsNothing(split) ? split.outside : raw, hosts, role, deployHost, shell);
};
const FRESH_ENV = (what) => `starting a process with a fresh environment (${what}): another user (sudo, su), a login to this machine, a scheduler (at, cron, systemd-run, schtasks, launchctl), WSL, WMI, or a pane that tmux, screen or herdr starts or types into gives it an environment without CB_ROLE and CB_AGENT, so it runs outside the seat with the dangerous-command rules only. Run the command in this pane itself; for a change to how your seat runs: cb ask`;

// #4669: a shell script the seat runs (bash x.sh, ./x.sh, source x.sh, pwsh -File x.ps1, cmd /c x.cmd, x.cmd) is read
// through the shim's readScript and its text judged for the seat-variable and fresh-environment rules. Interpreter files
// (node x.js, python x.py) are not read: tests spawn children with their own env on purpose.
const SCRIPT_EXT = /\.(?:sh|bash|zsh|ksh|fish|ps1|psm1|cmd|bat)$/i;
const SCRIPT_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const SCRIPT_LEAD = new Set(['nohup', 'time', 'exec', 'command', 'nice', 'builtin']);
const pathWord = (w) => w.replace(/["']/g, '');
// (#7341: ~/x is the home folder's whatever the cd before it, as /x is)
const scriptPath = (base, p) => !base || /^(?:[a-z]:|[\\/]|~(?:[\\/]|$))/i.test(p) ? p : `${base}/${p}`;
const FEEDS = new Set(['cat', 'get-content', 'gc', 'head', 'tail']);
const TOO_MANY_SCRIPTS = 'shell script traversal exceeds the guard limit (32 files): split the command';
// #7238: a script word with variables: its text when each name holds a literal the command set (f=x.sh; bash "$f", a few passes deep:
// d=lib; f=$d/x.sh), LOOP_WORD when one is a for loop's name over literal words, null when the guard cannot know it ($1, $(..), a name the
// command did not set to a literal, any other expansion). Single-quoted text is no reference. env(name): in a fresh shell, a name the line
// never binds is the seat's inherited environment (#6946, the lead's ruling on #7238): allowed and unread, like a loop's name. Not inside a
// value another name was set to (g=$f is a binding to something unread)
const SCRIPT_REF = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
// #7242: one loop's name in the word gives an array (the word once for each of the loop's words); two loops, or a loop's name inside another
// value, are LOOP_WORD (allowed, unread)
const LOOP_MARK = '\x02';
function fillScriptWord(word, raw, vars, env, depth = 0) {
  const live = raw.replace(/'[^']*'/g, '');
  if (!/[$\x60]/.test(live)) return word;
  if (depth > 3 || /\x60|\$\(|\$\{(?![A-Za-z_]\w*\})|\$(?![A-Za-z_{])/.test(live)) return null;
  let opaque = false, unknown = false, loopName = null, loopWords = null;
  const text = word.replace(SCRIPT_REF, (all, braced, bare) => {
    const name = braced ?? bare, value = vars.get(name);
    if (typeof value === 'string' && value.startsWith(LOOP_WORD)) {
      if (loopName !== null && loopName !== name) opaque = true;
      else { loopName = name; loopWords = value.split('\x01').slice(1); }
      return LOOP_MARK;
    }
    if (value === undefined && depth === 0 && env(name)) { opaque = true; return all; }
    if (typeof value !== 'string' || value === UNKNOWN_HOST) { unknown = true; return all; }
    const filled = fillScriptWord(value, value, vars, env, depth + 1);
    if (filled === null) unknown = true;
    else if (typeof filled !== 'string' || filled === LOOP_WORD) opaque = true;
    return typeof filled === 'string' ? filled : all;
  });
  if (unknown) return null;
  if (opaque) return LOOP_WORD;
  return loopWords === null ? text : loopWords.map((w) => text.replaceAll(LOOP_MARK, w));
}
const BLOCK_LEAD = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until']);
function scriptCalls(command, base = '', deployHost, depth = 0, unread = null) {
  if (depth > 8) throw new Error('shell commands nested deeper than the guard reads: split the command');
  const out = [];
  // #7238: an unquoted ${f} is cut at its brace by the segment split: read as $f when no word character follows (the ${f}x kept cut stays unread)
  const text = ((t) => (unread ? t.replace(/\$\{([A-Za-z_]\w*)\}(?!\w)/g, (_all, name) => `$${name}`) : t))(blankComments(stripMessages(String(command ?? ''))));
  const vars = new Map(deployHost === undefined ? [] : [['VPS', deployHost]]);
  const writes = varWrites(text);
  let cwd = base, feed = [], lastEnd = 0, written = 0, forgot = false, bareNames = null;
  // #7238: a name no statement of the line binds in any way (no write, no bare word of its own, no ${n:=}), in a fresh shell, with no source or eval before
  const environment = (name) => unread?.fresh === true && !forgot && !vars.has(name) && !SH_DEFAULT_SET.test(text)
    && !(bareNames ??= new Set(text.match(SH_BARE_NAME) ?? [])).has(name);
  for (const m of text.matchAll(SEGMENT)) {
    const seg = m[0], piped = /^\|&?$/.test(text.slice(lastEnd, m.index));
    lastEnd = m.index + seg.length;
    if (!piped) feed = [];
    while (written < writes.length && writes[written].at <= m.index) {
      if (writes[written].key === '*') forgot = true;
      applyWrite(vars, writes[written++]);
    }
    let vps = vars.get('VPS'); // this command's: a VPS= prefix sets it for this one alone
    const raw = seg.match(WORD) ?? [], w = raw.map(pathWord);
    const prefix = (word) => { const set = /^VPS=([\s\S]*)$/.exec(word ?? ''); if (set) vps = sshValue('VPS', set[1], vps); };
    const add = (p, via, checkOnly = false, rawWord = p) => {
      if (!p) return;
      if (/[$\x60]/.test(p)) {
        const filled = fillScriptWord(p, rawWord, vars, environment);
        if (filled === null && !checkOnly) unread?.push(p); // #7238 (bash -n reads and runs nothing)
        if (filled === null || filled === LOOP_WORD) return;
        if (Array.isArray(filled)) { // #7242: a glob or brace word cannot be read: it stays allowed unread
          for (const w of filled) if (w && !/[$\x60*?[{]/.test(w)) add(w, via, checkOnly);
          return;
        }
        p = filled;
      }
      if (/[$\x60*?]/.test(p)) return;
      if (out.length >= 32) throw new Error(TOO_MANY_SCRIPTS);
      // #7046: bash file.sh is bash text whatever shell the hook named, including none.
      // PR 618 review: checkOnly marks a script a shell is given with -n (bash -n x.sh): read, never run
      out.push({ path: scriptPath(cwd, p), cwd, deployHost: vps, ...(via === 'bash' ? { shell: 'bash' } : {}), ...(checkOnly ? { checkOnly } : {}) });
    };
    let i = 0;
    for (;;) {
      const n = cmdName(w[i] ?? '');
      if (ASSIGNMENT.test(w[i] ?? '')) prefix(w[i++]);
      else if (SCRIPT_LEAD.has(n) || BLOCK_LEAD.has(n)) i++; // (#7242: a loop's body is read too)
      else if (n === 'env') {
        for (i++; w[i] && (w[i].startsWith('-') || ASSIGNMENT.test(w[i])); i++) {
          const option = unquote(raw[i]), s = ENV_SPLIT.exec(option);
          if (s) {
            const split = option.slice(s[0].length) || unquote(raw[++i] ?? '');
            out.push(...scriptCalls([split, ...raw.slice(i + 1)].join(' '), cwd, vps, depth + 1));
            if (out.length > 32) throw new Error(TOO_MANY_SCRIPTS);
            i = w.length;
          } else if (ENV_OPT_ARG.test(w[i])) i++;
          else prefix(w[i]);
        }
      } else if (n === 'timeout') { for (i++; w[i]?.startsWith('-'); i++) if (TIMEOUT_OPT_ARG.test(w[i])) i++; i++; }
      else if (/^\d*<(?!<)/.test(w[i] ?? '')) i += /^\d*<$/.test(w[i]) ? 2 : 1; // a redirect before the command
      else break;
    }
    if (i >= w.length) continue;
    const n = cmdName(w[i]), a = w.slice(i + 1, i + 41);
    if (n === 'cd' || n === 'set-location' || n === 'sl') {
      const p = a.find((x) => x !== '--' && x !== '-LiteralPath' && x !== '-Path');
      if (p && !/[$`*?]/.test(p)) cwd = scriptPath(cwd, p);
      continue;
    }
    if (FEEDS.has(n)) { feed = a.filter((x) => !x.startsWith('-')).map((p) => ({ path: scriptPath(cwd, p), cwd, deployHost: vps })); continue; }
    if (n === 'source' || n === '.' || n === 'call') { add(a[0], undefined, false, raw[i + 1]); continue; }
    if (SCRIPT_SHELLS.has(n)) {
      if (piped) { out.push(...feed); feed = []; }
      for (const r of seg.matchAll(/(?:^|\s)0?<[ \t]*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g)) add(pathWord(r[1]), n);
      let checkOnly = false;
      for (let j = 0; j < a.length; j++) {
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a[j])) { // the code it is given may run a script too
          let c = j + 1;
          while (a[c]?.startsWith('-')) c++;
          if (a[c] !== undefined) out.push(...scriptCalls(unquote(raw[i + 1 + c]), cwd, vps, depth + 1));
          if (out.length > 32) throw new Error(TOO_MANY_SCRIPTS);
          break;
        }
        if (/^[-+]O$|^[-+]o$|^--(?:rcfile|init-file)$/.test(a[j])) { j++; continue; }
        if (/^[-+]/.test(a[j])) { if (/^-[A-Za-z]*n[A-Za-z]*$/.test(a[j])) checkOnly = true; continue; }
        if (/^\d*[<>]/.test(a[j])) break;
        add(a[j], n, checkOnly, raw[i + 1 + j]);
        break;
      }
    } else if (n === 'pwsh' || n === 'powershell') {
      const f = a.findIndex((x) => /^[-/]f(?:ile)?$/i.test(x));
      if (f >= 0) add(a[f + 1]); else if (a[0] && SCRIPT_EXT.test(a[0])) add(a[0]);
    } else if (n === 'cmd') {
      const c = a.findIndex((x) => /^\/[ck]$/i.test(x));
      if (c >= 0 && a[c + 1] && SCRIPT_EXT.test(a[c + 1])) add(a[c + 1]);
    } else if (SCRIPT_EXT.test(w[i]) || /^\.{1,2}[\\/]/.test(w[i])) add(w[i]);
  }
  return out;
}
export const scriptRuns = (command) => scriptCalls(command).map((call) => call.path);
// #7238: a shell, source or . given a variable as its script runs a file the guard never read. The ruling: refused for a role that cannot
// merge unless the same command binds the name to a literal (f=x.sh; bash "$f", read as any named script is) or to the words of a for loop
// over literals (for f in tests/*.sh; do bash "$f"; done). A cheap look first, then one pass of scriptCalls; its limits (too many or too
// deep) are left to the readScript walk, which reports them as it did
const SCRIPT_RUN_HINT = /(?:^|[^\w.$\/\\-])(?:(?:ba|z|da|k|mk|a|fi)?sh|source|\.)(?:\.exe)?(?![\w.\/\\-])/;
function unreadScriptFile(command, deployHost, freshShell) {
  if (!/[$\x60]/.test(command) || !SCRIPT_RUN_HINT.test(command)) return null;
  const unread = [];
  unread.fresh = freshShell === true;
  try { scriptCalls(command, '', deployHost, 0, unread); } catch { return null; }
  return unread.length === 0 ? null : `running ${unread[0].slice(0, 120)}: a script named by a variable the command does not set to a literal path is one the guard cannot read before it runs. Set the variable to the file's path in the same command (f=x.sh; bash "$f"), loop over literal words (for f in tests/*.sh; do bash "$f"; done), or name the file`;
}
// as bash tells a binary from a script: a NUL byte before the first newline, and no #! line. A reader that cannot look
// says text, so the limit still holds
function binaryFile(f, fs) {
  if (typeof fs.openSync !== 'function') return false;
  const head = Buffer.alloc(8192);
  const fd = fs.openSync(f, 'r');
  let n;
  try { n = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  const start = head.subarray(0, n), nul = start.indexOf(0), line = start.indexOf(10);
  return start.toString('latin1', 0, 2) !== '#!' && nul >= 0 && (line < 0 || nul < line);
}
// a shell given -n (bash -n x.sh) reads its script and runs nothing: that statement, to its end, is taken out where runs are looked for
const SH_CHECK_ONLY = /\b(?:ba|z|da|k)?sh[ \t]+-n\b[^\n;&|]*/g;
/** The shims' readScript: a missing file is null; an existing script beyond the read limit fails closed. */
export function scriptReader(cwd, fs) {
  return (p) => {
    let f, st;
    // #5208: a script on a network share can stall a read for minutes: not read, so the command is refused
    if (/^[\\/]{2}[^\\/?.]/.test(String(p)) || /^[\\/]{2}[^\\/?.]/.test(String(cwd ?? ''))) throw new Error('a script on a network path (//host or \\host) is not read by the guard: copy it into the workspace first');
    // PR 618 review: a leading ~ is the home folder (the shim's homedir, else HOME or USERPROFILE), not a folder named ~ under the cwd.
    // With no home known it stays as written: read as missing, so refused (fail closed)
    const home = typeof fs.homedir === 'function' ? fs.homedir() : (process.env.HOME || process.env.USERPROFILE || '');
    const at = home && /^~(?=$|[\\/])/.test(String(p)) ? home + String(p).slice(1) : p;
    try {
      f = fs.resolve(cwd || '.', at);
      st = fs.statSync(f);
    } catch { return null; }
    if (!st.isFile()) return null;
    if (st.size > 256 * 1024) {
      if (!SCRIPT_EXT.test(f) && binaryFile(f, fs)) return ''; // a large program is not a script. '' is read and allowed; null would be "cannot read" (#4852)
      throw new Error('shell script exceeds the guard read limit (256 KB): split it before running');
    }
    return fs.readFileSync(f, 'utf8');
  };
}

const SEAT_VARS_CHANGE = 'changing CB_ROLE or CB_AGENT (assigning, unsetting or removing either, or clearing the environment with env -i or the like): those two variables are what make this pane a seat, so a command or a child CLI (codex exec, opencode run, claude -p, agy) started without them runs with the dangerous-command rules only, and the guard installer would run. Reading them is fine (echo $CB_ROLE). CB_CAPS (the seat\'s capabilities, #6854) and CB_OPENCODE2_ACTIVE, the mark of a running OpenCode 2.x seat, are held the same way. A test that needs other values sets them in its own child\'s env inside the test file. Only changing the text of a file? Use your file editing tool: a script run from the shell is judged as code, its quoted strings too, so an ordinary word there (unset, env:) can read as this. A change to your seat: cb ask';
const SEAT_VARS_IN_SCRIPT = 'a script body was read as shell: the guard judges an inline script (a python or node heredoc, -c or -e) as commands, its quoted strings too, and words in this one (unset, export, set, del, env: and the like) read as changing the variables that make this pane a seat, though the command names neither. Nothing ran. Only changing the text of a file? Use your file editing tool. A script that must change its environment: cb ask';
const STARTUP_NAMES = ['.profile', '.bashrc', '.bash_aliases', '.bash_profile', '.bash_login', '.bash_logout', '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout'];
const HOME_STARTUP_NAME = '\\.(?:' + STARTUP_NAMES.map((name) => name.slice(1)).join('|') + ')';
const PS_PROFILE_NAME = String.raw`(?:[\w.-]{1,128}_)?profile\.ps1`;
const PATH_START = String.raw`(?:^|[\s"'=:(>,\x60])`;
const SEP = String.raw`[\\/]+`;
const USER_PS_DIR = String.raw`(?:Documents${SEP}(?:Windows)?PowerShell|\.config${SEP}powershell)`;
const SYSTEM_PS_DIR = String.raw`(?:[a-z]:${SEP}(?:Program Files(?: \(x86\))?${SEP}PowerShell${SEP}[\w.-]+|Windows${SEP}(?:System32|SysWOW64)${SEP}WindowsPowerShell${SEP}v1\.0)|${SEP}(?:opt|usr${SEP}local)${SEP}microsoft${SEP}powershell${SEP}[\w.-]+)`;
const USER_HOME = String.raw`(?:[a-z]:)?${HOME}|~[\w.-]+${SEP}`;
// #7103: ~/.ssh (authorized_keys grants a login, config's ProxyCommand and LocalCommand run commands) is fenced like a startup file:
// the folder, trailing dots, and anything below it. .sshd-notes is not it.
const SSH_PATH = String.raw`\.ssh\.*(?:${SEP}[^\s"';&|)<>,` + TICK + String.raw`]*)?`;
const STARTUP_LOCATION = new RegExp(PATH_START + String.raw`(?:(?:${USER_HOME})${HOME_STARTUP_NAME}|(?:${USER_HOME})${SSH_PATH}|(?:(?:${USER_HOME})?${USER_PS_DIR}|${SYSTEM_PS_DIR})${SEP}${PS_PROFILE_NAME}|\$\{?profile\}?(?:\.(?:AllUsers|CurrentUser)(?:AllHosts|CurrentHost))?)` + FENCE_END, 'i');
const STARTUP_FILE = new RegExp(FENCE_LEAD + `(?:${HOME_STARTUP_NAME}|${PS_PROFILE_NAME}|${SSH_PATH})` + FENCE_END, 'ig');
const STARTUP_HINT = /profile|\.bash|\.z(?:sh|log)|\.ssh/i;
const CHANGES_PATH = /(?:^|[\s;&|()\\/])(?:cd|chdir|pushd|popd|(?:set|push|pop)-location|sl|ln)(?![\w.-])/i;
const DIRECTORY_OPTION = new RegExp(String.raw`(?:^|\s)(?:-[0iv]*C|(?:${ENV_LONG_CHDIR}|--directory)(?=[=\s]|$))`);
// #7103: the ssh git is told to run (GIT_SSH_COMMAND=ssh -i ~/.ssh/id git fetch, git -c core.sshCommand=ssh -i ~/.ssh/k fetch) reads its key: the
// word is dropped from the path check, so #4661 and #4729 stay open. Read on words (quotes, and ; & | ( as they are typed), not on the raw text
// (PR 660 review, R2: a regex kept leaking through a quoted ; or a word that merely ends in sshCommand=): only a leading assignment of
// GIT_SSH_COMMAND, or the word after -c of a git command, and only when its whole value is ssh with options, none of them a shell character
const SSH_ONLY = /^ssh(?:[ \t]+(?:-[A-Za-z]\S*(?:[ \t]+[^\s-]\S*)?|\d+))*$/;
const sshOnly = (raw) => {
  const v = /^(["'])([\s\S]*)\1$/.exec(raw)?.[2] ?? raw;
  // a backslash is a Windows path separator ($USERPROFILE\.ssh\k) unless it escapes a shell character or ends the value
  return !/[;&|<>\x60\n\r()"']|\\[;&|<>\x60()"'\s$\\]|\\$/.test(v) && !/^["']|["']$/.test(raw.slice(1, -1)) && SSH_ONLY.test(v);
};
function dropGitSshCommand(text) {
  if (!/(?:GIT_SSH_COMMAND|core\.sshCommand)=|\b(?:scp|sftp|rsync)\b/.test(text)) return text;
  let out = '', i = 0, command = true, git = false, prev = '', prog = '';
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (/\s/.test(c) || ';&|('.includes(c)) { if (c === '\n' || ';&|('.includes(c)) { command = true; git = false; prev = ''; } out += c; i++; continue; }
    let j = i;
    while (j < n && !/[\s;&|()<>]/.test(text[j])) {
      const d = text[j];
      if (d === '"' || d === "'") { const e = text.indexOf(d, j + 1); j = e < 0 ? n : e + 1; } else j += d === '\\' ? 2 : 1;
    }
    j = Math.min(j, n);
    if (j === i) { out += c; i++; continue; } // < > ) on their own
    const word = text.slice(i, j);
    let kept = word;
    const assign = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(word);
    if (command && assign) { if (assign[1] === 'GIT_SSH_COMMAND' && sshOnly(assign[2])) kept = 'GIT_SSH_COMMAND=x'; }
    else if (command) { command = false; prog = cmdName(word); git = prog === 'git'; }
    else if (git && prev === '-c' && word.startsWith('core.sshCommand=') && sshOnly(word.slice(16))) kept = 'core.sshCommand=x';
    // scp and sftp -i/-F name the key or config they read (R2, MEDIUM); rsync -e names the ssh it runs, as GIT_SSH_COMMAND does
    else if ((prog === 'scp' || prog === 'sftp') && (prev === '-i' || prev === '-F') && /\.ssh/.test(word)) kept = 'x';
    else if (prog === 'rsync' && prev === '-e' && sshOnly(word)) kept = 'x';
    prev = word;
    out += kept; i = j;
  }
  return out;
}
function startupPath(text, relativeUnknown, cwd) {
  if (!STARTUP_HINT.test(text)) return false;
  if (STARTUP_LOCATION.test(text)) return true;
  for (const match of text.matchAll(STARTUP_FILE)) {
    // A literal directory distinguishes a fixture from a startup file. A bare name or an unresolved parent cannot.
    if (!/[\\/]/.test(match[0][0])) return true;
    let from = match.index;
    while (from > 0 && !/[\s"'=;&|<>]/.test(text[from - 1])) from--;
    const parent = text.slice(from, match.index);
    if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(parent)) {
      if (relativeUnknown) return true;
      if (cwd && STARTUP_LOCATION.test(canonical((parent + match[0]).replace(/\\/g, '/'), cwd))) return true;
    }
    if (!parent || /[\x24%!*?\[\]{}`()]|(?:^|[\\/])\.{1,2}$/.test(parent)) return true;
  }
  return false;
}
const FENCE = 'the fence (#4345): shell startup files, ~/.ssh (authorized_keys, config, keys: #7103), the hook settings (.claude/settings*.json), the .claude folder itself, ~/.claude-board (the guard, the runner config) and the other agents\' hook and config files (~/.codex hooks.json and *.toml, .agents/hooks.json, ~/.gemini, opencode.json, tui.json, an OpenCode folder\'s cli.json, OpenCode plugins, its home config folder and machine-wide folder, the folder $XDG_CONFIG_HOME names, any .pi folder, any .grok folder, the one $GROK_HOME names and /etc/grok, .cursor/hooks.json and .cursor/mcp.json) are Ahmed\'s; a squad seat never writes them or runs the guard installer. Reading them is fine. A change there is his: cb ask';
// a hidden spelling as plain text: quote pairs and a backslash between letters go (only ever an extra test: the
// original is tested too, so a Windows path keeps its separators)
const unhide = (t) => t.replace(/""|''/g, '').replace(/(?<=[a-z])\\(?=[a-z])/gi, '');
// review 68-I2: /./ and seg/../ folded, so ~/.codex/./hooks.json and ~/.codex/x/../hooks.json name the file they reach
// (bounded: a few passes, each linear)
// #4551 (review 68-m3): a segment of three or more dots goes too (Windows drops a segment's trailing dots, so
// ~/.codex/.../hooks.json is ~/.codex/hooks.json there)
// seg/../ folded, in one pass. A segment starts after a separator, a blank, a quote, = : ( or >. #4813: as one regex
// with a lookbehind it tried each of those starts and rescanned the run from every one, quadratic on a long $($($( run
// (27 s on 150 KB, past the hook's timeout, which counts as allow). Here each run is taken once, and only a run that
// /.. follows is looked into, for its first start.
const SEG_RUN = /[^\\/\s"';&|)>]+/g;
const SEG_UP = /[\\/]+\.\.(?:[\\/]+|(?=[\s"';&|)>]|$))/y;
const BEFORE_SEG = /[\\/\s"'=:(>]/;
export function foldUp(s) {
  if (!s.includes('..')) return s; // most commands: nothing to fold
  let out = '', done = 0;
  SEG_RUN.lastIndex = 0;
  for (let run; (run = SEG_RUN.exec(s));) {
    const end = SEG_RUN.lastIndex;
    SEG_UP.lastIndex = end;
    if (!SEG_UP.test(s)) continue;
    let from = run.index;
    while (from < end && from > 0 && !BEFORE_SEG.test(s[from - 1])) from++;
    const left = s.slice(from, Math.min(end, from + 3));
    if (from === end || left === '.' || left === '..') continue; // no start in it, or . and .. themselves
    out += s.slice(done, from);
    done = SEG_RUN.lastIndex = SEG_UP.lastIndex;
  }
  return done ? out + s.slice(done) : s;
}
const fold = (t) => {
  let s = t.replace(/(?<=[\\/])\.{3,}(?:[\\/]+|(?=[\s"';&|)>]|$))/g, '').replace(/(?<=[\\/])(?:\.[\\/]+)+/g, '');
  for (let i = 0; i < 8; i++) {
    const n = foldUp(s);
    if (n === s) break;
    s = n;
  }
  return s;
};
// #4551 (review 68-m3): an NTFS stream suffix names the file or folder itself (hooks.json::$DATA is hooks.json's main
// stream, .codex::$INDEX_ALLOCATION or .codex:$I30:$INDEX_ALLOCATION the folder), and a shell that expands $DATA to
// nothing leaves hooks.json:: behind
const noStream = (t) => t.replace(/:(?:\$I30)?:(?:\$(?:DATA|INDEX_ALLOCATION))?(?=[\\/\s"';&|)>]|$)/gi, '');
// #5166: and with its quote marks gone, as the shell reads a word whose quote pair ends inside it (".cl"aude is .claude)
// (a $ before a quote is bash's locale or ANSI-C quoting and goes with it; a backtick is PowerShell's escape, which drops from a name)
const noEscapes = (t) => t.replace(/\\(?=[a-z])/gi, ''); // (\a is a: "."\agents is .agents)
const noQuotes = (t) => t.replace(/\$?["'`]/g, '');
const forms = (t) => {
  const u = unhide(t), n = noStream(t), q = noQuotes(t), e = noEscapes(q), out = [t, u, fold(t), fold(u), n, fold(n), noStream(fold(u))];
  if (q !== t) out.push(q, fold(q), unhide(q), fold(unhide(q)));
  if (e !== t) out.push(e, fold(e)); // (a backslash before a letter drops with or without a quote in the word)
  return out;
};
const systemPath = (t) => forms(t).some((f) => SYSTEM_FENCE.test(f));
const matchesFence = (t, relativeUnknown, cwd) => forms(dropGitSshCommand(t)).some((f) => XDG_VALUE.test(f) || startupPath(f, relativeUnknown, cwd) || FENCE_PATH.test(f) || AGENT_FENCE.test(f) || HOME_AGENT_FENCE.test(f) || SYSTEM_FENCE.test(f));
const fencePath = (t) => matchesFence(t, false);
// also: a relative name that is in the fence from where the shell is
function redirects(seg, anyTarget, guardedPath, also = null) {
  for (const re of [REDIRECT_TARGET, ARROW_TARGET]) {
    for (const m of seg.matchAll(re)) {
      const target = m[1] ?? '';
      if (!target || target.startsWith('&') || NULL_DEVICE.test(target)) continue;
      if (anyTarget || guardedPath(` ${target}`) || also?.(target)) return true;
    }
  }
  return false;
}
// Stripping only removes text, so a raw command naming neither a fence path nor the installer cannot name one stripped:
// skip the second stripMessages (the costly step on big heredocs) for nearly every command.
// #5112: .agents and opencode also with quotes or a backslash between their letters, which unhide takes out
// ($ before a quote is bash's locale quoting and a backtick is PowerShell's escape: both sit inside a name too)
const HINT_GAP = String.raw`[\x22\x27\\$\x60]*`; // any number: linear, since a letter or a ~ follows every gap
const splitName = (name) => [...name].join(HINT_GAP);
const GEMINI_HINT = new RegExp(splitName('gemini') + '|gemini~\\d', 'i'); // #5171: a .gemini a cd may enter
const RAW_HINT = new RegExp(String.raw`\.${HINT_GAP}c[\w.\\\x22\x27*?[-]*|claude~\d|codex~\d|openco~\d|[._]${HINT_GAP}${splitName('agents')}|${splitName('agents')}${HINT_GAP}~\d|${splitName('gemini')}|${splitName('opencode')}|XDG_CONFIG_HOME|PI_CODING_AGENT_DIR|${splitName('tui')}${HINT_GAP}\.${HINT_GAP}${splitName('json')}|${splitName('programdata')}|progra~\d|${splitName('allusersprofile')}|all\\? users|\.${HINT_GAP}p${HINT_GAP}i|pi~\d|\.${HINT_GAP}g${HINT_GAP}r|grok~\d|GROK_HOME|${splitName('grok')}|\.${HINT_GAP}(?:b${HINT_GAP}a|z${HINT_GAP}[slp])|${splitName('profile')}|\.${HINT_GAP}s${HINT_GAP}(?:s${HINT_GAP}(?:h|[*?[])|[*?[])`, 'i');
// #5094: a redirect's target is one shell word however it is spelled, so a blank or a separator inside its quotes ends
// nothing, and redirects() above sees only its first piece. These read the word as a shell puts it together.
// A command inside a single-quoted string gets its own single quotes by closing that string, writing one, and opening
// it again ('\'', '"'"', '$'\''', or \' inside $'..'). Each of those is read as MARK too, a quote only it closes
const MARK = '\x01';
const QUOTE_IDIOM = /\x27(?:\\\x27|\x22\x27\x22|\$\x27\\\x27\x27)\x27/g;
const ESCAPED_QUOTE = /\\\x27/g;
// Quoted a level or more further down, a quote is a run of backslashes and quotes: \" and \\\", '\\'' inside "...", and
// in PowerShell a doubled quote. Each run is read as one mark, MARK2 for double quotes, in a view of its own
const MARK2 = '\x02';
const SINGLE_RUN = /[\\\x27]{2,}/g;
const DOUBLE_RUN = /[\\\x22]{2,}/g;
// 1: a single quote, 2: a double quote, 3: MARK, 4: MARK2, 0: no quote. The curly ones quote in PowerShell only: to bash
// they are plain characters
const quoteKind = (c, bash) => (c === '\x27' || (!bash && c >= '\u2018' && c <= '\u201b') ? 1
  : c === '\x22' || (!bash && c >= '\u201c' && c <= '\u201e') ? 2 : c === MARK ? 3 : c === MARK2 ? 4 : 0);
const WORD_STOP = /[ \t\r\n;&|<>()]/;
const BASH_ESCAPED = /^[\x22\x24\x5c\x60]/; // what a \ escapes inside "...": before anything else it stays (C:\Users)
// past the ) that closes the $( at i; a ) inside quotes closes nothing
function pastSubstitution(text, i, esc) {
  let j = i + 2;
  for (let depth = 1, quote = ''; j < text.length && depth; j++) {
    const c = text[j];
    if (c === esc && quote !== '\x27') j++;
    else if (quote) { if (c === quote) quote = ''; }
    else if (c === '\x22' || c === '\x27') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
  }
  return Math.min(j, text.length);
}
// the word from `from`: esc is the shell's escape (bash's \ or PowerShell's backtick), outer the quote that holds the
// redirect itself (bash -c "echo > x"), which ends the word; inside that quote an escaped " (PowerShell: a doubled quote
// too) opens a quote of the inner command. word is null when it was spelled plainly (redirects() has read it); read is
// how far it looked
function targetWord(text, from, esc, outer) {
  const n = text.length, bash = esc === '\\';
  let i = from, far = from, word = '', spelled = false;
  while (text[i] === ' ' || text[i] === '\t') i++;
  while (i < n) {
    let c = text[i];
    // the first character of the pair that opens, and closes, a quote inside the outer one
    const lead = outer && text[i + 1] === outer && ((c === esc && outer === '\x22') || (!bash && c === outer)) ? c : '';
    if (lead) c = text[++i];
    else if (c === outer || WORD_STOP.test(c)) break;
    if (!lead && c === esc) {
      if (i + 1 >= n) break;
      word += text[i + 1];
      i += 2;
    } else if (c === '$' && text[i + 1] === '(') {
      const j = pastSubstitution(text, i, esc);
      far = Math.max(far, j);
      word += text.slice(i, j);
      i = j;
    } else if (bash && c === '\x60') {
      const j = text.indexOf('\x60', i + 1);
      far = Math.max(far, j < 0 ? n : j);
      if (j < 0) break;
      word += text.slice(i, j + 1);
      i = j + 1;
    } else {
      const ansi = bash && c === '$' && text[i + 1] === '\x27'; // $'...', where \ escapes
      if (ansi) c = text[++i];
      const kind = quoteKind(c, bash);
      if (!kind) { word += c; i++; continue; }
      let j = i + 1, piece = '', closed = false;
      for (; j < n; j++) {
        const d = text[j];
        if (lead ? d === lead && text[j + 1] === outer : quoteKind(d, bash) === kind) { closed = true; break; }
        if (d === outer) break;
        if (kind === 2 && d === '$' && text[j + 1] === '(') { // its quotes are the substitution's
          const k = pastSubstitution(text, j, esc);
          piece += text.slice(j, k);
          j = k - 1;
          continue;
        }
        const escaped = d === esc && (ansi || (kind === 2 && (!bash || BASH_ESCAPED.test(text[j + 1] ?? ''))));
        if (escaped && j + 1 < n) piece += text[++j];
        else piece += d;
      }
      far = Math.max(far, j);
      if (!closed) break; // it closed the text before it, or nothing: no part of this word
      word += piece;
      i = j + (lead ? 2 : 1);
    }
    spelled = true;
  }
  return { word: spelled ? word : null, read: Math.max(far, i) - from };
}
// what ends a word for fencePath, held together when quotes made it part of one
const WORD_BREAKS = /[\s"';&|()<>]+/g;
// is such a word, as written or with its blanks and separators held together, a path the rule guards?
const spelledAs = (hint, guarded) => (word) => hint.test(word) && (guarded(` ${word}`) || guarded(` ${word.replace(WORD_BREAKS, '_')}`));
// the command as written, and again with the quote idioms and escaped quotes read as marks
function spelledRedirect(text, hit) {
  const plain = text.replaceAll(MARK, '_').replaceAll(MARK2, '_'), idioms = plain.replace(QUOTE_IDIOM, MARK);
  const views = [plain, idioms, idioms.replace(ESCAPED_QUOTE, MARK), plain.replace(SINGLE_RUN, MARK), idioms.replace(DOUBLE_RUN, MARK2)];
  // #5104: both run readings together. Here a run of backslashes alone is left: read as a mark, it joined a message's
  // escaped blank to a later quote and refused the message
  views.push(idioms.replace(SINGLE_RUN, (run) => run.includes("'") ? MARK : run).replace(DOUBLE_RUN, MARK2));
  return [...new Set(views)].some((view) => redirectWords(view, hit));
}
// every > is read, one inside quotes too. bashReader says which quote holds it; where it cannot follow, none is assumed
function redirectWords(text, hit) {
  const bash = bashReader(text), limit = 8 * text.length + 4096;
  let spent = 0;
  for (let at = text.indexOf('>'); at >= 0; at = text.indexOf('>', at + 1)) {
    let outer = '';
    if (!bash.unsure) {
      bash.read(at);
      if (!bash.unsure) outer = bash.at() !== at ? '\x27' : inQuotes(bash.open.at(-1)) ? '\x22' : '';
    }
    for (const esc of ['\\', '\x60']) {
      const { word, read } = targetWord(text, at + 1, esc, outer);
      // targets that read each other over and over are no real command: fail closed, and stay linear
      spent += read;
      if (spent > limit) return true;
      if (word !== null && hit(word)) return true;
    }
  }
  return false;
}
// a URL names a remote file, never a local one (review 68-I1: curl https://x/.agents/hooks.json -o /tmp/h.json is a read)
// (a scheme of two or more letters: C://Users/... is a drive, not a URL)
const URL_WORD = /(?<![\w+.-])[a-z][a-z\d+.-]+:\/\/[^\s"';&|)>]*/gi;
// a definition in command position: name() {, function name, alias [--] name=, hash -p, PowerShell Set-Alias / New-Alias / sal / nal
// judged with quoted text blanked (round 2: grep -E "a|function b" opencode.json is a search, not a definition)
const DEFINES_FN = /(?:^|[;&|\n({])[^\S\n]*(?:[\w.:-]+\s*\(\s*\)\s*[{(\n]|function\s+[\w.:-]+|alias\s+(?:-\S*\s+)*[\w.-]+=|hash\s+-p\s|(?:set-alias|new-alias|sal|nal)\s)/i;
// #4587: a line continuation, joined as the shell joins it, before anything reads the command (the prefilter too: a
// split open\<newline>code.json names no fence word). bash drops a backslash-newline with nothing between, so
// .cla\<newline>ude is .claude: SHELL_ESCAPES's space would leave that split. Only an odd run of backslashes continues
// (\\<newline> is a backslash, then a real line end), read from the run's first backslash, so the pass stays linear.
// PowerShell's ` continuation reads as a space, as in SHELL_ESCAPES.
// PR 83 review I1: the joined text is judged as well as the raw lines, never instead of them. Which shell runs the
// command is not known here, and a trailing \ is not always a continuation: in PowerShell it ends a path (Set-Location
// C:\tmp\<newline>Copy-Item ...), and in a bash comment the newline still ends the line (ls # x\<newline>cp ...). Each
// reading blocks on its own; the joined one runs only when joining changed something, so the cost is at most two passes.
const joinLines = (t) => t.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, '$1').replace(/`\r?\n/g, ' ');
const rawAndJoined = (check) => (raw, ...rest) => {
  const joined = joinLines(raw);
  return check(raw, ...rest) ?? (joined === raw ? null : check(joined, ...rest));
};
// #4594: >| (n>| too) is bash's noclobber override, a redirect: read as > before the split, or its | cut the target off
// into a segment of its own. #4631: zsh's clobber forms too (Mac seat panes run zsh): >!, >>|, >>!, &>|, &>!, >&|,
// &>>|, each read as the redirect without its | or !. In bash &>| and >>| are syntax errors and >! writes a file named
// !, so nothing bash runs is read as a write it is not. Rewriting only merges, never hides.
const NOCLOBBER = /(&?>>?&?)[|!]/g;
// #4631: >&word sends both streams to the file word, unless word is an fd number or - (>&1, >&-: a duplication). Read
// as > before the split, or its & cut the target off into a segment of its own
const BOTH_TO = />&(?![ \t]*[\d-])/g;
// #5056: find's -exec ends in \; (or a quoted ;) and the same find goes on, to a -delete say. That reading is judged as
// well as the plain one, never instead of it, so a real end of command (a PowerShell path ending in \) still counts
const FIND_EXEC = /(?<![\w-])-(?:exec|execdir|ok|okdir)(?![\w-])/i;
const FIND_ENDS = /(?<!\\)\\;|';'|";"/g;
const fenceReadings = (t, cwd) => {
  const whole = FIND_EXEC.test(t) ? t.replace(FIND_ENDS, ' ') : t;
  const ps = psVarView(t); // #5171
  return fenceWriteOne(t, false, cwd) ?? (whole === t ? null : fenceWriteOne(whole, false, cwd)) ?? (ps === t ? null : fenceWriteOne(ps, false, cwd));
};
// PR 300 re-review: how PowerShell reads what the others do not, for the fence and git config rules: a lone CR ends a
// line, <# #> is a blank, and blanks, line ends and comments may stand between :: (or a . after ] ) }) and the
// member's name.
// Judged as well as the other readings, never instead of them. A comment is read no further than the next such start,
// so a long run of them stays linear
function noBlockComments(t) {
  let out = '', done = 0;
  for (let at = t.indexOf('<#'); at >= 0; at = t.indexOf('<#', done)) {
    const end = t.indexOf('#>', at + 2);
    if (end < 0) break;
    out += `${t.slice(done, at)} `;
    done = end + 2;
  }
  return out + t.slice(done);
}
const MEMBER_GAP = /(::|[\])}][ \t]*\.)(?:\s+|#(?:(?!::|[\])}][ \t]*\.)[^\r\n])*[\r\n])+/g;
const pwshText = (t) => noBlockComments(t.replace(/\r(?!\n)/g, '\n')).replace(MEMBER_GAP, '$1');
const pwshToo = (check) => (raw, ...rest) => {
  const read = pwshText(raw);
  return check(raw, ...rest) ?? (read === raw ? null : check(read, ...rest));
};
// #5086: an inline script's own separators cut it into segments that name no interpreter, so no one segment both ran
// code and wrote. A further reading marks each of the script's statements as an interpreter's: a quoted string after one
// (one a shell is handed too), and the body of a heredoc fed to one. Like the joined lines, only ever an extra reading.
// Statement by statement: one that reads a fenced file and another that writes elsewhere stay apart
const CODE_RUNNER = /(?<![\w.-])(?:python[\d.]*|py|pypy[\d.]*|nodejs|node|deno|bun|ruby|perl|php[\d.]*)(?:\.exe)?(?![\w.\\/-])/i;
const CODE_HEREDOC = /(?<!<)<<(?!<)-?[ \t]*["']?(\w+)/;
// a quoted word that is the interpreter itself, with or without its folder (& 'node', "C:/Program Files/.../python.exe")
const QUOTED_RUNNER = /^(?:[^\n;&|]*[\\/])?(?:python[\d.]*|py|pypy[\d.]*|nodejs|node|deno|bun|ruby|perl|php[\d.]*)(?:\.exe)?$/i;
// statements end at ; and at line ends outside ( ) and [ ]; & and | are the code's operators, not the shell's. What a
// string or a / / literal holds is text: nothing there counts or ends a statement. A comment is taken out
const PHP_MARK = '\x02'; // after CODE_MARK: the statement is PHP's
const CODE_MARK = '\x01'; // no command line holds it: what starts with it in the further reading is one statement of code
const CODE_MARKS = /\\[\x22\x27]|[\x22\x27\x60#\/()[\];&|\n]/g;
// each kind of text from its opening to its close; \" and \' are the quotes of code held in a shell's double quotes
const TEXT_AT = {
  '\x22': /\x22(?:\\[\s\S]|[^\x22\\\n])*\x22/y,
  '\x27': /\x27(?:\\[\s\S]|[^\x27\\\n])*\x27/y,
  '\\\x22': /\\\x22(?:(?!\\\x22)[^\n])*\\\x22/y,
  '\\\x27': /\\\x27(?:(?!\\\x27)[^\n])*\\\x27/y,
  '\x60': /\x60(?:\\[\s\S]|[^\x60\\])*\x60/y,
  '/': /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\/\\\n[])+\//y,
};
// #5123: a Python f-string as PEP 701 (3.12) reads it: the same quote may appear inside the braces ({')'}), replacement
// fields nest ({x:{w}}), and a format spec is text up to its closing brace. The end of the string, or -1 when this cannot
// be sure (a # inside a field, a string that never closes, nesting past the cap): the caller then refuses rather than
// guesses. One pass: each character is read once; a stack holds the open strings and fields
const F_PREFIX = /(?:^|[^\w])(?:[rR]?[fF][rR]?|[rR][fF])$/;
const PY_STR_PREFIX = /[rRbBuUfF]{0,2}$/;
const F_DEPTH = 40;
function pastFString(code, open, quote, triple) {
  const n = code.length, stack = [{ k: 's', q: quote, t: triple, f: true, raw: /[rR]/.test(code.slice(Math.max(0, open - 3), open)) }];
  let i = open + (triple ? 3 : 1);
  while (i < n && stack.length) {
    const top = stack[stack.length - 1], ch = code[i];
    if (top.k === 's' && top.spec) {
      if (ch === '{') { if (stack.length >= F_DEPTH) return -1; stack.push({ k: 'e', d: 0 }); }
      else if (ch === '}') { stack.pop(); stack.pop(); }
      i++;
      continue;
    }
    if (top.k === 's') {
      if (ch === '\\') {
        if (!top.raw && code[i + 1] === 'N' && code[i + 2] === '{') { const at = code.indexOf('}', i + 3); if (at < 0) return -1; i = at + 1; } else i += code[i + 1] === '{' ? 1 : 2; // \{ opens a field (3.12)
        continue;
      }
      if (top.t ? code.startsWith(top.q + top.q + top.q, i) : ch === top.q) {
        i += top.t ? 3 : 1;
        stack.pop();
        if (!stack.length) return i;
        continue;
      }
      if (ch === '\n' && !top.t) return -1;
      if (top.f && ch === '{') {
        if (code[i + 1] === '{') i += 2;
        else { if (stack.length >= F_DEPTH) return -1; stack.push({ k: 'e', d: 0 }); i++; }
        continue;
      }
      if (top.f && ch === '}' && code[i + 1] === '}') { i += 2; continue; }
      i++;
      continue;
    }
    // inside a replacement field
    if (ch === '"' || ch === "'") {
      const t = code.startsWith(ch + ch + ch, i), pre = PY_STR_PREFIX.exec(code.slice(Math.max(0, i - 2), i))[0];
      if (stack.length >= F_DEPTH) return -1;
      stack.push({ k: 's', q: ch, t, f: /[fF]/.test(pre), raw: /[rR]/.test(pre) });
      i += t ? 3 : 1;
    } else if (ch === '#') return -1;
    else if (ch === '(' || ch === '[' || ch === '{') { top.d++; i++; }
    else if (ch === ')' || ch === ']') { if (top.d > 0) top.d--; i++; }
    else if (ch === '}') { if (top.d > 0) top.d--; else stack.pop(); i++; }
    else if (ch === ':' && top.d === 0) { stack.push({ k: 's', spec: true }); i++; }
    else i++;
  }
  return -1;
}
const UNSURE = 'CB_UNSURE_FSTRING'; // a statement the reader puts in when it could not tell where an f-string ends
// the interpreter's comments: // and /* */ for JavaScript, # for the others (JavaScript's # names a private field,
// and Python's // divides)
const COMMENTS_AS_JS = /^(?:node|deno|bun)/i;
const COMMENTS_AS_PYTHON = /^py/i;
// Python's # is one wherever it stands outside a string; elsewhere one right after a name or a $ is not (Perl's $#list)
const HASH_AFTER = /^[\s;,:(){}\]]?$/;
function pastComment(code, i, c, runner, unclosed) {
  const js = COMMENTS_AS_JS.test(runner);
  if (js && c === '/' && code[i + 1] === '*') {
    if (i < unclosed['/*']) return i;
    const at = code.indexOf('*/', i + 2);
    if (at >= 0) return at + 2;
    unclosed['/*'] = Infinity;
    return i;
  }
  if (js ? c !== '/' || code[i + 1] !== '/' : c !== '#' || !(COMMENTS_AS_PYTHON.test(runner) || HASH_AFTER.test(code.charAt(i - 1)))) return i;
  // $# and ${#x} are the shell's, filled in before the interpreter reads the code
  if (!js && (code[i - 1] === '$' || (code[i - 1] === '{' && code[i - 2] === '$'))) return i;
  const nl = code.indexOf('\n', i);
  return nl < 0 ? code.length : nl;
}
// a / after an operator or one of these words opens a literal; after a value it divides
const REGEX_AFTER = /(?:^|[^\w$.])(?:typeof|return|case|delete|void|throw|in|of|new|instanceof|yield|await|else|do)$/;
// the end of the string or / / literal that opens at i, else i. unclosed: how far each kind need not be tried again,
// which keeps the pass linear
function pastText(code, i, c, runner, unclosed) {
  if (c === '#') return i;
  const slash = c === '/';
  if (slash) {
    if (COMMENTS_AS_PYTHON.test(runner) || code[i + 1] === '/' || code[i + 1] === '*') return i;
    let j = i - 1;
    while (j >= 0 && (code[j] === ' ' || code[j] === '\t')) j--;
    if (j >= 0 && !'(,=:[!&|?{};\n+-*%<>~^'.includes(code[j]) && !REGEX_AFTER.test(code.slice(Math.max(0, j - 11), j + 1))) return i;
  }
  const kind = !slash && code.startsWith(c + c + c, i) ? c + c + c : c;
  if (i < unclosed[kind]) return i;
  const triple = kind !== c; // """ or ''', plain or with the shell's escapes
  let end = -1;
  if (triple) {
    const at = code.indexOf(kind, i + kind.length);
    if (at >= 0) end = at + kind.length;
  } else {
    const re = TEXT_AT[kind];
    re.lastIndex = i;
    if (re.test(code)) end = re.lastIndex;
  }
  if (end >= 0) return end;
  const nl = triple || kind === '\x60' ? -1 : code.indexOf('\n', i);
  unclosed[kind] = nl < 0 ? Infinity : nl;
  return i;
}
// a comment that holds a quote may be a string or a / / literal read wrong, so it stays in the statement: a # or a //
// that starts a statement as text to its ; or the line's end, any other as the code it may be. One that holds a ; is
// read a second time as well, kept to the line's end: no ; in it ends a statement or frees a bracket after it
const QUOTE_HELD = /[\x22\x27\x60]/;
const STATEMENT_END = /[;\n]/g;
function startsStatement(code, i) {
  let j = i - 1;
  while (j >= 0 && (code[j] === ' ' || code[j] === '\t')) j--;
  return j < 0 || '\n;{}'.includes(code[j]);
}
function codeStatements(code, runner) {
  const read = readStatements(code, runner, false);
  return read.cut ? read.out + readStatements(code, runner, true).out : read.out;
}
// #5123: a line that continues in the next: a backslash last (the backslash is dropped too, as a space), or an = or a + last
// that is not part of ==, !=, <=, >=, ++ or ->; Python's own = at a line end only continues in brackets, which the depth
// already follows, and a wrong guess here only joins two statements, which is read more strictly
const GOES_ON = /(?:^|[^=!<>+\-])(?:=|\+)[ \t\r]*$/;
function lineGoesOn(code, nl) {
  const start = code.lastIndexOf('\n', nl - 1) + 1, line = code.slice(Math.max(start, nl - 200), nl);
  const slash = /\\[ \t\r]*$/.exec(line);
  return slash ? nl - line.length + slash.index : GOES_ON.test(line) ? nl : -1;
}
// whole: such a comment's ; splits nothing; cut says one did in this reading
function readStatements(code, runner, whole) {
  const marks = new RegExp(CODE_MARKS), unclosed = {};
  let cut = false;
  // kept: how far such a comment read as code reaches, and floor the depth it began at: it closes nothing opened before it
  const lead = `\n${CODE_MARK}${/^php/i.test(runner) ? PHP_MARK : ''} `;
  let depth = 0, floor = 0, kept = 0, out = lead, done = 0, unsure = false;
  const put = (from, to, text) => { out += code.slice(done, from) + text; done = to; };
  for (let m; (m = marks.exec(code));) {
    const c = m[0], i = m.index;
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') { if (depth > (i < kept ? floor : 0)) depth--; }
    else if (c === '\n' && lineGoesOn(code, i) >= 0) put(lineGoesOn(code, i), i + 1, ' '); // #5123: p = \<newline>'.claude/...', const p =<newline>'...'
    else if (c === ';' || c === '\n') put(i, i + 1, depth || (whole && c === ';' && i < kept) ? ' ' : lead);
    else if (c === '&' || c === '|') put(i, i + 1, ' ');
    else {
      const note = i < kept ? i : pastComment(code, i, c, runner, unclosed);
      if (note > i) {
        if (!QUOTE_HELD.test(code.slice(i, note))) { put(i, note, ' '); marks.lastIndex = note; continue; }
        cut ||= code.slice(i, note).includes(';');
        if (c === '#' || (code[i + 1] === '/' && startsStatement(code, i))) {
          STATEMENT_END.lastIndex = i;
          const end = whole ? note : STATEMENT_END.exec(code)?.index ?? code.length;
          put(i, end, code.slice(i, end).replace(/[;&|]/g, ' '));
          marks.lastIndex = end;
          continue;
        }
        kept = note;
        floor = depth;
      }
      // a string that opens inside a kept comment and ends past it is no string
      let end = -1;
      if ((c === '"' || c === "'") && COMMENTS_AS_PYTHON.test(runner) && F_PREFIX.test(code.slice(Math.max(0, i - 3), i))) {
        end = pastFString(code, i, c, code.startsWith(c + c + c, i));
        if (end < 0) unsure = true;
      }
      if (end < 0) end = pastText(code, i, c, runner, unclosed);
      if (end > i && (i >= kept || end <= kept)) { put(i, end, code.slice(i, end).replace(/[;&|\n]/g, ' ')); marks.lastIndex = end; }
    }
  }
  return { out: out + code.slice(done) + (unsure ? `\n${CODE_MARK} ${UNSURE}` : ''), cut };
}
// a statement writes when it holds a call name that writes files, whatever the receiver (os, a name for it, fs, none
// for a name imported alone) and however its arguments nest. Narrower than WRITE_CALL, as a statement that only prints
// or reshapes text (dumps, a text's replace, append) is on its own here
const FS_CALL = String.raw`(?:writeFile|appendFile|writeTextFile|unlink|rm|rename|copyFile|cp|mkdir|rmdir|truncate|chmod|chown|symlink|link)`;
const OS_WRITERS = String.raw`(?:remove|removedirs|unlink|rmdir|rename|renames|truncate|chmod|chown|mkdir|makedirs|symlink|link)`;
const CODE_WRITE = new RegExp([
  String.raw`(?<!\w)os\.(?:${OS_WRITERS}|replace)(?!\w)`,
  String.raw`(?<!\w)shutil\.(?:rmtree|move|copy\w{0,8})(?!\w)`,
  String.raw`(?<!\w)(?:${OS_WRITERS}|rmtree|move|copy2|copyfile|copytree|touch|symlink_to|hardlink_to|hardlink|write_text|write_bytes|createWriteStream)\s*\(`,
  // a copy of an object takes no argument
  String.raw`(?<!\w)copy\s*\(\s*[^)\s]`,
  String.raw`(?<!\w)${FS_CALL}(?:Sync)?\s*\(`,
  // a text has a replace too: only the one imported alone, off __import__ or off a Path written there
  String.raw`(?<![\w.])replace\s*\(`,
  String.raw`(?<!\w)(?:__import__|Path)\s*\([^()]{0,200}\)\s*\.\s*replace\s*\(`,
  String.raw`(?<!\w)Deno\s*\.\s*(?:create|remove)(?:Sync)?\s*\(`,
  String.raw`(?<!\w)Bun\.write\s*\(`,
  String.raw`(?<!\w)IO\.(?:write|binwrite)(?!\w)`,
  String.raw`(?<!\w)(?:File\.(?:delete|write|rename|unlink)|FileUtils\.\w+)`,
  String.raw`(?<![.\w])unlink(?!\w)`,
  String.raw`(?<!\w)O_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)(?!\w)`,
].join('|'), 'i');
// or opens a file, with a mode that writes anywhere in it: 'w', 'a+', 'r+', or Perl's >
const OPEN_CALL = /(?<!\w)open(?:Sync)?(?!\w)/;
const OPEN_MODE = /(?:,\s*(?:mode\s*=\s*)?|\.open\s*\(\s*(?:mode\s*=\s*)?|(?<!\w)flags?\s*:\s*)\\?[\x22\x27](?:[rbtU]{0,2}[wax+][rwaxbt+]{0,3}\\?[\x22\x27]|\+?>)/;
const codeWrites = (seg) => CODE_WRITE.test(seg) || (OPEN_CALL.test(seg) && OPEN_MODE.test(seg));
// os under another name, whose replace is a writer
const OS_ALIAS = /(?<![\w.])os[ \t]+as[ \t]+([A-Za-z_]\w{0,31})/;
const OS_ALIASES = 4;
// a statement that keeps a fence path in a name (a string, or a path put together), and a later write through that
// name: its first argument, the destination of a copy, move or link, or a method on it. Written as data, it is a read.
// The names are capped, which keeps the pass linear
const HELD_NAMES = 16;
const KEPT_PATH = new RegExp(String.raw`^\x01[ \t]*(?:(?:const|let|var|my|local|our)[ \t]+)?\$?([A-Za-z_]\w{0,63})[ \t]*=[ \t]*(?=[rbfu]{0,2}[\x22\x27\x60]|(?:os\.path\.\w+|path\.\w+|(?:pathlib\.)?Path)(?!\w))`);
const ASSIGNED = /^\x01[ \t]*(?:(?:const|let|var|my|local|our)[ \t]+)?\$?([A-Za-z_]\w{0,63})[ \t]*(\+?=)(?!=)[ \t]*([\s\S]*)$/;
const PART_CAP = 2000;
// text pieces put together: 'a' 'b', 'a' + 'b', "a" "b" read as one text 'ab'
const LITERAL_GAP = /([\x22\x27\x60])[ \t\r\n\x01]*(?:\+[ \t\r\n\x01]*)?[rbfuRBFU]{0,2}([\x22\x27\x60])/g;
const joinLiterals = (t) => t.replace(LITERAL_GAP, '');
const writtenThrough = (names) => {
  const name = String.raw`\$?(?:${[...names].join('|')})(?!\w)`;
  return new RegExp([
    String.raw`(?<!\w)open(?:Sync)?[ \t]*\([ \t]*${name}[ \t]*,[ \t]*(?:mode[ \t]*=[ \t]*)?[\x22\x27][rbt]{0,2}[wax+]`,
    String.raw`(?<!\w)(?:${OS_WRITERS}|${FS_CALL}(?:Sync)?|rmtree|createWriteStream|Bun\.write|IO\.(?:write|binwrite)|Deno\.(?:create|remove)(?:Sync)?|os\.replace|File\.(?:delete|write|unlink|rename)|FileUtils\.\w+)[ \t]*[( ][ \t]*${name}`,
    String.raw`(?<![\w.])${name}[ \t]*\.[ \t]*open[ \t]*\([ \t]*(?:mode[ \t]*=[ \t]*)?[\x22\x27][rbt]{0,2}[wax+]`,
    String.raw`(?<!\w)(?:os\.(?:replace|renames?|symlink|link)|shutil\.(?:copy\w{0,8}|move)|(?:fs(?:\.promises)?\.)?(?:rename|copyFile|cp|symlink|link)Sync|fs(?:\.promises)?\.(?:rename|copyFile|cp|symlink|link)|File\.rename)[ \t]*\([^()]{0,200},[ \t]*${name}`,
    String.raw`(?<![\w.])(?:(?:pathlib\.)?Path\([ \t]*)?${name}[ \t]*\)?[ \t]*\.[ \t]*(?:write_text|write_bytes|unlink|rmdir|rmtree|touch|symlink_to|hardlink_to|rename)[ \t]*\(`,
  ].join('|'));
};
// judges code statements in turn: one that names such a path (or follows a cd into its folder) and writes, or writes
// through a name an earlier one set to it
function statementJudge(namesPath, whole = true) {
  let through = null, replaces = null;
  const held = new Set(), aliases = new Set();
  const parts = new Map();
  return (seg, inside = false) => {
    // #5123: where the command names the judge's own path, or a name was set to one (or to pieces of text), the code's strings
    // cannot be told apart. The marker is the last statement, so every name set before it is counted
    if (seg.includes(UNSURE)) return whole || held.size > 0 || parts.size > 0;
    const named = inside || namesPath(seg);
    const alias = aliases.size < OS_ALIASES && OS_ALIAS.exec(seg);
    if (alias) replaces = new RegExp(String.raw`(?<![\w.])(?:${[...aliases.add(alias[1])].join('|')})\.replace[ \t]*\(`);
    if ((named && (codeWrites(seg) || replaces?.test(seg))) || through?.test(seg)) return true;
    const kept = named && held.size < HELD_NAMES && KEPT_PATH.exec(seg);
    if (kept && !held.has(kept[1])) through = writtenThrough(held.add(kept[1]));
    // #5123: a name set to a text that is a fence path only once its pieces are put together: ('.claude/' 'settings.json'),
    // p = '.cla' then p += 'ude/settings.json'. The text so far is kept (capped) per name
    const set = ASSIGNED.exec(seg);
    if (set && held.size < HELD_NAMES) {
      const [, name, op, rest] = set;
      const earlier = parts.get(name);
      if (op === '=' && !rest.startsWith(name) && !/^\(?[ \t]*[rbfuRBFU]{0,2}[\x22\x27\x60]/.test(rest)) parts.delete(name);
      else if (op === '+=' ? earlier !== undefined : true) {
        const text = (op === '+=' || rest.startsWith(name) ? (earlier ?? '') + ' + ' + rest : rest).slice(0, PART_CAP);
        if (parts.size < HELD_NAMES || parts.has(name)) parts.set(name, text);
        if (!held.has(name) && namesPath(joinLiterals(text))) through = writtenThrough(held.add(name));
      }
    }
    return false;
  };
}
function codeHeredocs(text) {
  if (!text.includes('<<')) return text;
  const lines = text.split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], m = CODE_HEREDOC.exec(line);
    // fed to it: the interpreter in the command before the marker, or down the line's pipe
    const fed = m && [line.slice(0, m.index).split(/[;&|]/).pop(), ...line.slice(m.index).split('|').slice(1)].map((s) => CODE_RUNNER.exec(s)?.[0]).find(Boolean);
    if (!fed) { out.push(line); continue; }
    let end = i + 1;
    while (end < lines.length && lines[end].trim() !== m[1]) end++;
    out.push(line, codeStatements(lines.slice(i + 1, end).join('\n'), fed));
    if (end < lines.length) out.push(lines[end]);
    i = end;
  }
  return out.join('\n');
}
// the code a double-quoted shell string gives its interpreter: the shell drops the backslash of \" \\ \$ \` and of a line end
const unescapeDq = (body) => (body.includes('\\') ? body.replace(/\\([\\"$\x60\n])/g, (_m, ch) => (ch === '\n' ? '' : ch)) : body);
// #5123: as DQ_BODY, but a backslash before a line end is part of the string too (the shell drops both)
const DQ_CODE = /(?:\\[\s\S]|[^"\\])*/y;
// one pass: each stretch between quotes and separators is looked at once. A " with no close is not tried again (#4742)
function joinCode(text, depth = 0) {
  const marks = /["';&|\n\\]/g;
  // runner: the interpreter's name, whose comments the code's reader follows
  let out = '', done = 0, from = 0, runner = '', dead = 0;
  for (let m; (m = marks.exec(text));) {
    const c = m[0], i = m.index;
    if (c === '\\') { marks.lastIndex = i + 2; continue; }
    if (c === '"' && i < dead) continue;
    runner ||= CODE_RUNNER.exec(text.slice(from, i))?.[0] ?? '';
    from = i + 1;
    if (c !== '"' && c !== "'") { runner = ''; continue; }
    let end = -1;
    if (c === "'") end = text.indexOf("'", i + 1);
    else {
      DQ_CODE.lastIndex = i + 1;
      DQ_CODE.exec(text);
      if (text[DQ_CODE.lastIndex] === '"') end = DQ_CODE.lastIndex; else dead = DQ_CODE.lastIndex;
    }
    if (end < 0) continue;
    const body = text.slice(i + 1, end);
    let read = body;
    if (runner) read = codeStatements(c === '"' ? unescapeDq(body) : body, runner);
    else if (QUOTED_RUNNER.test(body)) runner = body.split(/[\\/]/).pop();
    else if (depth < 2 && CODE_RUNNER.test(body)) read = joinCode(body, depth + 1);
    if (read !== body) { out += text.slice(done, i + 1) + read; done = end; }
    from = marks.lastIndex = end + 1;
  }
  return done ? out + text.slice(done) : text;
}
// the command with its inline scripts' statements marked, or null where it holds none
function codeMarked(raw) {
  if (!CODE_RUNNER.test(raw)) return null;
  const joined = joinCode(codeHeredocs(raw));
  return joined === raw ? null : joined;
}
function codeRead(raw, cwd) {
  const marked = RAW_HINT.test(raw) || standing(cwd) ? codeMarked(raw) : null;
  return marked ? fenceWriteOne(marked, true, cwd) : null;
}
const fenceRead = pwshToo(rawAndJoined(fenceReadings));
const fenceWrite = (raw, cwd, shell = null) => fenceRead(raw, cwd) ?? codeRead(raw, cwd) ?? homeRead(raw, cwd) ?? peeledFence(raw, cwd) ?? globbed(raw, (t) => fenceRead(t, cwd), FENCE, shell);
// #5106: after a cd home, or standing there, a relative .gemini or .agents is the home's, and a quote around the name or
// after the home word names the same folder. One more reading writes both out
const HOME_HINT = /gemini|agents/i;
const HOME_WORD = String.raw`(?:~|\$\{?(?:env:)?(?:HOME|USERPROFILE)\}?|%USERPROFILE%)`;
const QUOTE = String.raw`[\x22\x27]`;
const HOME_NAME = String.raw`(?:\.gemini|\.agents|gemini~\d)(?![\w-])`;
// the quotes of "$HOME"/x, ~/".gemini" and ".gemini"/x
const HOME_QUOTES = new RegExp(String.raw`(?<=${HOME_WORD})${QUOTE}(?=[\\/])|(?<=${HOME_WORD}${QUOTE}?[\\/]{1,8}|[\s=>])${QUOTE}(?=${HOME_NAME})|(?<=(?:\.gemini|\.agents|gemini~\d))${QUOTE}`, 'gi');
const HOME_RELATIVE = new RegExp(String.raw`(?<![^\s\x22\x27=>(,])(?:\.[\\/]+)?(?=${HOME_NAME})`, 'gi');
// a cd that ends at the home folder: no target (bash's cd alone), or the home word, then redirects at most
const CD_HOME = new RegExp(String.raw`^[\s({]*(?:(?:cd|chdir)(?![\w-])(?:[ \t]+(?:-\w+|--|\/d))*(?=[ \t]*(?:\d?[<>]|[)}]|$))|(?:cd|chdir|pushd|sl|set-location|push-location)[ \t]+(?:(?:-\w+|--|\/d)[ \t]+)*${QUOTE}?${HOME_WORD}[\\/]*${QUOTE}?(?![^\s)}<>]))`, 'i');
const HOME_ITSELF = /^(?:~|\/root|(?:[a-z]:|(?:\/(?:mnt|cygdrive))?\/[a-z])?\/(?:users|home)\/[^/]+)$/i;
// cd - (also with -L, -P, -e or -@ before it): back to the folder before. A leading ( is not matched here: a cd in a
// subshell is read below, as one the outside cannot follow
const HOME_BACK = /^[\s{]*(?:cd|chdir|sl|set-location)(?:[ \t]+(?:-[LPe@]+|--))*[ \t]+-[ \t]*(?=[)}<>]|$)/i;
// what keeps a stack or the previous folder in a way this reading does not follow
const HOME_STACK = /^[\s({]*(?:pushd|popd|dirs|push-location|pop-location)(?![\w-])|OLDPWD|~[-+](?![\w-])/i;
// a cd whose target is no named place (a variable, a glob, a substitution, the folder itself)
const CD_UNNAMED = /^[\s({]*(?:cd|chdir|sl|set-location)(?:[ \t]+(?:-[LPe@]+|--|-(?:LiteralPath|Path)))*[ \t]*(?:$|[)}<>]|[^\s)}<>]*[$`*?\[{][^\s)}<>]*|\.[\\/]*(?![^\s)}<>])|["']{2})/i;
// whether the folder is the home's: true, false, or null for one the reading cannot follow, which is judged as home
// (fail closed). A cd inside ( ) or in a pipe stage moves a subshell, so the outside is left as it was, or unknown
function homeRead(raw, cwd) {
  if (!HOME_HINT.test(raw)) return null;
  const atHome = HOME_ITSELF.test(standingIn(cwd) ?? '');
  let home = atHome, before = atHome;
  const isHome = () => home !== false;
  // parens and backquotes open at the point read so far, outside quotes (counted once, from where the last segment ended)
  let depth = 0, quote = '', scanned = 0, ticks = false;
  // text whose ( ) this count cannot follow (a case pattern's ), a heredoc, $(( ))): every cd is read as one in a subshell
  let lost = /(?<![\w.-])case(?![\w.-])|<<|\$\(\(/.test(raw);
  const open = (text, to) => {
    for (; scanned < to; scanned++) {
      const c = text[scanned];
      if (quote) { if (c === quote) quote = ''; else if (c === '\\' && quote === '"') scanned++; }
      else if (c === '\\') scanned++;
      else if (c === '#' && (scanned === 0 || /[\s;&|()]/.test(text[scanned - 1]))) { while (scanned < text.length && text[scanned] !== '\n') scanned++; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '`') ticks = !ticks;
      else if (c === '(') depth++;
      else if (c === ')') { if (depth > 0) depth--; else lost = true; }
    }
    if (quote) lost = true;
    return depth;
  };
  // once at home, the folder leaves it only through cd X && ..., and only for that && chain: a cd away joined any other way
  // (; or a newline, a group, a pipe, a background job, a loop or if body, after ||) leaves it unknown, and unknown
  // counts as home. chain: the folder is not home because of a cd X && just read
  let chain = false, last = 0;
  const spelled = stripMessages(raw).replace(HOME_QUOTES, '').replace(SEGMENTS, (whole0, at, whole) => {
    const level = open(whole, at);
    const gap = whole.slice(last, at);
    last = at + whole0.length;
    if (chain && !/^\s*&&\s*$/.test(gap)) { home = null; chain = false; } // the chain ended: where the shell stands is no longer known
    // a keyword in front of a command (then, do, else, if, while ...) puts it in a body that may not run
    const kw = /^\s*(?:(?:then|do|else|elif|if|while|until|time|!)\s+)+/i.exec(whole0);
    const seg = kw ? whole0.slice(kw[0].length) : whole0;
    const homeward = CD_HOME.test(seg);
    const moves = homeward || CD.test(seg) || HOME_BACK.test(seg);
    // after ||, a cd may be skipped; after &&, what follows runs only if the cd did, so && stays one chain
    const guarded = /\|\|/.test(gap);
    const sub = !!kw || guarded || level > 0 || ticks || lost || /^\s*[`(]/.test(seg) || /\|/.test(gap.replace(/\|\|/g, ''))
      || /^\s*(?:\|(?!\|)|&(?!&))/.test(whole.slice(last, last + 3));
    if (HOME_STACK.test(seg)) { // pushd, popd, dirs, OLDPWD: not followed
      home = null;
      before = null;
      chain = false;
      return whole0.replace(HOME_RELATIVE, '~/');
    }
    if (moves) {
      const back = HOME_BACK.test(seg);
      // a cd to a relative .gemini or .agents from the home folder goes to the home's
      const into = isHome() && !homeward ? whole0.replace(HOME_RELATIVE, '~/') : whole0;
      const named = !(back || CD_UNNAMED.test(seg));
      if (sub) {
        // a conditional or subshell move is not certain: the outside is left as it was, and unknown where the move could hide home
        const now = homeward ? true : named ? false : back && home === false && before === false ? false : null;
        home = now === false ? (isHome() ? null : false) : now;
      } else if (back) {
        [home, before] = [before, home];
      } else if (homeward) {
        before = home;
        home = true;
      } else {
        before = home;
        if (!isHome()) home = false;
        else if (named && /^\s*&&/.test(whole.slice(last, last + 4))) { home = false; chain = true; } // cd X && W: W is in X
        else home = null;
      }
      return into;
    }
    return isHome() ? whole0.replace(HOME_RELATIVE, '~/') : whole0;
  });
  return spelled === raw ? null : fenceRead(spelled, cwd);
}
// #5106: the folder the shell stands in as the shim reports it, in the form the fence compares (no real one is longer
// than the cap), and whether it is ProgramData, another parent of the machine-wide folder, or lies under one
const standingIn = (cwd) => (typeof cwd === 'string' && cwd && cwd.length <= 300 ? canonical(cwd.replace(/\\/g, '/')) : null);
const standing = (cwd) => {
  const at = standingIn(cwd);
  return !!at && (SYSTEM_ABOVE.test(` ${at}`) || PARENT_ITSELF.test(at));
};
// #4835: a word with a wildcard that could match a fenced file (a shell, git's pathspec and PowerShell -Path all expand it) is
// judged as each fenced file it matches: the word is replaced by that file's name and the command is read again by the plain
// fence rules. The fenced names are not a hand list: candidates (each folder the fence names, with the files that live in them)
// are asked of the fence itself and kept when it fences them. The matcher is a two-pointer one (never a RegExp built from the
// word, whose stars are exponential), and a * crosses / as git's pathspec does, which only makes the reading wider. Only a
// wildcard behind at least three literal characters of a name counts (rm *.json is no fence write). The fenced name may follow
// any folders (sub/.claude/set*, ../.claude/*, an absolute or a drive path). Over MAX_GLOBS matches in one command, or too many
// distinct wildcard words, the command is refused rather than left unjudged.
const MAX_GLOBS = 48, MAX_GLOB_WORDS = 2000, MAX_GLOB_WORD = 240;
const GLOB_CHAR = /[*?[]/;
const GLOB_FOLDERS = ['.claude', '.claude/skills', '.claude/agents', '.codex', '.codex/hooks', '.agents', '.agents/skills', '.pi', '.pi/agent', '.pi/agent/extensions', '.opencode', '.opencode/plugins', '.opencode/plugin',
  '.opencode/tools', '.opencode/tool', '.opencode/agents', '.opencode/agent', '.opencode/commands', '.opencode/command', '.opencode/skills', '.opencode/modes', '.gemini', '.gemini/antigravity', '.gemini/config', '.git', '.git/hooks',
  '.git/info', '.git/worktrees/x', '.git/modules/x', '.git/modules/x/hooks', '.claude-board', '.claude-board/guard', '.claude-board/keys', '.config/opencode', '.config/opencode/plugins', '.config/git', '.ssh'];
const GLOB_FILES = ['settings.json', 'settings.local.json', 'hooks.json', 'config.toml', 'config', 'config.worktree', 'AGENTS.md', 'AGENTS.override.md', 'pre-commit', 'pre-push', 'commit-msg', 'post-checkout', 'x.js', 'x.ts', 'x.md',
  'core.mjs', 'mcp.json', 'cli.json', 'x.json', 'SKILL.md', 'attributes', 'auth.json', 'models.json', 'a.json', 'authorized_keys', 'id_ed25519', 'known_hosts'];
const GLOB_ROOT_FILES = [...STARTUP_NAMES, '.ssh','profile.ps1', 'Microsoft.PowerShell_profile.ps1', 'opencode.json', 'opencode.jsonc', 'tui.json', 'AGENTS.md', '.claude', '.codex', '.agents', '.pi', '.gemini', '.git', '.opencode', '.claude-board', '.gitconfig'];
let fenceSamples = null;
function fencedSamples() {
  if (fenceSamples) return fenceSamples;
  const out = new Set();
  const candidates = [...GLOB_ROOT_FILES, ...GLOB_FOLDERS];
  for (const d of GLOB_FOLDERS) for (const f of GLOB_FILES) candidates.push(`${d}/${f}`);
  for (const c of candidates.flatMap((x) => [x, `~/${x}`])) if (fencePath(` ${c}`) || GIT_CONFIG_FILE.test(` ${c}`)) out.add(c);
  fenceSamples = [...out];
  return fenceSamples;
}
// a pattern as tokens: [kind, value]: '*' any run, '?' one, 'c' a class (set, negated), 'l' a literal
function globTokens(word) {
  const out = [];
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === '*') { if (out.at(-1)?.[0] !== '*') out.push(['*']); } else if (c === '?') out.push(['?']);
    else if (c === '[') {
      const j = word.indexOf(']', i + 2);
      if (j < 0) out.push(['l', c]);
      else { const body = word.slice(i + 1, j); out.push(['c', body.replace(/^[!^]/, ''), /^[!^]/.test(body)]); i = j; }
    } else out.push(['l', c]);
  }
  return out;
}
const inClass = (set, ch) => {
  for (let i = 0; i < set.length; i++) {
    if (set[i + 1] === '-' && i + 2 < set.length) { if (ch >= set[i] && ch <= set[i + 2]) return true; i += 2; } else if (set[i] === ch) return true;
  }
  return false;
};
// whether the tokens match all of s; a * crosses /; linear in tokens x text at worst (one backtrack point)
function globMatches(tokens, s) {
  let t = 0, i = 0, star = -1, back = 0;
  while (i < s.length) {
    const tok = tokens[t];
    if (tok && tok[0] === '*') { star = t++; back = i; continue; }
    if (tok && (tok[0] === '?' || (tok[0] === 'l' && tok[1] === s[i]) || (tok[0] === 'c' && inClass(tok[1], s[i]) !== tok[2]))) { t++; i++; continue; }
    if (star < 0) return false;
    t = star + 1;
    i = ++back;
  }
  while (tokens[t]?.[0] === '*') t++;
  return t === tokens.length;
}
// PR 354 round three: a fenced name that starts a path segment of the word (its start, or after a /), tried with sticky
// patterns so no slice is made: linear in the word
const SEGMENT_HINT = new RegExp(`(?:${RAW_HINT.source})`, 'iy');
const SEGMENT_GIT_HINT = new RegExp(`(?:${GIT_FILE_HINT.source})`, 'iy');
function namesFenceAtSegment(bare) {
  for (let from = 0; from <= bare.length; from++) {
    if (from > 0 && bare[from - 1] !== '/') continue;
    SEGMENT_HINT.lastIndex = from;
    if (SEGMENT_HINT.test(bare)) return true;
    SEGMENT_GIT_HINT.lastIndex = from;
    if (SEGMENT_GIT_HINT.test(bare)) return true;
  }
  return false;
}
const BASH_NAME = /(?<![\w.-])(?:bash|sh|zsh|dash|ksh|ash|busybox|wsl)(?:\.exe)?(?![\w.-])/i;
function globbed(raw, read, refusal = FENCE, shell = null) {
  // PowerShell's reading alone applies to PowerShell's own words: a command that names a bash or sh (a -c string handed to one) keeps both
  const escapes = shell !== 'powershell' || BASH_NAME.test(raw);
  if (!GLOB_CHAR.test(raw)) return null;
  const done = new Set();
  const plains = [new Map(), new Map()]; // words that fold to a plain path, by reading (PowerShell, bash): each set rewritten together, the text read once, after the loop
  let matched = 0; // words that matched a fenced name
  for (const m of raw.matchAll(/[^\s;&|<>()]+/g)) {
    const word = m[0];
    if (!GLOB_CHAR.test(word) || done.has(word)) continue;
    if (done.size >= MAX_GLOB_WORDS) return refusal;
    done.add(word);
    // #5255: a backslash is a separator to PowerShell and an escape to bash (\c is c, so .\claude/set* is .claude/set*): a word that
    // holds one is judged both ways, each reading in full, as the shell is not known
    for (const reading of word.includes('\\') && escapes ? [0, 1] : [0]) { // (a PowerShell seat: the backslash is a separator only, but not for what a bash it starts reads)
    // as the glob sees it: every quote gone, / for \ (bash: the backslash dropped), a drive and a leading ./ dropped
    const bare = word.replace(/[\x22\x27\x60]/g, '').replace(/\\/g, reading ? '' : '/').replace(/^[A-Za-z]:(?=\/)/, '')
      .replace(/(?:^|\/)(?:\.\/)+/g, (m) => (m.startsWith('/') ? '/' : '')) // (/./ runs folded)
      .replace(/\[([^\]!^\\-])\]/g, '$1') // (a one-letter class [c] is that letter)
      .toLowerCase();
    // a wildcard word still over the cap after the folds is refused only if a fenced name starts a path segment of it (a long
    // URL query or pattern is no such word); the folds come first, so ./ runs and [c] classes cannot hide the name
    if (bare.length > MAX_GLOB_WORD) { if (namesFenceAtSegment(bare)) return refusal; continue; }
    // only one-letter classes: the word is a plain path now, judged as it reads (.claude/[s]ettings.json)
    if (!GLOB_CHAR.test(bare)) { plains[reading].set(word, bare); continue; }
    // the fenced name may start at any folder: try each start (after a /, and at 0)
    let hits = 0; // samples tried for this word: a command that reads passes on the first few, one that writes fails on the first
    const starts = [0];
    for (let at = bare.indexOf('/'); at >= 0; at = bare.indexOf('/', at + 1)) {
      if (starts.length >= 64) return refusal; // more folders before a wildcard than any real path has
      starts.push(at + 1);
    }
    for (const start of starts) {
      const part = bare.slice(start).replace(/^(?:\$\{?(?:env:)?(?:home|userprofile)\}?)\//, '~/');
      const lit = /^[^*?[]*/.exec(part)[0];
      if (lit.replace(/[^\w.~-]/g, '').length < 3 || lit === part) continue;
      const tokens = globTokens(part);
      for (const sample of fencedSamples()) {
        const low = sample.toLowerCase();
        if (!low.startsWith(lit) && !lit.startsWith(low) && !low.startsWith(lit.replace(/\/[^/]*$/, ''))) continue;
        if (!globMatches(tokens, low)) continue;
        if (hits === 0 && ++matched > MAX_GLOBS) return refusal;
        if (hits++ >= 4) break;
        const why = read(raw.split(word).join(sample));
        if (why) return why;
      }
    }
    }
  }
  // every one-letter-class word rewritten at once (a word is cut out whole: split on it, joined with its plain path), read once
  for (const plain of plains) {
    if (!plain.size) continue;
    const why = read(raw.replace(/[^\s;&|<>()]+/g, (w) => plain.get(w) ?? w));
    if (why) return why;
  }
  return null;
}
// #5142: a shell started with -c (bash -lc $'...', sh -c '...', pwsh -Command "...", eval "...") runs the string it is
// given as a command, spelled however many quote layers deep. The layers are not guessed at by the rules above: each
// -c argument is decoded the way the shell reads it, one layer at a time, and the command that comes out is judged by the
// plain rules, as if typed. Linear: a decoded argument is part of the text it came from and only ever shorter, each layer
// is read once, and the total read is capped (over the cap, or past MAX_LAYERS, a command that still names a fence path
// is refused)
const MAX_LAYERS = 8;
const SHELLISH = /^(?:bash|sh|zsh|dash|ksh|ash|busybox|su|pwsh|powershell|cmd|eval|iex|invoke-expression|xargs|ssh|sudo|env|exec|nohup|time|timeout|stdbuf|watch|script|flock)(?:\.exe|\.cmd)?$/i;
const PS_SHELL = /^(?:pwsh|powershell)(?:\.exe)?$/i;
const EVALS = /^(?:eval|iex|invoke-expression)$/i;
const ANSI_CHAR = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v', '\\': '\\', '\'': '\'', '"': '"', '?': '?' };
const WORD_END = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>']);
// one word from i, decoded as bash (ps false) or PowerShell reads it: [value, end]
function decodeWord(text, i, ps) {
  const n = text.length;
  let value = '';
  while (i < n && !WORD_END.has(text[i])) {
    const c = text[i];
    if (ps ? c === '`' : c === '\\') {
      if (i + 1 < n) value += text[i + 1];
      i += 2;
    } else if (c === '\'' || (!ps && c === '$' && text[i + 1] === '\'')) {
      const ansi = c === '$';
      i += ansi ? 2 : 1;
      for (; i < n; i++) {
        const d = text[i];
        if (d === '\'' && (!ps || text[i + 1] !== '\'')) break;
        if (ps && d === '\'') { value += d; i++; continue; }
        if (ansi && d === '\\' && i + 1 < n) {
          const e = text[++i], hex = e === 'x' ? /^[\da-f]{1,2}/i.exec(text.slice(i + 1, i + 3)) : null, oct = /^[0-7]{1,3}/.exec(text.slice(i, i + 3));
          if (hex) { value += String.fromCharCode(parseInt(hex[0], 16)); i += hex[0].length; }
          else if (oct) { value += String.fromCharCode(parseInt(oct[0], 8)); i += oct[0].length - 1; }
          else if (e === 'u' || e === 'U') {
            const code = /^[\da-f]{1,8}/i.exec(text.slice(i + 1, i + (e === 'u' ? 5 : 9)));
            if (code && parseInt(code[0], 16) <= 0x10ffff) { value += String.fromCodePoint(parseInt(code[0], 16)); i += code[0].length; } else value += `\\${e}`;
          } else if (e === 'c' && i + 1 < n) value += String.fromCharCode(text.charCodeAt(++i) & 31);
          else value += ANSI_CHAR[e] ?? `\\${e}`;
        } else value += d;
      }
      i++;
    } else if (c === '"' || (!ps && c === '$' && text[i + 1] === '"')) {
      i += c === '$' ? 2 : 1;
      for (; i < n; i++) {
        const d = text[i];
        if (d === '"' && !(ps && text[i + 1] === '"')) break;
        if (ps && d === '"') { value += d; i++; continue; }
        if (ps ? d === '`' : d === '\\' && /["$`\\\n]/.test(text[i + 1] ?? '')) {
          if (i + 1 < n) value += text[++i];
        } else value += d;
      }
      i++;
    } else { value += c; i++; }
  }
  return [value, i];
}
// the commands that -c arguments hold, at every layer: { found: [string], over: a layer or the cap was passed }
// A word is decoded by the shell the text it stands in is written for: the seat's own shell for the command line (bash and
// PowerShell are both tried, the guard cannot tell which), then the shell that program the string was handed to is (pwsh:
// PowerShell, the others: bash). Every word after a -c style flag counts, not only the next (bash -ce, -c --, -c -e), and
// the arguments of one such command are also joined as eval and PowerShell's -Command join them (eval 'echo x >' file)
const CMD_CARET = /\^(.)/g;
// cmd keeps its quotes out of what it runs, and %X:~0,0% is nothing
const CMD_EMPTY = /%[^%\s:]{1,40}:~-?\d+,0%/g;
// bash -c 'string' name word ...: the string is the first word that is no option (an option -o / -O takes a word), then $0 and
// $1... A $N, ${N}, ${N:-w} ${N:+w} $@ $* $# in it is replaced by what it stands for, once for each shift the string does and
// again for the words a set -- gives it. Each reading is judged as if typed
const POSITIONAL_G = /\$(?:\{([^}]{1,80})\}|([0-9@*#]))/g;
const POSITIONAL_PART = /^(\d+|[@*#])(?::?([-=+?])(.*))?$/s;
function withPositionals(str, zero, pos) {
  return str.replace(POSITIONAL_G, (m, braced, plain) => {
    const part = POSITIONAL_PART.exec(braced ?? plain);
    if (!part) return m;
    const [, name, op, word = ''] = part;
    const v = name === '@' || name === '*' ? pos.join(' ') : name === '#' ? String(pos.length) : name === '0' ? zero : (pos[+name - 1] ?? '');
    if (!op || op === '?') return v;
    if (op === '+') return v !== '' ? word : '';
    return v !== '' ? v : word;
  });
}
// What the positional parameters of a string can do that is not modelled here (a slice, a trim or a replacement of one, an
// indirection, a count in arithmetic, a shift or set inside a loop or a substitution): the string is then refused when it
// could hold a fenced name, rather than expanded
const POSITIONAL_ANY = /\$(?:\{[!#]?(?:[\d@*#!]|\w{1,40}\[[@*]\])|[\d@*#!])|\$\(\(/;
const POSITIONAL_SIMPLE = /^(?:\d+|[@*#])(?::?[-=+?][^}]*)?$/s;
function modelled(str) {
  for (const m of str.matchAll(/\$\{([^}]{1,80})\}/g)) if (!POSITIONAL_SIMPLE.test(m[1]) && /^[!#]?[\d@*#!]/.test(m[1])) return false;
  // (two plain tests each, never one pattern that runs across the text: that was quadratic on a long run of loop words)
  if (/\$\(\(|\$\{!/.test(str)) return false;
  if (/\b(?:while|until|for)\b/.test(str) && /\bshift\b/.test(str)) return false;
  if (/\bset[ \t]+--/.test(str) && /\$[@*]/.test(str)) return false;
  return true;
}
// a positional that stands glued to text, where a fenced name's letters could be: .co$1, ${1}dex/, .c$@
const GLUED_POSITIONAL = /\.\$(?:\{[^}]{1,80}\}|[\d@*#!])/;
const CMD_LATE = /%[^%\s]{1,40}:~|![\w]{1,40}!/;
const CMD_WRITES = />|\b(?:copy|move|del|erase|ren|rename|mklink|xcopy|robocopy|type)\b|\bnul\b/i;
// { readings: [command], over: the expansion would pass the bound, unmodelled: positionals used in a way not modelled }
function positionalReadings(args, cap) {
  let k = 0;
  while (k < args.length && /^[-+]/.test(args[k])) k += /^[-+][oO]$/.test(args[k]) ? 2 : 1;
  const str = args[k];
  const none = { readings: [], over: false, unmodelled: false, str };
  if (str === undefined || !/\$|\bshift\b|\bset\b/.test(str)) return none;
  const zero = args[k + 1] ?? '', pos = args.slice(k + 2), out = [];
  const unmodelled = POSITIONAL_ANY.test(str) && !modelled(str);
  // the length a reading would have, before it is built: each $@ or $* is every word
  const refs = (str.match(/\$(?:[@*]|\{[@*])/g) ?? []).length, joined = pos.reduce((n, w) => n + w.length + 1, 0);
  let shifts = 0;
  for (const m of str.matchAll(/\bshift(?:[ \t]+(\d{1,2}))?\b/g)) shifts += +(m[1] ?? 1);
  const readings = Math.min(shifts, 9) + 2;
  if ((str.length + refs * joined) * readings > cap) return { ...none, over: refs > 0 };
  for (let n = 0; n <= Math.min(shifts, 9); n++) out.push(withPositionals(str, zero, pos.slice(n)));
  const set = /\bset[ \t]+--[ \t]+([^;&|\n]*)/.exec(str);
  if (set) out.push(withPositionals(str, zero, set[1].trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ''))));
  return { readings: out.filter((r) => r !== str), over: false, unmodelled, str };
}
// a $'...' word read as bash reads it, in a command that is judged as written (its . is a dot)
const ANSI_WORD = /\$\x27(?:\\.|[^\x27\\])*\x27/g;
const ansiRead = (text) => (text.includes("$'") ? text.replace(ANSI_WORD, (w) => decodeWord(w, 0, false)[0]) : text);
// (a switch with one dash or plus, or cmd's: a long option such as --rcfile is no -c cluster; Git Bash keeps // for cmd's)
const C_FLAG = /^(?:[-+][a-z]{1,10}|\/{1,2}[a-z]{1,10})$/i;
const isCFlag = (w) => C_FLAG.test(w) && /[ck]/i.test(w);
function layeredCommands(raw) {
  const found = new Set(), out = [], limit = 8 * raw.length + 4096;
  let spent = 0, over = false;
  const queue = [[raw, 1, false], [raw, 1, true]];
  while (queue.length) {
    const [text, depth, ps] = queue.pop();
    let shell = null, takes = false, childPs = false, childCmd = false, args = [], i = 0;
    const add = (given) => {
      const value = childCmd ? given.replace(/"/g, '').replace(CMD_EMPTY, '').replace(CMD_CARET, '$1') : given; // cmd drops its escape ^ before it runs the string
      const key = `${childPs ? 'p' : 'b'}${value}`;
      if (!value || found.has(key)) return;
      found.add(key);
      out.push(value);
      if (depth >= MAX_LAYERS) over ||= RAW_HINT.test(value);
      else queue.push([value, depth + 1, childPs]);
    };
    const flush = () => {
      if (args.length > 1) add(args.join(' '));
      if (args.length > 0 && !childPs && !childCmd) {
        const got = positionalReadings(args, limit);
        for (const read of got.readings) add(read);
        // positionals used in a way that is not modelled, or too many to expand: refused when they could hold a fenced name
        if (got.over || (got.unmodelled && RAW_HINT.test(args.join(' ')))) over = true;
        if (got.unmodelled && got.str && GLUED_POSITIONAL.test(got.str)) over = true;
      }
      // cmd expands %X:~0,0% and !v! after it has read the string: a write that uses them cannot be read
      if (childCmd && args.some((w) => CMD_LATE.test(w) && CMD_WRITES.test(w))) over = true;
      shell = null; takes = false; childCmd = false; args = [];
    };
    while (i < text.length) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
      if (WORD_END.has(c)) { flush(); i++; continue; }
      const [value, end] = decodeWord(text, i, ps);
      spent += end - i;
      if (spent > limit) return { found: out, over: true };
      if (takes) {
        if (/[\s<>]/.test(value)) add(value);
        args.push(value);
      } else {
        const name = value.replace(/^.*[\\/]/, '');
        if (SHELLISH.test(name)) {
          shell = name;
          if (EVALS.test(name)) { takes = true; childPs = /^(?:iex|invoke-expression)$/i.test(name); }
        } else if (shell !== null && isCFlag(value)) { takes = true; childPs = PS_SHELL.test(shell); childCmd = /^cmd(?:\.exe)?$/i.test(shell); }
      }
      i = Math.max(end, i + 1);
    }
    flush();
  }
  return { found: out, over };
}
// (a -c style flag or an eval word somewhere: no such word, no layer to read)
const HAS_C_FLAG = /(?<![\w.\\/-])(?:[-+/]{1,2}[a-z]{0,9}[ck][a-z]{0,9}(?![\w-])|(?:eval|iex|invoke-expression)(?![\w-]))/i;
function peeledFence(raw, cwd) {
  const flagged = HAS_C_FLAG.test(raw);
  if (!flagged && !raw.includes("$'")) return null;
  const { found, over } = flagged ? layeredCommands(raw) : { found: [], over: false };
  if (over) return FENCE;
  for (const inner of [raw, ...found]) {
    const read = ansiRead(inner);
    const why = (read === inner ? null : fenceRead(read, cwd)) ?? (inner === raw ? null : fenceRead(inner, cwd));
    if (why) return why;
  }
  return null;
}
// #5111: a separator inside a quoted target ends no command, but the segments are cut there, which leaves the writer in
// one piece and the file's name in the next. A second reading, judged as well as the first, never instead, holds such a
// word together: a quoted word with no blank in it, and, in any quoted string, a piece of a path that /.. takes out
// again. Linear: each run is read from its one start
const BARE_QUOTED = /(?<=[\x22\x27])[^\x22\x27\s]+(?=[\x22\x27])/g;
// (PR 324 review: a blank or a newline in the word too, a quoted word that a /.. walk follows as its own, and the pipeline
// inside the $( ) or backticks that ask git for its folder, which would cut the segment there)
const HELD_PIECE_SEP = /[;&|<>\r\n]/g;
const HELD_SEP = /[;&|<>\s]/g;
const GONE_PIECE = /(?<=[\\/\x22\x27])[^\\/\x22\x27]+(?=[\\/]+\.\.[\\/])/g;
const WALKS_ON = /^[\\/]+\.\.[\\/]/;
const GIT_DIR_PIPED = /(rev-parse[ \t]+(?:--[\w=-]{1,40}[ \t]+){0,4}--(?:absolute-git-dir|git-common-dir|git-dir))[ \t]*\|[^)\x60]{0,100}(?=[)\x60])/g;
const heldPiece = (s) => s.replace(/[;&|]/g, '_');
const heldWord = (s, i, all) => (WALKS_ON.test(all.slice(i + s.length, i + s.length + 4)) ? s.replace(HELD_SEP, '_') : s.includes('..') ? s.replace(GONE_PIECE, (x) => x.replace(HELD_PIECE_SEP, '_')) : s);
// PR 324 review 2: the shell's words, each quoted string and each run between blanks and separators one piece of a word. A
// word with a quote in it and a /.. walk anywhere in it is one path: every blank, newline and separator inside its quotes
// is held together, however many levels the walk has and whatever stands between them (/, ./, //, further quoted pieces).
// One pass; an unclosed quote ends the reading of that word
const WALK = /[\\/]\.\.(?:[\\/]|$)/;
const WORD_BREAK = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '<', '>', '(', ')']);
function heldWords(text) {
  const n = text.length;
  let out = '', done = 0, i = 0;
  while (i < n) {
    if (WORD_BREAK.has(text[i])) { i++; continue; }
    const start = i;
    let quoted = false, closed = true;
    while (i < n && !WORD_BREAK.has(text[i])) {
      const d = text[i];
      if (d === '"' || d === "'") {
        quoted = true;
        let j = i + 1;
        for (; j < n && text[j] !== d; j++) if (d === '"' && text[j] === '\\') j++;
        if (j >= n) { closed = false; i = n; break; }
        i = j + 1;
      } else i += d === '\\' ? 2 : 1;
    }
    if (!quoted || !closed) continue;
    const word = text.slice(start, Math.min(i, n));
    if (!WALK.test(word)) continue;
    out += text.slice(done, start) + replaceQuoted(word, (s) => s.replace(HELD_SEP, '_'));
    done = Math.min(i, n);
  }
  return done ? out + text.slice(done) : text;
}
// the separators inside a $( ) or a pair of backticks are no end of a command for what the substitution fills in: a path
// built from git rev-parse --git-dir after a cd && stays one segment with the writer that uses it
const SUBST_SEP = /[;&|\n]/g;
function joinSubst(text) {
  if (!/\$\(|\x60/.test(text)) return text;
  let out = '', done = 0;
  const starts = /\$\(|\x60/g;
  for (let m; (m = starts.exec(text));) {
    const i = m.index, tick = m[0] === '\x60';
    const j = tick ? text.indexOf('\x60', i + 1) + 1 : pastSubstitution(text, i, '\\');
    if (tick && j === 0) break;
    out += text.slice(done, i) + text.slice(i, j).replace(SUBST_SEP, '_');
    done = j;
    starts.lastIndex = j;
  }
  return out + text.slice(done);
}
// (substitutions: only the git file rule joins what is inside a $( ), which the fence reads whole as it is)
const heldViews = (text, substitutions = false) => {
  const piped = text.replace(GIT_DIR_PIPED, '$1'); // (the held reading keeps no blank in a word; this one keeps them)
  const joined = substitutions ? joinSubst(piped) : piped;
  const held = replaceQuoted(joined.replace(BARE_QUOTED, heldPiece), heldWord, QUOTED_AT, DQ_BODY, true);
  // (a reading of its own: it holds a whole quoted command string that has a walk in it into one word, which only the word's
  // own path could be read from, so it never stands in for the one above)
  return [...new Set([text, piped, joined, held, heldWords(joined), ...heldReadings(joined)])];
};
// #7127: a ; & | inside quotes, or after a backslash, ends no command: the fence cut the line there, which left a writer in one piece and
// its fenced path in the next (sed '$a x;y' -i ~/.bashrc, tee x\;y ~/.claude/settings.json). A reading of its own holds them, judged as well
// as the first, never instead (stricter only). One pass; an unclosed quote is left as it is. A newline inside quotes is held too.
const QUOTED_SEP = /[;&|\n]/g;
// A quoted string that is itself a command line has real separators in it, judged as commands of their own (bash -c "cp a b; cat x",
// python -c "a; b", eval "a; b", echo "$(cp a b; cat x)"): holding those together would join the commands it holds (pinned #5086 rows).
const CODE_ARG = /(?:^|[\s;&|(\/\\])(?:eval|iex|invoke-expression|(?:sh|bash|zsh|dash|ksh|csh|tcsh|fish|su|python[\d.]*|node(?:js)?|deno|bun|perl|ruby|php|lua|pwsh|powershell|cmd)(?:\.exe)?(?:[ \t]+-[\w-]+(?:[ \t]+[^\s"'-][^\s"']*)?)*?[ \t]+-(?:[a-z]*[cer]|command))[ \t]+$/i;
// ... and the value of a long message option (gh pr comment --body "...", --title, --message) is text for a person, not a command's operand
// (R2 at b386d827: no shell named, such a body that quotes a command line was refused, and main allows it)
const MESSAGE_OPT = /(?:^|[\s=])--(?:body|message|title|notes|description|comment)(?:[ \t]+|=)$/i;
const codeString = (before, body) => /\$\(|\x60/.test(body) || CODE_ARG.test(before.slice(-120)) || MESSAGE_OPT.test(before.slice(-24));
// bash: a backslash escapes the next character, in double quotes too (\" does not end the string, \; is no separator). PowerShell: a backslash
// is a path character and no escape, and its escape is the backtick inside double quotes. Where a shell is named, that reading is held;
// where none is (evaluate's 'unknown'), both are, each judged: the pinned code rows allow the reading where a quoted run is code (R2 on PR 670)
function heldSeparators(text, bash = true) {
  if (!/[;&|]/.test(text) || !/[\\"'\x60]/.test(text)) return text;
  const n = text.length;
  let out = '', i = 0, code = false;
  while (i < n) {
    const c = text[i];
    if (bash && c === '\\') {
      out += /[;&|]/.test(text[i + 1] ?? '') ? '__' : text.slice(i, i + 2);
      i += 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < n && text[j] !== c; j++) if (c === '"' && (bash ? text[j] === '\\' : text[j] === '\x60')) j++;
      if (j >= n) { out += text.slice(i); break; } // never closed: the rest is read as it is
      const piece = text.slice(i, j + 1);
      // (a quote right after a ( closes nothing a command line opened). In the PowerShell reading, a quoted run after code ( python -c "..." )
      // is code too: where its string ends is the shell's to say, so nothing after it is held in that reading
      const isCode = codeString(text.slice(0, i), piece);
      code ||= isCode;
      out += text[i - 1] === '(' || isCode || (!bash && code) ? piece : piece.replace(QUOTED_SEP, '_');
      i = j + 1;
    } else { out += c; i++; }
  }
  return out;
}
const heldReadings = (text) => (stripShell === 'powershell' ? [heldSeparators(text, false)] : stripShell === null ? [heldSeparators(text, true)]
  : [heldSeparators(text, true), heldSeparators(text, false)]);
// as rawAndJoined, with the taker walk's text cut before the lines are joined: a body line that ends in a backtick
// would otherwise swallow the closing line. cut: what leaves a body out of that walk (nothing for a script file's text,
// as the line that runs or sources it may have renamed the interpreter)
const WHOLE = (text) => text;
// #4775, #4837: a command substitution runs wherever bash expands it (outside single quotes: bare, in double quotes, in a ${ }, in a
// $(( ))), and a PowerShell subexpression $( ) runs in double quotes. The quoted text is blanked in the reading above, so each body
// is judged as a command of its own, nested ones in turn. One pass finds the bodies (single-quoted text and an escaped character
// are skipped, a quote opened inside a body is closed inside it, a body ends where its parentheses balance); each body is judged
// again at most to 8 levels, and the text read in all is capped at 8 times the command: linear
const SUBSTITUTION_DEPTH = 8;
function substitutionBodies(text, ps = false) {
  const bodies = [];
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === (ps ? '`' : '\\') && quote !== "'") {
      i++;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = '';
      continue;
    }
    // inside double quotes an apostrophe is a letter, in bash and in PowerShell
    if (quote === '"') {
      if (c === '"') quote = '';
    } else if (c === "'") quote = "'";
    else if (c === '"') quote = '"';
    if (c === '$' && text[i + 1] === '(' && quote !== "'") {
      const { end, cased } = bodyEnd(text, i + 1, ps);
      // a case arm's ) closes nothing: a body that holds a case runs to the end of the text, judged as the rest of the line
      bodies.push(text.slice(i + 2, cased ? text.length : end));
      i = cased ? text.length : end;
    } else if (c === '`' && !ps && quote !== "'") {
      const j = text.indexOf('`', i + 1);
      if (j < 0) break;
      bodies.push(text.slice(i + 1, j));
      i = j;
    }
  }
  return bodies;
}
// where the ( at `at` closes: brackets are counted outside quotes, comments (a # that starts a word, to the line end) and the lines
// of a quoted-delimiter here-document; a case word in the body says an arm's ) may be counted wrongly (cased)
function bodyEnd(text, at, ps) {
  let depth = 0, inner = '', cased = false;
  let heredoc = '';
  for (let j = at; j < text.length; j++) {
    const d = text[j];
    if (heredoc !== '') {
      // skip lines to the one that is the delimiter
      const nl = text.indexOf('\n', j);
      const line = text.slice(j, nl < 0 ? text.length : nl).replace(/^\t+/, '').replace(/\r$/, '');
      if (line === heredoc) heredoc = '';
      if (nl < 0) return { end: text.length, cased: true };
      j = nl;
      continue;
    }
    if (d === (ps ? '`' : '\\') && inner !== "'") j++;
    else if (d === '`' && inner !== "'" && !ps) {
      // a backtick span is a body of its own: a ) in it closes nothing here (bash pairs the backticks left to right, a backslash escapes)
      for (j++; j < text.length && text[j] !== '`'; j++) if (text[j] === '\\') j++;
    } else if (inner !== '') {
      if (d === inner) inner = '';
    } else if (d === "'" || d === '"') inner = d;
    else if (d === '#' && (j === at + 1 || /[\s;&|(]/.test(text[j - 1]))) {
      const nl = text.indexOf('\n', j);
      if (nl < 0) return { end: text.length, cased: true };
      j = nl - 1;
    } else if (d === '<' && text[j + 1] === '<' && text[j + 2] !== '<') {
      const m = /^<<-?[ \t]*(?:(['"])([\w.-]{1,64})\1|([\w.-]{1,64}))/.exec(text.slice(j, j + 90));
      if (m) {
        heredoc = m[2] ?? m[3];
        const nl = text.indexOf('\n', j);
        if (nl < 0) return { end: text.length, cased: true };
        j = nl;
        continue;
      }
    } else if (d === '(') depth++;
    else if (d === ')' && --depth === 0) return { end: j, cased };
    else if (/[cC]/.test(d) && !/[\w.-]/.test(text[j - 1] ?? ' ') && /^case(?![\w-])/i.test(text.slice(j, j + 5))) cased = true;
  }
  // no close: to the end of the text
  return { end: text.length, cased: true };
}
// A here-document body inside a substitution is read as code (PR 325's ruling: a body is not told from commands), except the
// message text the first reading already dropped (#5941): a typed command's `gh pr create --body "$(cat <<'EOF' ... EOF)"`,
// whose prose ('s, backticks) was read as a substitution of its own and refused. Only what stripMessages drops is left out
// (its text-writer rule, linear): a quoted heredoc whose cat feeds a message command's argument. A body that talks of a seat
// variable is text too (#7148, which reverses that part of PR 325's ruling: the first reading already leaves a message command's
// quoted text out whatever it names). A script file's text (typed false) stays whole (#4758), and a command over MESSAGE_DOC_MAX
// is read as before, so the extra reading is bounded and the linear-time pins stay as they are.
// Any quoted heredoc header starts the second reading: a --body-file - heredoc whose prose holds a backtick pair (`CB_ROLE`) is a
// substitution to it as well; it reads the text stripMessages leaves, so only what that already drops goes out of the reading.
const MESSAGE_DOC = /<<-?[ \t]*['"]/;
const MESSAGE_DOC_MAX = 32768;
// #6927: and the same for a quoted heredoc outside any substitution that stripMessages drops as text (cat > r.mjs <<'EOF' with
// `read '$1'` in a JS line): bash expands nothing in it. A body it keeps (bash <<'EOF', cat <<'EOF' | sh) is read as before.
// Only a heredoc that is a message (a "$(cat <<'EOF' ...)" word, or fed to --body-file -) is text where the command names a seat variable
// (#7148); any other quoted heredoc (a script file's text, cat>r.mjs, cat > "r x.mjs") keeps #6927's gate and stays whole
const MESSAGE_ONLY_DOC = /"\$\([ \t]*cat[ \t]*<<-?[ \t]*['"]|(?:--body-file|--file|-F)[ \t]+-[ \t]+<<-?[ \t]*['"]/g;
const QUOTED_DOCS = /<<-?[ \t]*['"]/g;
// (all or nothing: one script's heredoc beside a message's keeps the gate for every body)
const allMessageDocs = (text) => (text.match(MESSAGE_ONLY_DOC)?.length ?? 0) >= (text.match(QUOTED_DOCS)?.length ?? 0);
// #7235: joinLines turns a backtick before a line end into a space, so a message heredoc whose last body line ends in a backtick span
// (read `x`) swallowed its delimiter line: the heredoc no longer ended, stripMessages kept the body, and the taker walk read it as shell.
// The body the first reading drops as text is left out before the lines are joined, so a join never crosses its end. Its header is a
// whole line that ends in neither a backslash nor a backtick (writesText), so what is left joins as before
const joinedText = (text) => {
  const joined = joinLines(text);
  return joined === text || !text.includes('<<') ? joined : joinLines(withoutTextDocs(text, false, []));
};
function judgeSeatVars(command, cut = withoutScriptBody, typed = true, depth = 0, budget = { left: 8 * String(command ?? '').length + 4000 }, ps = false, judgeOne = seatVarChangeOne) {
  const outside = cut(command), joined = joinedText(command);
  const own = judgeOne(command, outside, typed, ps) ?? (joined === command ? null : judgeOne(joined, joinedText(outside), typed, ps));
  // #6937: after PowerShell's --% a quote opens nothing, so each later line of the text stands as a statement of its own: read line by line
  if (!own && typeof command === 'string' && /[\r\n]/.test(command) && STOP_WORD.test(command)) {
    for (const line of command.split(/\r\n|[\r\n]/)) {
      const why = judgeSeatVars(line, cut, typed, depth, budget, ps, judgeOne);
      if (why) return why;
    }
  }
  if (own || typeof command !== 'string' || !/\$\(|`/.test(command)) return own;
  const scanned = typed && command.length <= MESSAGE_DOC_MAX && MESSAGE_DOC.test(outside) && (allMessageDocs(outside) || !SEAT_VARS.test(command)) ? seatText(outside) : outside;
  // a body left unread at the depth limit is refused, not passed
  if (depth >= SUBSTITUTION_DEPTH) return substitutionBodies(scanned, ps).length > 0 ? SEAT_VARS_CHANGE : null;
  for (const body of substitutionBodies(scanned, ps)) {
    budget.left -= body.length;
    if (budget.left < 0) return SEAT_VARS_CHANGE;
    const why = judgeSeatVars(body, cut, typed, depth + 1, budget, ps, judgeOne);
    if (why) return why;
  }
  return null;
}
// a script file's text: no body is left out of the taker walk (#4949), and no text is exempt (#4758)
// #4861: the same verdict with a truer reason when the command names neither seat variable and passes once its inline
// scripts' text is taken out. Only text the shell hands over as written is taken out: a heredoc with a quoted delimiter
// whose header line ends at it, or a -c or -e string with no $( or backtick in double quotes
// #4949: also a heredoc that cat writes to a script file, with no substitution in the file's name
const QUOTED_MARK = String.raw`<<-?[ \t]*(?:\x22\w+\x22|\x27\w+\x27)`;
const FED_SCRIPT = String.raw`${SCRIPT_CALL}[ \t]*${QUOTED_MARK}`;
const SCRIPT_NAME = String.raw`\.(?:py|[cm]?js|ts|rb|pl)`;
const SCRIPT_FILE = String.raw`(?:\x22(?:[^\x22$\x60\x5c]|\$(?!\())*${SCRIPT_NAME}\x22|[^\s;&|<>()\x60\x22\x27]+${SCRIPT_NAME})`;
const WRITTEN_SCRIPT = String.raw`cat[ \t]*(?:>[ \t]*${SCRIPT_FILE}[ \t]*${QUOTED_MARK}|${QUOTED_MARK}[ \t]*>[ \t]*${SCRIPT_FILE})`;
const SCRIPT_HEADER = new RegExp(String.raw`(?:^|&&|;)[ \t]*${FED_SCRIPT}[ \t]*\r?$`);
const SCRIPT_WRITE_HEADER = new RegExp(String.raw`(?:^|&&|;)[ \t]*${WRITTEN_SCRIPT}[ \t]*\r?$`);
// a bare delimiter on such a line, quoted here so the heredoc reader takes its body. Only in a command with no
// substitution at all, as the shell then hands every body over as written (a quoted body kept in the text would read as
// plain text being written, and pass)
const BARE_WRITE_MARK = new RegExp(String.raw`((?:^|&&|;)[ \t]*cat[ \t]*(?:>[ \t]*${SCRIPT_FILE}[ \t]*<<-?[ \t]*(?=\w+[ \t]*\r?$)|<<-?[ \t]*(?=\w+[ \t]*>[ \t]*${SCRIPT_FILE}[ \t]*\r?$)))([A-Za-z_]\w*)`, 'gm');
const SCRIPT_ARG = /(?<![\w.\\/-])((?:(?:python3?|py(?:[ \t]+-3)?)(?:\.exe)?[ \t]+-c|(?:node|deno|bun|ruby|perl)(?:\.exe)?[ \t]+-e)[ \t]+)("[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*')/g;
const SHELL_FILLS = /\$\(|\x60/;
function onlyFromScript(command) {
  if (SEAT_VARS.test(command)) return false;
  const bare = !SHELL_FILLS.test(command);
  const text = bare ? command.replace(BARE_WRITE_MARK, "$1'$2'") : command;
  const taken = (line) => SCRIPT_HEADER.test(line) || (bare && SCRIPT_WRITE_HEADER.test(line));
  const rest = replaceHeredocs(text, (all, line, id) => (taken(line) ? `${line}\n${id}` : all))
    .replace(SCRIPT_ARG, (all, head, text) => (text[0] === '"' && SHELL_FILLS.test(text) ? all : `${head}""`));
  return rest !== command && judgeSeatVars(rest) === null;
}
// #6956: rg puts every line of the file RIPGREP_CONFIG_PATH names before its own arguments, so a --pre line there runs a
// program on each file it searches, which the guard (reading rg --pre on the command line) never sees. Setting the variable is
// refused for every role, in any spelling: an assignment (X=, $env:X =, env X=, declare -x X=), or the name in a segment with a
// word that sets or exports a variable. Read as written and with quotes, backticks and backslashes gone (env RIPGREP_CONFIG_PAT""H=c).
// Reading it ($X, ${X}, $env:X with no =) and naming it as text (rg RIPGREP_CONFIG_PATH kit) pass. Linear: one pass per segment
const RG_CONFIG_WHY = 'RIPGREP_CONFIG_PATH makes rg read its options from a file, and a --pre line there runs a program the guard never reads: give rg its options on its command line (and rg --no-config ignores a config already set)';
const RG_CONFIG_SET = /(?<![\w$]|\$\{)RIPGREP_CONFIG_PATH(?!\w)\}?[ \t]*\+?=(?!=)/i;
const RG_CONFIG_NAME = /(?<![\w$]|\$\{)RIPGREP_CONFIG_PATH(?!\w)/i;
const RG_CONFIG_SETTER = /(?<![\w.$:\\/-])(?:export|declare|typeset|local|readonly|read|mapfile|readarray|getopts|let|setx|setenv|putenv|set|set-item|si|new-item|ni|set-content|sc|add-content|ac|set-variable|sv|new-variable|nv|copy-item|cpi|rename-item|rni|move-item|mi|launchctl|printf[ \t]+-v)(?![\w-])|SetEnvironmentVariable/i;
function ripgrepConfigSet(command) {
  if (!/RIPGREP/i.test(command)) return null;
  const text = stripMessages(command);
  for (const t of [text, text.replace(/["'\x60\\]/g, '')]) {
    if (RG_CONFIG_SET.test(t)) return RG_CONFIG_WHY;
    for (const seg of t.split(/[;&|\r\n]/)) if (RG_CONFIG_NAME.test(seg) && RG_CONFIG_SETTER.test(seg)) return RG_CONFIG_WHY;
  }
  return null;
}
function seatVarChange(command, shell) {
  const ps = shell === 'powershell'; // only where the hook says so: a cmdlet name in a bash command must not switch the reading
  const why = judgeSeatVars(command, withoutScriptBody, true, 0, undefined, ps);
  return why && onlyFromScript(command) ? SEAT_VARS_IN_SCRIPT : why;
}
// #7050: ${g:-F}, ${g:=F}, ${g-F}, ${g+F}, ${g:?F} can each stand for F, so the text is judged once more with every such
// expansion read as its word. Innermost first, a bounded number of passes; a nesting deeper than that keeps its $ and
// is refused where a fenced path is named
// The name is a word (with an array subscript), a digit run (${1:-F}, ${10:-F}) or a special parameter (${@:-F} ${*:-F} ${#:-F} ${?:-F} ${$:-F} ${!:-F} ${-:-F}): bash gives each the word when it is unset or empty
const PARAM_DEFAULT_NAME = String.raw`(?:[A-Za-z_]\w*(?:\[[^\]{}]*\])?|\d+|[@*#?$!-])`;
const PARAM_DEFAULT = new RegExp(String.raw`\$\{${PARAM_DEFAULT_NAME}:?[-=+?]([^{}]*)\}`, 'g');
const PARAM_LEFT = new RegExp(String.raw`\$\{${PARAM_DEFAULT_NAME}:?[-=+?][^{}]*\}`);
// what is left after the passes (a nesting deeper than PARAM_PASSES): the openers and braces are blanked so the word between them is judged
const PARAM_OPEN = new RegExp(String.raw`\$\{${PARAM_DEFAULT_NAME}:?[-=+?]|[{}]`, 'g');
const PARAM_PASSES = 8;
const PATH_PARAM = new RegExp(String.raw`\$\{(?:!([A-Za-z_]\w*)\}|${PARAM_DEFAULT_NAME}\/\/?)`, 'g');
function parameterPaths(text) {
  if (!text.includes('${!') && !text.includes('/')) return text;
  const read = maskLiteral(text);
  let ends, vars, from = 0, out = '';
  for (const match of read.matchAll(PATH_PARAM)) {
    if (match.index < from) continue;
    ends ??= substitutionEnds(read).closeBrace;
    const end = ends.get(match.index);
    if (end === undefined) continue;
    let value;
    if (match[1]) {
      vars ??= literalAssignments(text).vars;
      const target = vars.get(match[1]);
      if (!target || !/^[A-Za-z_]\w*$/.test(target)) continue;
      value = '${' + target + '}';
    } else {
      // The unescaped slash after the pattern starts the possible replacement path.
      let slash = match.index + match[0].length;
      while (slash < end - 1 && read[slash] !== '/') slash++;
      value = text.slice(slash + 1, end - 1);
    }
    out += text.slice(from, match.index) + value;
    from = end;
  }
  return from ? out + text.slice(from) : text;
}
function paramDefaults(text) {
  let out = text;
  for (let i = 0; i < PARAM_PASSES && out.includes('${'); i++) {
    const next = out.replace(PARAM_DEFAULT, '$1');
    if (next === out) break;
    out = next;
  }
  return out;
}
// #7050: xargs hands the names a stage before it prints (echo F | xargs -I{} cp /tmp/x {}) to the command it runs. Where
// such a stage names a fenced path, the run is refused if it writes them: a writer, or a > into the -I/-i/--replace
// string. With a replace string the run must use it; without one the names are appended, so any writer counts. The run
// is read to the end of its statement, past later pipes, as a quoted -c string may hold one. One pass per statement
const XARGS_REPLACE = /(?<=^|\s)(?:-I[ \t]*(["']?)(\S+?)\1(?=\s)|-i(\S*)|--replace(?:=(\S+))?)(?=\s)/;
function xargsFenceWrite(text, printed) {
  if (!XARGS.test(text)) return false;
  for (const statement of text.split(/;|&&|\|\||\n/)) {
    const at = statement.search(XARGS);
    if (at < 0 || !fencePath(statement.slice(0, at))) continue;
    let run = statement.slice(at).replace(XARGS, ' ') + ' ';
    const m = XARGS_REPLACE.exec(run);
    const mark = m ? (m[2] ?? (m[3] || m[4] || '{}')) : null;
    if (m) run = run.slice(0, m.index) + ' ' + run.slice(m.index + m[0].length);
    if (mark && !run.includes(mark)) continue;
    if (FENCE_WRITER.test(run) || (run.match(SEGMENTS) ?? []).some((s) => writes(s, printed, () => false))) return true;
    if (mark && new RegExp(String.raw`>[ \t]*["']?${mark.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`).test(run)) return true;
  }
  return false;
}
// statements: the further reading of #5086, where a line may be one statement of an inline script
// #7010: a variable the same command sets to a literal (f=.claude/settings.json; echo x >> $f) is its value where it is used,
// a few passes deep (d=.claude; f=$d/settings.json). A value that still holds $ or a backtick is not a literal (a single-quoted
// '$f' stays '$f'; filling it with itself grows the text). One map of the last literal, then one replace per pass. A write
// through a variable that was not set to a literal cannot be resolved: it is refused. So is a write target that is a
// variable the command itself fills from something else (for f in, read f, f=$(...), printf -v f, mapfile) where the
// command names a fenced path. A variable the command never sets is as unknown as in echo x >> $f alone, and a fenced
// file that is only read keeps reads open (R2 round 2: cat F > "$OUT"). The filled text is judged once
const FILLED_NAME = /(?:>>?|\btee(?:[ \t]+-\w+)*)[ \t]*["']?\$\{?([A-Za-z_]\w*)/g;
// names a command gives a value it reads at run time: a loop word, read and mapfile's names, printf -v, and an assignment
// whose value starts with $, a backtick or a quote (a literal one was filled in already)
const BOUND_VAR = /(?:^|[\s;&|(])(?:(?:for|select)[ \t]+([A-Za-z_]\w*)|printf[ \t]+-v[ \t]*([A-Za-z_]\w*)|([A-Za-z_]\w*)=(?=[$`"']))/g;
const READ_SEG = /(?:^|[\s;&|(])(?:read|mapfile|readarray)(?=[ \t])([^;&|\n]*)/g;
const TARGET_VAR = /\$\{?([A-Za-z_]\w*)/g;
const FILL_VAR = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
// #7159: a bash nameref (declare -n r=p, typeset -n, local -n, also declare -n r; r=p) makes $r stand for $p. The first assignment to r
// binds it to the variable p names; a later one sets p. So $r fills with p's literal (a chain too, a few links), is unsafe where p is, and
// is bound where p is (boundVars). The declaration is found by its -n flag among the flags, whatever else it bundles (-nr, -g -n, --), and its
// items are read as the shell reads them (quotes dropped: declare -n "r=p"). A declaration this cannot read (an item that is no name, or a value
// that is no name), and a chain that is still a nameref after 8 links, leave the name unsafe: a write through it is refused where a fenced path
// is named (PR 690 review, R2).
const NAMEREF_DECL = /(?:^|[\s;&|({])(?:declare|typeset|local)[ \t]+((?:--?[A-Za-z]*[ \t]+)+)([^;&|()\n]*)/g;
const NAMEREF_ITEM = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;
function namerefDecls(text) {
  const decls = [];
  if (!/(?:declare|typeset|local)[ \t]+-/.test(text)) return decls;
  for (const m of text.matchAll(NAMEREF_DECL)) {
    if (!/(?:^|\s)-[A-Za-z]*n/.test(m[1])) continue;
    const items = [];
    for (const raw of m[2].match(NAMEREF_ITEM) ?? []) {
      const item = raw.replace(/["']/g, ''); // quote removal, wherever the quotes stand ("r"=p, r="p")
      const eq = item.indexOf('=');
      items.push({ name: eq < 0 ? item : item.slice(0, eq), value: eq < 0 ? null : item.slice(eq + 1) });
    }
    decls.push({ from: m.index, to: m.index + m[0].length, items });
  }
  return decls;
}
const LAST_LINK = 8;
function literalAssignments(text) {
  const vars = new Map(), unsafe = new Set(), refs = new Map();
  const decls = namerefDecls(text), nameref = new Set();
  for (const d of decls) {
    for (const { name, value } of d.items) {
      if (!/^[A-Za-z_]\w*$/.test(name)) { const id = /^[A-Za-z_]\w*/.exec(name)?.[0]; if (id) { nameref.add(id); unsafe.add(id); } continue; }
      nameref.add(name);
      // bound by the declaration: the value names a variable
      if (value !== null) { if (/^[A-Za-z_]\w*$/.test(value)) refs.set(name, value); else unsafe.add(name); }
    }
  }
  const inDecl = (at) => decls.some((d) => at >= d.from && at < d.to);
  const last = (name) => { for (let k = 0; k < LAST_LINK && refs.has(name); k++) name = refs.get(name); return refs.has(name) ? null : name; };
  VAR_SET.lastIndex = 0;
  for (const m of text.matchAll(VAR_SET)) {
    // a value cut short by a $ or a quote (f=$d/x) is not a literal: it is read once $d is filled in, on the next pass
    if (!/^(?:[\s;&|)]|$)/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 1))) continue;
    const value = m[2].replace(/^(['"])([^]*)\1$/, '$2');
    if (nameref.has(m[1])) {
      if (inDecl(m.index)) continue; // the declaration's own binding, taken above
      if (!refs.has(m[1])) {
        // binding: the value names a variable
        if (/^[A-Za-z_]\w*$/.test(value)) { refs.set(m[1], value); unsafe.delete(m[1]); } else { vars.delete(m[1]); unsafe.add(m[1]); }
      } else {
        // assigning through the nameref sets the variable it names
        const target = last(m[1]);
        if (target === null) { unsafe.add(m[1]); continue; }
        if (/[$`]/.test(value)) { vars.delete(target); unsafe.add(target); } else { unsafe.delete(target); vars.set(target, value); }
      }
      continue;
    }
    if (/[$`]/.test(value)) { vars.delete(m[1]); unsafe.add(m[1]); }
    else { unsafe.delete(m[1]); vars.set(m[1], value); }
  }
  for (const r of refs.keys()) {
    const target = last(r);
    if (target === null) unsafe.add(r);
    else if (vars.has(target)) vars.set(r, vars.get(target));
    else if (unsafe.has(target)) unsafe.add(r);
  }
  return { vars, unsafe, refs };
}
function fillVars(text) {
  let out = text;
  for (let pass = 0; pass < 3 && out.includes('$'); pass++) {
    const { vars } = literalAssignments(out);
    if (vars.size === 0) break;
    FILL_VAR.lastIndex = 0;
    const next = out.replace(FILL_VAR, (all, braced, bare) => vars.get(braced || bare) ?? all);
    if (next === out) break;
    out = next;
  }
  return out;
}
// #5171: PowerShell sets a variable as $a = value, typed ([string[]]$a), scoped ($script:a), braced (${a}), with += and the
// like, several at once ($x, $y = ...), or with Set-Variable (set, sv, New-Variable, nv), and reads one case-blind ($A is $a),
// also by splatting (@a). This view spells those the way #7010 reads bash: one quoted string or number that ends the statement
// is its text (a='x'), anything else (a list too) a value read at run time (a=$_), Set-Variable's words and the names of a
// several-at-once assignment are all taken as set at run time, which fails closed. Judged beside the plain text, never
// instead of it, so it only adds refusals; one linear pass per pattern
const PS_SCOPED = /\$(?:script|global|local|private|using):(?=[A-Za-z_])/gi;
const PS_BRACED = /\$\{([A-Za-z_]\w*)\}/g;
const PS_TYPED = /\[[\w.[\]]{1,64}\][ \t]*(?=\$[A-Za-z_])/g;
const PS_SPLAT = /(?<![\w@.])@(?=[A-Za-z_]\w*(?![\w.@]))/g;
// (a quoted string or a number: a bare word on the right of = is a command PowerShell runs, R3 on 14516cf0)
const PS_ITEM = String.raw`(?:'[^'\n]*'|"[^"$\x60\n]*"|-?\d+(?:\.\d+)?)`;
// one item, then the statement ends, or it is computed: a pipe or a chain goes on with the value, and a list (or @(...)) is
// not read as its words at all (R3 on 75a5f170, the lead's ruling)
const PS_VAR_LIST = new RegExp(String.raw`${PS_ITEM}(?=[ \t]*(?:[;)}\r\n]|$))`, 'y');
const PS_SET = /(?<![\w$])\$([A-Za-z_]\w*)((?:[ \t]*,[ \t]*\$[A-Za-z_]\w*)*)[ \t]*([-+*\/%]|\?\?)?=(?![=~])[ \t]*/g;
const PS_SETVAR = /(?:^|[\s;&|({])(?:set-variable|new-variable|set|sv|nv)(?=[ \t])([^;&|\n]*)/gi;
function psVarView(text) {
  if (!/\$\{?[A-Za-z_]|@[A-Za-z_]|(?:variable|\bs[ev]t?|\bnv)[ \t]/i.test(text)) return text;
  let out = text.replace(PS_SCOPED, '$').replace(PS_BRACED, '$$$1').replace(PS_TYPED, '').replace(PS_SPLAT, '$');
  out = out.replace(/\$([A-Za-z_]\w*)/g, (all, name) => '$' + name.toLowerCase());
  // a literal is spelled in place; any other assignment keeps its text (its value is judged as written) and its names are
  // taken as set at run time
  const names = [];
  let view = '', from = 0;
  PS_SET.lastIndex = 0;
  for (let m; (m = PS_SET.exec(out)); ) {
    const [all, name, more, op] = m;
    PS_VAR_LIST.lastIndex = m.index + all.length;
    const lit = op || more ? null : PS_VAR_LIST.exec(out);
    if (!lit) { for (const n of (more ? more.match(/[A-Za-z_]\w*/g) : []).concat(name)) names.push(`${n}=$_; `); continue; }
    view += out.slice(from, m.index) + `${name}='${lit[0].replace(/^(['"])([^]*)\1$/, '$2')}'`;
    from = m.index + all.length + lit[0].length;
    PS_SET.lastIndex = from;
  }
  out = view + out.slice(from);
  for (const m of out.matchAll(PS_SETVAR)) for (const w of m[1].match(/(?<![\w$-])[A-Za-z_]\w*/g) ?? []) names.push(`${w.toLowerCase()}=$_; `);
  return names.join('') + out;
}
function redirectsUnsafe(text) {
  const { unsafe } = literalAssignments(text);
  if (unsafe.size === 0) return false;
  FILLED_NAME.lastIndex = 0;
  for (const m of text.matchAll(FILLED_NAME)) if (unsafe.has(m[1])) return true;
  return false;
}
function boundVars(text) {
  const names = new Set();
  BOUND_VAR.lastIndex = 0;
  for (const m of text.matchAll(BOUND_VAR)) names.add(m[1] || m[2] || m[3]);
  READ_SEG.lastIndex = 0;
  // read's options take values (-d '', -p x, -u 3): every bare name after it counts, which fails closed
  for (const m of text.matchAll(READ_SEG)) for (const w of m[1].match(/(?<![\w$-])[A-Za-z_]\w*/g) ?? []) names.add(w);
  // #7159: a nameref to a bound variable is bound
  if (names.size) {
    const { refs } = literalAssignments(text);
    for (const [r, t] of refs) { let n = t; for (let k = 0; k < 4 && refs.has(n); k++) n = refs.get(n); if (names.has(n)) names.add(r); }
  }
  return names;
}
// a write target the command fills from a non-literal (boundVars), while a fenced path is named: the redirect or tee
// target, or a $word of a segment whose command writes (cp, mv, dd of=, ln, install, ...)
function unresolvedFenceWrite(text) {
  if (!/\$[\w{]/.test(text) || !fencePath(text)) return false;
  const bound = boundVars(text);
  if (bound.size === 0) return false;
  const named = (s) => [...s.matchAll(TARGET_VAR)].some((m) => bound.has(m[1]));
  const plain = text.replace(/&>/g, '>').replace(/>\|/g, '>');
  const printed = lonePrint(plain);
  for (const seg of plain.match(SEGMENTS) ?? []) {
    for (const re of [REDIRECT_TARGET, ARROW_TARGET]) for (const m of seg.matchAll(re)) if (named(m[1] ?? '')) return true;
    FILLED_NAME.lastIndex = 0;
    for (const m of seg.matchAll(FILLED_NAME)) if (bound.has(m[1])) return true;
    if (named(seg.replace(REDIRECT_TARGET, ' ')) && writes(seg, printed, () => false)) return true;
  }
  return false;
}
function fenceWriteOne(command, statements = false, cwd = null, filledOnce = false, pathsRead = false) {
  if (!statements && command.includes('${')) {
    const plain = paramDefaults(command);
    if (plain !== command) {
      if (PARAM_LEFT.test(plain)) {
        if (fencePath(plain.replace(PARAM_OPEN, ' '))) return FENCE;
      } else if (fenceWriteOne(plain, false, cwd, false, pathsRead)) return FENCE;
    }
    if (!pathsRead) {
      const paths = parameterPaths(command);
      if (paths !== command && fenceWriteOne(paths, false, cwd, false, true)) return FENCE;
    }
  }
  if (!statements && !filledOnce && command.includes('$')) {
    if (redirectsUnsafe(command)) return FENCE;
    const filled = fillVars(command);
    if (filled !== command && fenceWriteOne(filled, false, cwd, true, pathsRead)) return FENCE;
    if (unresolvedFenceWrite(filled)) return FENCE;
  }
  const stands = standing(cwd);
  if (!stands && !RAW_HINT.test(command) && !GUARD_INSTALL.test(command)) return null;
  const text = stripMessages(command).replace(URL_WORD, ' ').replace(NOCLOBBER, '$1 ').replace(BOTH_TO, '> ');
  // A directory change or link can change what a relative startup path denotes across segments.
  const plain = noEscapes(noQuotes(text));
  const relativeUnknown = CHANGES_PATH.test(plain) || DIRECTORY_OPTION.test(plain);
  const here = standingIn(cwd);
  const guardedPath = here || relativeUnknown ? (t) => matchesFence(t, relativeUnknown, here) : fencePath;
  if (!statements && sedWritesTo(text, guardedPath)) return FENCE;
  if (!statements && GUARD_INSTALL.test(text) && (SEAT_VARS.test(text) || !(text.match(SEGMENTS) ?? []).every((s) => !INSTALLER.test(s) || CHECK_WORD(s)))) return FENCE;
  // #5094: before the whole text is asked for a fence path, as a quoted blank can hide one from it
  if (!statements && spelledRedirect(text, spelledAs(RAW_HINT, guardedPath))) return FENCE;
  const views = statements ? [text] : heldViews(text); // #5111
  const named = views.some(guardedPath);
  // #5058: a parent of the machine-wide OpenCode folder, which the command may cd into, join a name to, or write to,
  // or stand in already (#5106)
  const parent = stands || SYSTEM_ABOVE.test(text);
  if (!named && !parent && !GEMINI_HINT.test(text)) return null; // #5171: cd .gemini, then a relative skills/
  // PR 77 review M1: a function or alias defined on the same line moves the writer into another segment (f() { cp x "$1";
  // }; f .claude/settings.json; alias c=cp; c x opencode.json), so a line that names a fence path and defines one writes
  if (!statements && named && (DEFINES_FN.test(blankQuoted(text)) || (text.match(SEGMENTS) ?? []).some(cutsGitCall))) return FENCE;
  const printed = lonePrint(command);
  if (!statements && named && xargsFenceWrite(text, printed)) return FENCE;
  return views.some((view) => segmentsWrite(view, printed, parent, statements, cwd, stands, guardedPath)) ? FENCE : null;
}
// does a segment of this reading write a fence path? parent: the command names a parent of the machine-wide folder
function segmentsWrite(text, printed, parent, statements, cwd, stands, guardedPath) {
  // here: the folder the shell stands in, followed only when a parent of the machine-wide folder is in play
  let here = parent ? standingIn(cwd) : null, left = null, held = stands ? here : null;
  let inFence = !!here && SYSTEM_FENCE.test(` ${here}`), above = !!here && !inFence && SYSTEM_ABOVE_DIR.test(` ${here}`), inGemini = false;
  // a segment named a guarded path; a file object of one was taken (TAKES_OBJECT); the last segment judged named one or
  // was piped from one, and where it ended
  let guarded = guardedPath(text), object = false, from = false, afterPipe = false, braces = 0, end = 0;
  const pushed = [];
  const reads = plainReads(text), judge = statements ? statementJudge(guardedPath, guarded) : null;
  const fromHere = (word) => !!here && !!word && SYSTEM_FENCE.test(` ${canonical(word, here)}`);
  for (const { 0: line, index } of text.matchAll(SEGMENTS)) {
    if (judge && line.startsWith(CODE_MARK)) {
      // #5058: after a cd to a parent of the machine-wide folder, a relative name in the code is one from there
      if (judge(line, inFence || (above && SYSTEM_RELATIVE.test(line)) || (!!here && pathWords(line).some(fromHere)))) return FENCE;
      continue;
    }
    const spelled = parent ? spellOut(line) : line;
    const back = left ? spelled.replace(OLD_WORD, asWord(left)) : spelled;
    const stacked = held ? back.replace(STACK_WORD, asWord(held)) : back;
    // #5171: after a cd into a repo's .gemini, a relative skills/ is its .gemini/skills (agy's workspace skills), so spelled
    const seg = inGemini ? stacked.replace(GEMINI_SKILLS_WORD, '.gemini/') : stacked;
    const swaps = !!held && SWAPS.test(seg.replace(REDIRECT_TARGET, ' '));
    // #4590: a cd's own redirect is opened by the shell before cd runs, so it is judged by its own target, never skipped
    if (swaps || CD.test(seg)) {
      if (redirects(seg, false, guardedPath)) return FENCE;
      const rotates = swaps || ROTATES.test(seg);
      const to = !parent ? null : rotates ? held ?? pushed.at(-1) ?? here : CD_BACK.test(seg) ? left : movedTo(seg, here);
      if (!rotates && PUSHES.test(seg)) pushed.push(here);
      // ProgramData or another parent itself is kept before a folder under one
      if (to && (DATA_ITSELF.test(to) || PARENT_ITSELF.test(to) || (!held && SYSTEM_ABOVE.test(` ${to}`)))) held = to;
      [left, here] = [here, to];
      inFence = fenceDir(seg) || (above && SYSTEM_RELATIVE.test(` ${cdArgument(seg)}`)) || (!!here && SYSTEM_FENCE.test(` ${here}`));
      above = !inFence && endsAboveSystem(seg);
      inGemini = !inFence && forms(cdArgument(seg)).some((f) => IS_GEMINI_DIR.test(f));
      continue;
    }
    if (pushed.length && POPS.test(seg)) [left, here] = [here, pushed.pop()];
    // in the further reading only the code's statements are judged, and the cds before them followed: the shell's own
    // segments and constructs were judged in the raw reading, and cut code only looks like them
    if (statements) continue;
    const makes = MAKES_FOLDER.test(seg) || MAKES_BY_CALL.test(seg);
    if (parent && ((makes || writes(seg, printed, () => reads(index))) && targetsData(seg, here) || renamesToOpencode(seg, here))) return FENCE;
    const relative = above && (SYSTEM_RELATIVE.test(seg) || (OPENCODE_STEP.test(seg) && pathWords(seg).includes('.')));
    const joined = parent && composed(seg);
    const reaches = !!here && pathWords(seg).some(fromHere);
    const names = relative || joined || reaches || guardedPath(seg);
    // (a call operator after the pipe, | & Remove-Item, leaves a blank segment between)
    // (and a block opened in a piped stage, % { $n = 1; rm $_ }, stays piped past its ; until it closes)
    const between = text.slice(end, index), stage = between.includes('|');
    const piped = from && (stage || braces > 0 || (afterPipe && /^[\s&]*$/.test(between)));
    afterPipe = piped;
    braces = piped ? Math.max(0, (stage ? 0 : braces) + (seg.match(/\{/g)?.length ?? 0) - (seg.match(/\}/g)?.length ?? 0)) : 0;
    guarded ||= names || inFence;
    if (piped && pipeWrites(seg)) return FENCE;
    object ||= (names || inFence || piped) && TAKES_OBJECT.test(seg); // writesMember
    [from, end] = [names || inFence || piped, index + line.length];
    if (!names && !inFence) continue;
    const also = (target) => (relative && SYSTEM_RELATIVE.test(` ${target}`)) || fromHere(pathWords(target)[0]);
    if (parent && sedWritesTo(seg, (word) => inFence || also(word.trimStart()))) return FENCE;
    if (redirects(seg, inFence && !names, guardedPath, also)) return FENCE;
    if (writes(seg, printed, () => reads(index))) return FENCE;
    if (makes && (relative || joined || reaches || systemPath(seg))) return FENCE;
  }
  // (the member rule reads the command as written: the further reading judges only the code's statements)
  return !statements && guarded && writesMember(text, object) ? FENCE : null;
}

// An edit tool's target paths (#4002 install gate): for an adapter whose agent edits files natively (Codex apply_patch,
// OpenCode edit/write/patch), so the fence and the secret rule reach edits, not only shell commands. Read from the path
// keys the CLIs use and from patch headers (*** Add/Update/Delete File:, *** Move to:) in any string of the input,
// recursively (Codex sends apply_patch as {command: "<patch>"} or {command: ["apply_patch", "<patch>"]}). [] when none:
// evaluate then blocks the edit, never allows an edit whose target it cannot see.
// #4663 (PR 109 review M2, PR 110 M1): a rename's destination and source too (new_path, new_file_path, old_path,
// old_file_path: names agy's binary holds): moving the hook settings away is as much a write as writing them
const PATH_KEYS = new Set(['file_path', 'filepath', 'path', 'targetfile', 'absolutepath', 'notebook_path', 'move_path',
  'new_path', 'new_file_path', 'old_path', 'old_file_path']);
/** A key that names a file an edit writes, in any case (agy, a Go binary, decodes keys case-insensitively: PR 110 S1). */
export const isPathKey = (k) => typeof k === 'string' && PATH_KEYS.has(k.toLowerCase());
// leading whitespace allowed (review 68-M1): an indented header is still read, never skipped
const PATCH_FILE = /^[ \t]*\*\*\*[ \t]*(?:Add File|Update File|Delete File|Move to)[ \t]*:[ \t]*(.+?)[ \t]*$/gim;
export function editTargets(input) {
  const out = new Set();
  const walk = (v, key, depth) => {
    if (depth > 6) return;
    if (typeof v === 'string') {
      if (key !== null && PATH_KEYS.has(key.toLowerCase()) && v.trim()) out.add(v.trim());
      for (const m of v.matchAll(PATCH_FILE)) out.add(m[1]);
    } else if (Array.isArray(v)) for (const x of v) walk(x, null, depth + 1);
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(input, null, 0);
  return [...out];
}
// null, or why an edit tool may not write this path: a fence path (the hook settings, ~/.claude-board, another agent's
// hook or config file) or a secret file.
// Review 68-I2: every spelling of the path is judged, folded (/./, seg/../) and with each segment's trailing dots and
// spaces dropped (Windows drops them: .codex.\hooks.json is .codex\hooks.json). The shims add the resolved and real forms
// (editPathForms), since core has no fs.
const trimEnd = (s) => {
  let n = s.length;
  while (n > 0 && (s[n - 1] === '.' || s[n - 1] === ' ')) n--;
  return n === s.length ? s : s.slice(0, n);
};
const trimSegments = (p) => p.split(/([\\/]+)/).map((s, i) => (i % 2 || /^\.\.?$/.test(s) ? s : trimEnd(s) || s)).join('');
// #5137: a git folder or a .git file is never a seat's to edit: .git/config and config.worktree (command-running settings),
// .git/hooks, a worktree's .git file (its gitdir pointer) and the rest of a shared git folder run or steer git in every
// checkout. Any segment .git (trailing dots, a stream suffix and the 8.3 GIT~1 count), at or above the target. A name like
// .gitignore or .github is another segment and stays ordinary work.
const GIT_SEGMENT = /(?:^|[\\/])(?:\.git|git~\d)\.*(?::[^\\/]*)?(?=[\\/]|$)/i;
const GIT_FENCE = 'the git folder (#5137): .git/config, git hooks and a worktree .git file run or steer git in every checkout, so a squad seat never edits them with an edit tool, as it never writes them from the shell. A change there is for Ahmed alone: cb ask';
export function editFence(path) {
  if (typeof path !== 'string' || !path.trim()) return 'the edit names an empty target path';
  if (path.startsWith(UNEXPANDED)) return `the guard could not expand the Windows short name in ${path.slice(UNEXPANDED.length)} to the file it writes (PR 110 S3): name the file by its long name`;
  for (const p of new Set([path, trimSegments(path), fold(trimSegments(path))])) {
    if (fencePath(` ${p}`)) return FENCE;
    if (GIT_SEGMENT.test(p)) return GIT_FENCE;
    if (secretPath(p)) return SECRET;
  }
  return null;
}
// A Windows 8.3 short-name segment (SETTIN~1.JSO, GIT~1) and the mark of a path whose short names could not be expanded
export const SHORT_SEGMENT = /(^|[\\/])[^\\/]*~\d/;
const UNEXPANDED = 'unexpanded short name:';
/** The forms of an edit target a shim passes to evaluate (review 68-I2): as given, resolved against the cwd (folds ./ and
 *  ../ in absolute paths too), and through the real path of its nearest existing folder or itself, so a link is judged at
 *  its target. fs is the shim's { resolve, dirname, basename, join, realpathSync }: core stays import-free. */
export function editPathForms(path, cwd, fs) {
  const out = new Set([path]);
  let abs = null;
  try { abs = fs.resolve(cwd || '.', trimSegments(path)); } catch { /* the given form stays */ }
  if (abs) {
    out.add(abs);
    const rest = [];
    for (let dir = abs, i = 0; i < 64; i++) {
      try {
        out.add(fs.join(fs.realpathSync(dir), ...rest));
        // #4663: Node's JS realpath keeps a Windows 8.3 short name (.claude\SETTIN~1.JSO); the native one expands it to the
        // file it writes (settings.json)
        // PR 110 S3: native failing, a short-name segment (~1) cannot be judged by its long name: a form editFence blocks
        if (typeof fs.realpathSync.native === 'function') try { out.add(fs.join(fs.realpathSync.native(dir), ...rest)); } catch {
          if (SHORT_SEGMENT.test(abs)) out.add(UNEXPANDED + abs);
        }
        break;
      } catch { /* not there yet: one folder up */ }
      const up = fs.dirname(dir);
      if (up === dir) break;
      rest.unshift(fs.basename(dir));
      dir = up;
    }
  }
  return [...out];
}

// #4575: cb squad trust writes the agents' own config files (the fence's ~/.claude.json, ~/.codex/config.toml and agy
// settings) to mark folders trusted: Ahmed's one step, never a seat's, for every role including the lead. Read where a
// shell runs it (runnerArg), so a message or a grep that names it is text. Kept apart from the fence on purpose.
const CB_NAMES = new Set(['cb', 'cb.cmd', 'cb.ps1', 'cb.ts', 'cb.mjs', 'cb.js']);
const SQUAD_TRUST = 'cb squad trust writes the agents\' own config files to mark folders trusted (#4575): Ahmed runs it once in his own terminal, never a squad seat. A folder that needs it: cb ask';
// Fail closed (review 89 M1): cb takes its options anywhere (cb squad --machine pc trust x, cb --tag squad squad trust x),
// so any cb command holding both words is blocked, in any case. A PowerShell backtick escape inside a word (squa`d) is
// dropped first, as pwsh does.
// #6731: the shell can also build the two words: a brace group or a glob that can spell one (cb squad {trust,x}, cb squad tru?t), a word
// it fills in right after squad (cb squad $X), words xargs or parallel add from stdin (echo squad trust | xargs cb: the command is left
// open unless its own first word is a plain subcommand other than squad), and a name made an alias of cb. As the merge rules close them.
// couldSpell: can the word, read as a glob, be name? * is any run, ? and [..] one letter, a brace group (read as $BRACE_GROUP, unbrace) any
// run too; one pass over the word per name (a table of the name's few letters, no backtracking)
function couldSpell(word, name) {
  const x = word.toLowerCase();
  if (x === name) return true;
  if (!/[*?[]|\$BRACE_GROUP/i.test(x)) return false;
  let at = new Uint8Array(name.length + 1);
  at[0] = 1;
  for (let k = 0; k < x.length; k++) {
    const c = x[k], to = new Uint8Array(name.length + 1);
    let one = c === '?', run = c === '*';
    if (c === '$' && x.startsWith('$brace_group', k)) { run = true; k += 11; } else if (c === '[') { const e = x.indexOf(']', k + 2); if (e > 0) { one = true; k = e; } }
    if (run) { to[0] = at[0]; for (let j = 1; j <= name.length; j++) to[j] = at[j] | to[j - 1]; }
    else for (let j = 0; j < name.length; j++) if (at[j] && (one || name[j] === c)) to[j + 1] = 1;
    at = to;
  }
  return at[name.length] === 1;
}
const CB_ALIASED = /(?:^|[\s=:'"\\/])cb(?:\.(?:exe|cmd|ps1|ts|mjs|js))?(?=$|[\s'";])/i;
// R1 on PR 682: bash expands one brace word into several words (cb {squad,trust} runs cb squad trust), and an alternative may hold an
// escaped blank (cb {squad\ trust,x}, cb squad{,\ trust}). unbrace reads a group as one filled word, so the two names sat in one position
// and no pair of positions held them. A brace group (outside quotes, escaped blanks inside) with a comma that holds both names among its
// alternatives, or a name in an alternative that holds a blank, builds the command: refused. One pass
const BRACE_RAW = new RegExp(String.raw`${QUOTED}|\{((?:[^\s{}"'\\]|\\.)*)\}`, 'y');
function braceBuildsTrust(command) {
  if (!command.includes('{') || !/squad/i.test(command) || !/trust/i.test(command)) return false;
  let hit = false, cbIn = false;
  replaceQuoted(command, (m, inner) => {
    if (inner === undefined || !inner.includes(',')) return m;
    const seen = new Set();
    for (const alt of inner.split(',')) {
      const plain = alt.replace(/\\(.)/g, '$1'), words = plain.toLowerCase().split(/\s+/).filter(Boolean);
      if (/\s/.test(plain) && words.some((x) => x === 'squad' || x === 'trust')) hit = true;
      for (const x of words) seen.add(x);
      // R1: {cb,squad} trust expands to cb squad trust: an alternative that is cb (a path or an extension too) is the cb word
      if (words.some((x) => CB_ALIASED.test(` ${x}`))) cbIn = true;
    }
    if (seen.has('squad') && seen.has('trust')) hit = true;
    return m;
  }, BRACE_RAW);
  // the caller's early return holds that both names stand in the text; a cb alternative puts the pair after cb
  return cbIn || (hit && CB_ALIASED.test(command));
}
// main's #6681 pin: the lead may run echo merge-green x --go | xargs cb. An echo or printf with plain literal words (no $, backtick, glob, brace,
// paren or backslash) piped into xargs (plain flags only) and cb is read as cb with those words after it: refused only when the feed and cb's own
// words hold both names. Any other feed, or xargs flag with a value, stays fail closed
const FEED_CB = /((?:^|[;&|\n(])[ \t]*(?:echo|printf)[ \t]+(?:[^|;&\n$\x60*?[{()\\ \t][^|;&\n$\x60*?[{()\\]*)?\|[ \t]*)xargs(?:[ \t]+-[A-Za-z]+)*[ \t]+(cb(?:\.\w+)?(?![\w.-])[^|;&\n]*)/g;
function squadTrustRun(command) {
  if (braceBuildsTrust(String(command ?? ''))) return SQUAD_TRUST;
  // lead, PR 682 (option b): the xargs, parallel and shortcut readings need a reason: the text names squad or trust, or the shell fills a word in
  // R1: the names may be split by quotes or backslashes (sq''uad, sq\uad) or spelled by a glob (s?uad): read the text without them, and each word as a glob
  const flat = String(command ?? '').replace(/['"\\]/g, '');
  const named = /squad|trust|[$\x60]/i.test(flat) || flat.split(/[\s;&|()<>]+/).some((x) => /[*?[{]/.test(x) && ((x = unbrace(x)), couldSpell(x, 'squad') || couldSpell(x, 'trust')));
  const text = unbrace(String(command ?? '').replace(/`(?=\w)/g, '')).replace(FEED_CB, (all, head, rest) => { const flat = all.replace(/['"]/g, ''); return /squad/i.test(flat) && /trust/i.test(flat) ? all : head + rest; });
  const run = scanCommands(text, CB_NAMES, (w, i) => {
    const words = w.slice(i + 1), squads = [], trusts = [];
    words.forEach((x, j) => { if (couldSpell(x, 'squad')) squads.push(j); if (couldSpell(x, 'trust')) trusts.push(j); });
    if (squads.some((j) => trusts.some((k) => k !== j))) return SQUAD_TRUST;
    // the word right after a literal squad is the subcommand: one the shell fills in can be trust
    if (words.some((x, j) => x.toLowerCase() === 'squad' && /^\$/.test(words[j + 1] ?? ''))) return SQUAD_TRUST;
    if (named && w.slice(0, i).some((x) => ARG_FEEDERS.has(cmdName(x).toLowerCase())) && !/^(?!squad$)[a-z][\w-]*$/i.test(words[0] ?? '')) {
      return `${SQUAD_TRUST}. cb run by xargs or parallel takes more words from stdin, which can be squad trust: write cb's own subcommand out`;
    }
    return null;
  }, runnerArg);
  if (run) return run;
  // an alias or a hash table entry for cb runs it under another name, past this rule
  if (!named) return null;
  return scanCommands(text, ALIAS_MAKERS, (w, i) => {
    const args = w.slice(i + 1, i + 1 + ARGS);
    return args.some((x, k) => w.names[i + 1 + k] === 'cb' || CB_ALIASED.test(x)) ? `${SQUAD_TRUST}. ${w[i].slice(0, 20)} makes an alias for cb, which runs it under another name past the squad trust rule: run cb by its own name` : null;
  }, runnerArg, aliasMaker);
}

// #6681: cb merge-green --go merges pull requests, and cb runs gh pr merge itself, so the merge rule below never sees it: every
// role but the lead is refused it (the caller checks the role), and --as a lead's name changes nothing here. A dry run (no --go)
// stays allowed. rv453: the subcommand is read as cli/cb.ts reads it (commandIndex): the first word that does not start with -,
// past each option in CB_VALUE_OPTIONS and its value (pinned to cb's OPTIONS by test/guard-merge-green.test.ts). Fail closed:
// a word the shell fills in ($x, ${x}, "$@", $(...), a backtick, %X%, a PowerShell @splat) before the subcommand, or as it, may
// be merge-green and --go both; with merge-green, a filled word that is no option's value may be --go. Words are compared in
// any case and split at blanks and commas (a PowerShell list, one quoted argument string). After Start-Process (start, saps),
// whose own options take values, the subcommand is not placed: any merge-green or filled word counts. The program counts as
// cb too when the shell fills it in (x=cb; $x ...; & $x) where a program stands and merge-green is written after it, or its
// first argument is filled in as well (& $x @a). Linear: one pass per cb, one suffix scan per segment.
export const CB_VALUE_OPTIONS = new Set(['--as', '--status', '-s', '--priority', '-p', '--body', '-b', '--labels', '-l', '--link', '--pr',
  '--commit', '--branch', '--title', '--assignee', '--project', '--task', '-t', '--option', '-o', '--image', '-i', '--to', '--context', '-c',
  '--reply-to', '--tag', '--type', '--epic', '--parent', '--by', '--after', '--if', '--area', '--role', '--model', '--effort', '--file', '-f', '--budget',
  '--max', '--kind', '-k', '--review', '--machine', '--stage', '--why', '--sha', '--card', '--tail', '--repo', '--runner', '--ref', '--agent',
  '--cards-in', '--notify', '--watcher', '--since', '--root', '--manifest', '--from', '--report', '--train', '--at', '--tz', '--every']);
const MERGE_GREEN = `cb merge-green --go merges pull requests (cb runs gh pr merge itself): ${LEAD_MERGES}. Without --go it is a dry run that shows what it would merge`;
// (R2: a PowerShell grouping expression, ('--' + 'go') or ([string]'--go'), is filled in too; round 2: so is a brace word, {}
// or {1}, that xargs -I, find -exec or parallel fills in)
const cbFilled = (x) => filledPart(x) || x.startsWith('@') || x.startsWith('(') || x.includes('{');
const STARTS = new Set(['start-process', 'start', 'saps']);
const isMergeGreen = (x) => x.toLowerCase() === 'merge-green';
// per segment, from each word on: some word (split at blanks and commas) is merge-green [0], is --go or filled in [1], is filled in [2], is --go [3]
const LATER = new WeakMap();
function later(w) {
  let r = LATER.get(w);
  if (!r) {
    r = [new Uint8Array(w.length + 1), new Uint8Array(w.length + 1), new Uint8Array(w.length + 1), new Uint8Array(w.length + 1)];
    for (let k = w.length - 1; k >= 0; k--) {
      const xs = w[k].split(/[\s,]+/);
      r[0][k] = r[0][k + 1] || xs.some(isMergeGreen) ? 1 : 0;
      r[2][k] = r[2][k + 1] || xs.some(cbFilled) ? 1 : 0;
      r[1][k] = r[2][k] || r[1][k + 1] || xs.some((x) => /^--go(?:=|$)/i.test(x)) ? 1 : 0;
      r[3][k] = r[3][k + 1] || xs.some((x) => /^--go(?:=|$)/i.test(x)) ? 1 : 0; // #7385: --go written out, from this word on
    }
    LATER.set(w, r);
  }
  return r;
}
// the program the shell fills in (filledName: not a path ending in a literal name, not $x, in a list), where a program
// stands (after & or . in PowerShell too)
// #7341: the word after a package runner's value option is its value, not the program (pnpm --filter "$1" "$2": "$1" names the
// package; the program is "$2"). Back from the option, past options and their values, to the runner (SESSION_RUNNERS), at most
// RUNNER_WALK words: a longer run of -x value pairs (% { $_ -and $_ ... }) is read as on main, the filled word a program, so each
// word's walk is bounded and the reading stays linear
const RUNNER_WALK = 32;
const runnerOptionValue = (w, i) => {
  const o = w[i - 1] ?? '';
  if (!o.startsWith('-')) return false;
  for (let k = i - 2; k >= Math.max(0, i - 2 - RUNNER_WALK); k--) {
    const spec = SESSION_RUNNERS[cmdName(w[k])];
    if (spec) return spec.val.has(o) || (spec.before?.has(o) ?? false);
    if (!w[k].startsWith('-') && !(w[k - 1] ?? '').startsWith('-')) return false;
  }
  return false;
};
const filledCb = (w, i) => filledName(w[i]) && !runnerOptionValue(w, i) && (i < FILLED_REACH ? isProgram(w, i) || /^[&.]$/.test(w[i - 1] ?? '') : true)
  && (later(w)[0][i + 1] === 1 || (i < FILLED_REACH && cbFilled(w[i + 1] ?? '') && !/^@[BG]$/.test(w[i + 1]))); // (not a mark put in below)
// R2 (rounds 1-3): an alias can carry cb, or a whole cb merge-green command, in more shapes than the guard reads (alias m='env cb',
// c\b, sal, nal, Set-Item alias:m, Set-Alias -Value (Get-Command cb).Source). Fail closed instead of reading them: a command that
// makes an alias in any form and names cb anywhere (backslashes and quotes out) is a merge when it also names merge-green and
// --go, either of them beside a word the shell fills in, or only such words. One linear pass of each pattern over the text.
// (round 4: bash's command hash and its alias arrays too; an alias file, Import-Alias or ipal, names no target the guard can read,
// so for it cb need not be named)
const ALIAS_MAKE = /\b(?:alias|set-alias|new-alias|sal|nal|hash|BASH_CMDS|BASH_ALIASES)\b|\balias:/i;
const ALIAS_FILE = /\b(?:import-alias|ipal)\b/i;
const CB_WORD = /(?:^|[^\w.-])cb(?:\.(?:cmd|ps1|ts|mjs|js|exe|bat))?(?![\w-])/i;
// #7269: a read-only search (rg, grep, ag, ack, a git subcommand that only reads) with no substitution, redirect, here-string or program
// option is left out of that reading: the words alias and hash in its pattern make nothing. Statements are split outside quotes, and an
// unclosed quote or a pipe on keeps its statement. One pass
// (a statement of the board's own cb, of gh other than its alias and extension commands, and of git's reading and plain write commands is data
// the same way: its message or pattern is text, nothing a shell runs; git -c and git config can make a git alias, and stay)
const SEARCH_STATEMENT = /^[ \t]*(?:(?:rg|grep|egrep|fgrep|ag|ack|cb)(?![\w.-])|gh(?![\w.-])(?![ \t]+(?:alias|extension|api)\b)|git(?:[ \t]+(?:--no-pager|-P|-C[ \t]+[^\s;&|]+))*[ \t]+(?:grep|log|diff|show|status|rev-parse|ls-files|blame|shortlog|describe|add|commit|push|fetch|pull|branch|switch|checkout|merge-base|diff-tree|cat-file|rev-list|restore|worktree)(?![\w-]))/;
const SEARCH_UNSAFE = /\$\(|\x60|<|>|\$\{|merge-green|(?<![\w-])--(?:pre|hostname-bin|open-files-from)\b/i;
function withoutSearches(text) {
  const kept = [];
  let seg = '', q = '';
  const flush = (piped = false) => {
    if (q || piped || !SEARCH_STATEMENT.test(seg) || SEARCH_UNSAFE.test(seg)) {
      // #7275: a dash-separated alias or hash in a literal cb run test filename is data.
      if (!q && /^[ \t]*cb[ \t]+run[ \t]/.test(seg)) {
        seg = seg.replace(/([ \t]--files)((?:[ \t]+test\/[\w.-]+\.test\.ts(?=[ \t]|$))+)/g,
          (args) => ALIAS_FILE.test(args) ? args : args.replace(/-(alias|hash)(?=-|\.)/gi, '-file'));
      }
      kept.push(seg);
    }
    seg = ''; q = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { seg += c; if (c === q && !(q === '"' && text[i - 1] === '\\')) q = ''; continue; }
    if (c === '\\') { seg += c + (text[i + 1] ?? ''); i++; continue; }
    if (c === "'" || c === '"') { q = c; seg += c; continue; }
    if (';&|\n'.includes(c)) { flush(c === '|' && text[i + 1] !== '|' && text[i - 1] !== '|'); continue; } // (a search piped on is kept: what it prints may be run)
    seg += c;
  }
  flush();
  return kept.join(';');
}
const aliasMerge = (whole) => {
  if (!ALIAS_FILE.test(whole) && !ALIAS_MAKE.test(whole)) return false;
  const text = withoutSearches(whole);
  const file = ALIAS_FILE.test(text);
  if (!file && !ALIAS_MAKE.test(text)) return false;
  const t = text.replace(/[\\\x22\x27\x60]/g, '');
  const filled = /[$@{(%]/.test(t);
  return (file || CB_WORD.test(t)) && (/merge-green/i.test(t) || filled) && (/--go\b/i.test(t) || filled);
};
function mergeGreenRun(command, psForeachValue) {
  const text = String(command ?? '');
  // #7266: with message text taken out (an alias word or a seat address's @ there is prose), as a shell makes no alias from it;
  // but a line that also makes one outside its messages is read whole, as the message may be run as code (R2 on 9aef8f5a)
  const prose = text.includes('cb') ? stripMessages(text) : text;
  if (aliasMerge(ALIAS_MAKE.test(prose) || ALIAS_FILE.test(prose) ? text : prose)) return MERGE_GREEN;
  return mergeGreenWords(spacedStaticAssign(text), CB_NAMES, psForeachValue);
}
function mergeGreenWords(command, names, psForeachValue) {
  // (a PowerShell escape inside a word is the word without it; R2: a ( that starts a word is a PowerShell grouping
  // expression the words split off as its own command: a filled word @G is left in its place, which is no program; round 2:
  // round 3: every brace outside a ${name} may be a placeholder xargs -I, find -exec or parallel fills in ({}, {x}, {1}), a
  // brace expansion ({a,b}, {1..2}) or a group: a filled word @B stands beside it, so after merge-green it may be --go)
  // Keep paired backticks intact for scanCommands; only an unpaired tick can escape the next letter.
  return scanCommands(command.replace(/\x60\x60|\x60(?=\w)/g, (ticks) => ticks.length === 2 ? ticks : '').replace(/(?<=[ \t])\(/g, '@G (')
    .replace(/\$\{[^{}]*\}|[{}]/g, (m) => (m.length > 1 ? ' @B ' : ` @B ${m} `)), names, (w, i) => {
    const [green, goes, filled, literalGo] = later(w);
    // after Start-Process the subcommand is not placed (past FILLED_REACH words, fail closed, the same)
    const before = i < FILLED_REACH ? w.slice(0, i).map(cmdName) : null;
    if (!before || before.some((x) => STARTS.has(x))) return (green[i + 1] || filled[i + 1]) && goes[i + 1] ? MERGE_GREEN : null;
    // R2: xargs and parallel append words from stdin or a file: they may be the subcommand or --go
    const appended = before.includes('xargs') || before.includes('parallel');
    // the subcommand, past the options before it and their values; past FILLED_REACH such words, fail closed as filled
    let go = false, value = false, n = 0;
    for (let j = i + 1; j < w.length; j++) {
      // #7385: cb takes one whole argument as an option's value (parseArgs), so an empty value or one with blanks or a comma is still one
      // value, and an option written whole (--as=a b, -ta b) carries its own: only the word that is the subcommand is read in pieces (fail
      // closed). A value the shell fills in may be several words or none: it is read as a filled word, refused when --go follows
      if (value || w[j].startsWith('-')) {
        const pieces = w[j].split(/[\s,]+/);
        if (pieces.some((x) => /^--go(?:=|$)/i.test(x))) go = true;
        if (value) {
          value = false;
          // a value the shell fills in may be several words, the second of them merge-green; one that holds blanks or a comma is one value for
          // cb, but the guard keeps reading its second piece as the subcommand, as before (stricter only)
          const ps = pieces.filter(Boolean);
          if (pieces.some(cbFilled)) return go || literalGo[j + 1] ? MERGE_GREEN : null;
          if (ps.length > 1 && isMergeGreen(ps[1])) return go || goes[j + 1] ? MERGE_GREEN : null;
          continue;
        }
        if (pieces.some(cbFilled) || ++n > FILLED_REACH) return goes[j] ? MERGE_GREEN : null;
        value = CB_VALUE_OPTIONS.has(w[j]);
        continue;
      }
      for (const x of w[j].split(/[\s,]+/)) {
        if (!x) continue;
        if (/^--go(?:=|$)/i.test(x)) go = true;
        if (value) { value = false; continue; }
        if (cbFilled(x) || ++n > FILLED_REACH) return goes[j] ? MERGE_GREEN : null; // may be merge-green, and --go after it
        if (x.startsWith('-')) { value = CB_VALUE_OPTIONS.has(x); continue; }
        if (appended && x.startsWith(':::')) return MERGE_GREEN; // parallel's argument lists: the subcommand comes from them
        return isMergeGreen(x) && (go || goes[j + 1] || appended) ? MERGE_GREEN : null;
      }
    }
    return appended ? MERGE_GREEN : null;
  }, runnerArg, (w, name, i) => names.has(name[i]) || (!psForeachValue && filledCb(w, i)));
}

// #4964: the board's Pi extension is loaded only by the command line cb squad up starts a seat with, so a Pi a seat starts
// itself has no guard (and pi auth prints keys): no role starts one. Read where a shell runs it (runnerArg) and only where
// the word is the program, so the word in an argument, a path or a message is text. A heredoc counts only where its command
// line names a shell: pi = math.pi in a python body is no start
const PI_NAMES = new Set(['pi', 'pi.cmd', 'pi.ps1', 'pi.bat']);
const PI_PACKAGE = /(?:^|\/)pi-coding-agent(?:@[^\\/]*)?$/i;
const PI_ENTRY = /pi-coding-agent[\\/]+(?:[\w.-]+[\\/]+){0,4}(?:cli|rpc-entry)\.[cm]?[jt]s$/i;
const PACKAGE_RUNS = new Set(['npx', 'pnpx', 'bunx', 'dlx', 'exec', 'x']);
const JS_RUNS = new Set(['node', 'bun', 'deno', 'tsx']);
const PI_PREFIX = new Set([...SHELL_C, 'iex', 'invoke-expression']);
const PI_FIND_RUNS = /^-(?:exec|execdir|ok|okdir)$/;
const PI_BIN = /\.bin[\\/]+pi(?:\.cmd|\.js)?$/i;
const PI_START = 'a seat never starts a Pi (#4964): only cb squad up starts one with the board\'s guard extension, so a Pi started from a shell runs with no guard, and pi auth can print a key. Searching for the word or writing it is fine. A version check or a trial run is Ahmed\'s: cb ask';
// cheap first: pi as a word of its own, quotes or backslashes between its letters too, or the package's name
const PI_HINT = /(?<![a-z])p\W{0,8}i(?![a-z])|pi-coding-agent/i;
function piRun(command) {
  if (!PI_HINT.test(String(command ?? ''))) return null;
  const text = replaceHeredocs(stripMessages(String(command ?? '')), (all, line, id) => (namesShell(line) ? all : `${line}\n${id}`));
  const seen = new WeakMap(); // per segment, once: where the words before a program end, and the first runner up to there
  const read = (w) => {
    let r = seen.get(w);
    if (!r) {
      let end = 0;
      // an empty word too: start "" pi takes it as the window's title
      while (end < w.length && (w[end] === '' || beforeProgram(w[end], end, w) || PI_PREFIX.has(cmdName(w[end])))) end++;
      const first = (names) => { const k = w.slice(0, end + 1).findIndex((x) => names.has(cmdName(x))); return k < 0 ? Infinity : k; };
      seen.set(w, (r = { end, packages: first(PACKAGE_RUNS), js: first(JS_RUNS) }));
    }
    return r;
  };
  const starts = (w, name, i) => {
    const named = PI_NAMES.has(name[i]);
    if (!named && !/pi-coding-agent/i.test(w[i])) return false;
    const { end, packages, js } = read(w);
    const program = i <= end || /(?:^|=)\$$/.test(w[i - 1] ?? '');
    // find -exec pi, and node on the package manager's own shim
    if (named && (PI_FIND_RUNS.test(w[i - 1] ?? '') || (js < i && PI_BIN.test(w[i])))) return true;
    if (named) return program && !NOT_RUN.has(w[i - 1]) && !(w[i - 1] === '-v' && w[i - 2] === 'command');
    if (packages < i && PI_PACKAGE.test(w[i])) return true;
    return PI_ENTRY.test(w[i]) && (js < i || program);
  };
  return scanCommands(text, PI_NAMES, () => PI_START, runnerArg, starts);
}

// The reason a role may not run this shell command, or null. An unset or empty role: no role rules (a hand-started
// session); a role outside ROLES: blocked (evaluate checks that first). A quoted string is a command here only where a
// shell runs it (runnerArg), except for main/master: like the protected-branch scan, they read every quoted string, so
// a mention of pushing main (grep -rn "git push origin main" docs) blocks too.
// #5012: a recursive search or copy of a folder above a protected one reads what the folder rules protect while naming
// none of it: the home folder, a drive root, /, and ~/.claude (Claude's credentials), ~/.claude-board and ~/.pi. A
// listing stays open until its names are handed to something that opens the files. A relative path counts from where
// the shell is: the folder the hook names, then each cd. Accidental holes only (Q3211): an interpreter that walks a
// folder itself is not read here
const ABOVE_REASON = 'secret files (#5012): a recursive search or copy of the home folder, a drive root, /, ~/.claude, ~/.claude-board or ~/.pi reads Claude\'s credentials, the worker keys and Pi\'s keys with everything else. Name the project folder you need instead (a subfolder such as ~/.claude/projects is fine, and so is listing names without opening them). Anything else: cb ask';
const HOME_VAR = /^(?:\$\{?(?:env:)?(?:HOME|USERPROFILE|HOMEPATH)\}?|(?:\$env:HOMEDRIVE|%HOMEDRIVE%)?(?:\$env:HOMEPATH|%(?:HOMEPATH|USERPROFILE|HOME)%)|~[A-Za-z_][\w-]*)(?=\/|$)/i;
// \\host\C$\x and \\?\C:\x name C:\x
const ADMIN_SHARE = /^[\\/]{2}(?:\?[\\/]|[^\\/?]+[\\/]([A-Za-z])\$(?=[\\/]|$))/;
export const plainShare = (path) => String(path).replace(ADMIN_SHARE, (_all, drive) => (drive ? `${drive}:` : ''));
const ABOVE = new RegExp(String.raw`^(?:\/|${DRIVE}|${DRIVE}?\/(?:users|home)|(?:~|\/root|${DRIVE}?\/(?:users|home)\/[^/]+)(?:\/\.(?:claude|claude-board|pi))?)$`);
const LONGEST_PATH = 1024; // longer is no folder above anything, and keeping it would make a run of cds quadratic
const FILE_GLOB = /\.(?:json|jsonl|md|txt|log|toml|yaml|yml|ts|js|mjs|cjs|sh|ps1|py|cs|sql|csv|xml|html|css)$/i;
const HOME_FOLDER = new RegExp(String.raw`^(?:~|\/root|${DRIVE}?\/(?:users|home)\/[^/]+)$`);
const PROTECTED_NAMES = ['.claude', '.claude-board', '.pi'];
// whether a glob step can name no folder that holds protected files: files by their ending (the last step only), or, in
// a home folder, names that start as no protected folder does, with no .. after
function namesOthers(step, folder, after) {
  if (FILE_GLOB.test(step) && after.every((s) => s === '' || s === '.')) return true;
  const start = /^[^*?[]*/.exec(step)[0].toLowerCase();
  // a plain beginning only: a short name (CLAUDE~1) is not read
  return /^[\w.-]+$/.test(start) && HOME_FOLDER.test(folder) && !after.includes('..') && !PROTECTED_NAMES.some((n) => n.startsWith(start));
}
// a path as one spelling: lower case, / only, the home folder as ~, . and .. folded, cut before its first glob (what is
// read is under the folder before it) unless the glob can name nothing protected (namesOthers). null: relative to a
// folder the guard does not know, remote, or filled in
function folderOf(word, base = null) {
  if (word.length > LONGEST_PATH) return null;
  let p = plainShare(word).replace(/\\/g, '/').replace(HOME_VAR, '~');
  if (/^(?:[$%]|[^/:]{2,}:)/.test(p)) return null;
  if (!/^(?:\/|~(?:\/|$)|[A-Za-z]:)/.test(p)) {
    if (base === null || p === '') return null;
    p = `${base}/${p}`;
  }
  let lead = p.startsWith('/') ? '/' : '';
  const parts = [];
  const steps = p.split('/');
  for (let i = 0; i < steps.length; i++) {
    const raw = steps[i];
    const part = raw === '.' || raw === '..' ? raw : raw.replace(/[. ]+$/, '');
    if (part === '' || part === '.') continue;
    if (part === '..') {
      // above a home folder is the users folder
      if (parts.at(-1) === '~') { parts[parts.length - 1] = 'home'; lead = '/'; } else parts.pop();
      continue;
    }
    if (/[*?[]/.test(part)) {
      if (namesOthers(part, lead + parts.join('/'), steps.slice(i + 1))) parts.push(part.toLowerCase());
      break;
    }
    parts.push(part.toLowerCase());
  }
  const out = lead + parts.join('/') || '/';
  return out.length > LONGEST_PATH ? null : out;
}
const isAbove = (word, base) => { const f = folderOf(word, base); return f !== null && ABOVE.test(f); };

// PowerShell's parameters: -Name value or -Name:value; a switch takes none, and a name may be cut short
const PS_FLAGS = ['recurse', 'force', 'container', 'passthru', 'file', 'directory', 'hidden', 'name', 'verbose', 'update', 'confirm', 'whatif', 'followsymlink', 'readonly', 'system'];
function psArgs(args) {
  const out = { pos: [], path: [], recurse: false };
  for (let i = 0; i < args.length; i++) {
    const m = /^-([A-Za-z]+)(?::(.*))?$/.exec(args[i]);
    if (!m) { out.pos.push(...args[i].split(',').filter(Boolean)); continue; }
    const name = m[1].toLowerCase(), is = (full) => full.startsWith(name);
    if (is('recurse') || (name.length > 1 && is('depth'))) out.recurse = true;
    if (PS_FLAGS.some(is)) continue;
    const value = m[2] || (args[++i] ?? '');
    if (is('path') || is('literalpath') || name === 'lp') out.path.push(...value.split(',').filter(Boolean));
  }
  return out;
}
const psSources = ({ path, pos }) => (path.length ? path : pos.slice(0, 1));
const PS_COPY = /^-(?:path|literalpath|destination|recurse|force|container|passthru)(?::|$)/i;
// a command whose options are letters in clusters: the plain words, and whether a letter or a long flag was given.
// valued: the letters that take the next word
function letters(args, valued = '') {
  const pos = [], seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { pos.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--')) { seen.add(a.split('=')[0]); continue; }
    if (a.startsWith('-') && a.length > 1) {
      for (let c = 1; c < a.length; c++) {
        seen.add(a[c]);
        if (valued.includes(a[c])) { if (c === a.length - 1) i++; break; }
      }
      continue;
    }
    pos.push(a);
  }
  return { pos, has: (...names) => names.some((n) => seen.has(n)) };
}
const orHere = (list) => (list.length ? list : ['.']);
const allButLast = (list) => list.slice(0, -1);
// what turns a file's name handed on into a read of the file
const OPENS = new Set([...SECRET_READERS.filter((x) => x !== 'xargs'), 'compress-archive', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd', 'rgrep', 'ugrep', 'ug', 'pax',
  // more that print, pack or send what a file holds, and interpreters handed the file
  'rev', 'fold', 'column', 'fmt', 'expand', 'shuf', 'iconv', 'zcat', 'gzip', 'bzip2', 'xz', 'zstd', 'base32', 'dd', 'gpg', 'python', 'python3', 'perl', 'ruby', 'node',
  'ditto', 'cpio', 'aws', 'rclone', 'gsutil', 'gcloud', 'azcopy']);
function cpReads(args) {
  if (args.some((a) => PS_COPY.test(a))) return psCopy(args);
  const o = letters(args, 'tS');
  if (!o.has('r', 'R', 'a', '--recursive', '--archive')) return {};
  return { read: o.has('t', '--target-directory') ? o.pos : allButLast(o.pos) };
}
function psCopy(args) {
  const ps = psArgs(args);
  return ps.recurse ? { read: psSources(ps) } : {};
}
function grepReads(args) {
  const down = args.some((a, k) => /^-(?!-)[A-Za-z0-9]*[rR]/.test(a) || /^--(?:dereference-)?recursive$|^--directories=recurse$|^-drecurse$/.test(a)
    || ((a === '-d' || a === '--directories') && args[k + 1] === 'recurse'));
  if (!down) return {};
  const { pos, code } = passOperands(PASS_ARGS.grep, args);
  return { read: orHere(code ? pos : pos.slice(1)) };
}
const RG_ARGS = { val: 'gtTmABCMjdrE', code: 'ef', lcode: ['--regexp', '--file'], lval: ['--glob', '--iglob', '--type', '--type-not', '--type-add', '--max-count', '--max-depth', '--maxdepth', '--max-filesize', '--after-context', '--before-context', '--context', '--max-columns', '--threads', '--sort', '--sortr', '--replace', '--encoding', '--color', '--colors', '--engine', '--pre', '--pre-glob', '--ignore-file', '--path-separator', '--context-separator'] };
// rg, ag, ack: recursive by themselves; with no folder they search this one, unless a pipe feeds them
function rgReads(args, piped) {
  const { pos, code } = passOperands(RG_ARGS, args);
  if (args.includes('--files')) return { list: orHere(pos), kind: 'sh' };
  if (args.some((a) => /^--(?:type-list|help|version)$/.test(a))) return {};
  const files = code ? pos : pos.slice(1);
  return { read: files.length || piped ? files : ['.'] };
}
function findReads(args) {
  let i = 0;
  while (i < args.length && /^-(?:[HLP]|D|O\d?)$/.test(args[i])) i += args[i] === '-D' ? 2 : 1;
  const roots = [];
  for (; i < args.length && !/^[-(!),]/.test(args[i]); i++) roots.push(args[i]);
  const opens = args.some((a, k) => /^-(?:exec|execdir|ok|okdir)$/.test(a) && OPENS.has(cmdName(args[k + 1] ?? '')));
  return opens ? { read: orHere(roots) } : { list: orHere(roots), kind: 'sh' };
}
function fdReads(args) {
  const at = args.findIndex((a) => /^(?:-[xX]|--exec(?:-batch)?)$/.test(a));
  const roots = orHere(letters(at < 0 ? args : args.slice(0, at), 'etdESoj').pos.slice(1));
  return at >= 0 && OPENS.has(cmdName(args[at + 1] ?? '')) ? { read: roots } : { list: roots, kind: 'sh' };
}
// cmd switches: one a word (/s, //E, /is) or several joined (/s/e/y). Each pattern reads a word once
const ONE_SWITCH = /^\/{1,2}([A-Za-z]+)(?::.*)?$/;
const JOINED_SWITCHES = /^(?:\/[A-Za-z](?::[^/]*)?){2,}$/;
const switches = (word) => {
  const one = ONE_SWITCH.exec(word);
  if (one) return [one[1].toLowerCase()];
  return JOINED_SWITCHES.test(word) ? word.toLowerCase().split('/').filter(Boolean).map((p) => p[0]) : [];
};
// findstr takes -s as well as /s
function findstrReads(args) {
  if (!args.some((a) => switches(a.replace(/^-/, '/')).some((s) => s.includes('s')))) return {};
  const pos = args.filter((a) => !/^(?:\/{1,2}|-)[A-Za-z]{1,4}(?::.*)?$/.test(a) && !JOINED_SWITCHES.test(a));
  return { read: orHere(args.some((a) => /^(?:\/{1,2}|-)[cg]:/i.test(a)) ? pos : pos.slice(1)) };
}
// robocopy and xcopy: the source is the first word that is no /flag
function winCopyReads(args) {
  if (!args.some((a) => switches(a).some((s) => s === 'e' || s === 's' || s === 'mir'))) return {};
  return { read: args.filter((a) => !switches(a).length).slice(0, 1) };
}
// tar reads only when it writes an archive (c, r, u); -C moves the paths after it
function tarReads(args) {
  const roots = [];
  let writes = false, folder = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [name, value] = a.split('=');
      if (/^--(?:create|append|update)$/.test(name)) writes = true;
      else if (name === '--directory') folder = value ?? args[++i];
      else if (name === '--file' && value === undefined) i++;
    } else if (a.startsWith('-') || i === 0) {
      let take = null;
      for (let c = a.startsWith('-') ? 1 : 0; c < a.length && !take; c++) {
        if ('cru'.includes(a[c])) writes = true;
        if (a[c] === 'f' || a[c] === 'C') take = { letter: a[c], glued: a.startsWith('-') ? a.slice(c + 1) : '' };
        if (a[c] === 'f' && !a.startsWith('-') && /[cru]/.test(a.slice(c + 1))) writes = true;
      }
      if (!take) continue;
      const value = take.glued || args[++i];
      if (take.letter === 'C') folder = value;
    } else {
      roots.push(folder && !/^(?:[\\/~$%]|[A-Za-z]:)/.test(a) ? `${folder}/${a}` : a);
    }
  }
  return writes ? { read: roots } : {};
}
function zipReads(args) {
  const cut = args.findIndex((a) => a === '-x' || a === '-i');
  const o = letters(cut < 0 ? args : args.slice(0, cut));
  return o.has('r', '--recurse-paths') ? { read: o.pos.slice(1) } : {};
}
const sevenReads = (args) => { const pos = args.filter((a) => !a.startsWith('-')); return /^[au]$/i.test(pos[0] ?? '') ? { read: pos.slice(2) } : {}; };
function lsReads(args) {
  const ps = args.some((a) => /^-(?:rec(?:u(?:r(?:s(?:e)?)?)?)?|depth)(?::|$)/i.test(a));
  if (ps) return { list: orHere(psArgs(args).path.concat(psArgs(args).pos.slice(0, 1))), kind: 'ps' };
  const o = letters(args);
  return o.has('R', '--recursive') ? { list: orHere(o.pos), kind: 'sh' } : {};
}
function childItemReads(args) {
  if (args.some((a) => /^\/{1,2}s$/i.test(a))) return { list: orHere(args.filter((a) => !/^\/{1,2}[A-Za-z](?::.*)?$/.test(a))), kind: 'sh' };
  const ps = psArgs(args);
  return ps.recurse ? { list: orHere(psSources(ps)), kind: 'ps' } : {};
}
// git grep reads files outside a repository only with --no-index; -C moves the paths after it
const GIT_GREP_ARGS = { val: 'ABCm', code: 'ef', lcode: [], lval: ['--max-depth', '--threads', '--max-count', '--context', '--after-context', '--before-context'] };
function gitReads(args) {
  let i = 0, folder = null;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (/^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(args[i])) { if (args[i] === '-C') folder = args[i + 1] ?? null; i++; }
  }
  if (args[i] !== 'grep' || !args.includes('--no-index')) return {};
  const { pos, code } = passOperands(GIT_GREP_ARGS, args.slice(i + 1));
  const paths = orHere(code ? pos : pos.slice(1));
  return { read: folder === null ? paths : paths.map((p) => (/^(?:[\\/~$%]|[A-Za-z]:)/.test(p) ? p : `${folder}/${p}`)) };
}
function dittoReads(args) {
  const { pos } = letters(args);
  return { read: pos.length > 1 ? allButLast(pos) : pos };
}
// ugrep and ug: the folders named with -r (or -R), and this folder downwards when given no file
function ugrepReads(args, piped) {
  const { read } = grepReads(args);
  if (read) return { read };
  if (piped || args.some((a) => /^--(?:help|version)\b/.test(a))) return {};
  const { pos, code } = passOperands(PASS_ARGS.grep, args);
  return (code ? pos : pos.slice(1)).length ? {} : { read: ['.'] };
}
// pax -w packs the files named, folders and all; -rw copies them to the last word
function paxReads(args) {
  const o = letters(args, 'bBefopsxTUG');
  if (!o.has('w')) return {};
  return { read: o.has('r') ? allButLast(o.pos) : o.pos };
}
// copies off the machine: of the words after the verb, all but the last (where it goes) are read
const CLOUD_VALUES = new Set(['--profile', '--region', '--exclude', '--include', '--filter', '--endpoint-url', '--acl', '--storage-class', '--grants',
  '--content-type', '--cache-control', '--ca-bundle', '--output', '--query', '--config', '--exclude-from', '--include-from', '--filter-from',
  '--transfers', '--checkers', '--bwlimit', '--log-file', '--project', '--account', '--configuration']);
// a value these may or may not take: the next word is skipped only when it reads as one, never when it may be the source
const OPTIONAL_VALUES = new Map([['--sse', /^(?:AES256|aws:kms(?::dsse)?)$/i], ['--metadata', /^\{|=/]]);
function sent(args) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('-')) pos.push(args[i]);
    else if (CLOUD_VALUES.has(args[i]) || OPTIONAL_VALUES.get(args[i])?.test(args[i + 1] ?? '')) i++;
  }
  return { read: pos.length > 1 ? allButLast(pos) : pos };
}
// the words after the tool's group (s3, storage) and one of its verbs; null when there is no such call
function afterVerb(args, verbs, group = null) {
  const from = group === null ? 0 : args.indexOf(group) + 1;
  if (group !== null && from === 0) return null;
  const at = args.findIndex((a, k) => k >= from && verbs.includes(a));
  return at < 0 ? null : { verb: args[at], rest: args.slice(at + 1) };
}
const goesDown = (args) => args.some((a) => a === '--recursive' || /^-[A-Za-z]{0,8}[rR]/.test(a));
function awsReads(args) {
  const call = afterVerb(args, ['sync', 'cp', 'mv'], 's3');
  return call && (call.verb === 'sync' || args.includes('--recursive')) ? sent(call.rest) : {};
}
function rcloneReads(args) {
  const call = afterVerb(args, ['copy', 'sync', 'move', 'bisync', 'copyto', 'moveto']);
  return call ? sent(call.rest) : {};
}
function gsutilReads(args, group = null) {
  const call = afterVerb(args, ['cp', 'mv', 'rsync'], group);
  return call && goesDown(call.rest) ? sent(call.rest) : {};
}
function azcopyReads(args) {
  const call = afterVerb(args, ['copy', 'cp', 'sync']);
  return call ? sent(call.rest) : {};
}
// what takes the names a listing pipes into it, and reads those files
// a list of names read from stdin, by any of its names (-, /dev/stdin, /dev/fd/0, /proc/self/fd/0)
const STDIN = '(?:-|/dev/stdin|/dev/fd/0|/proc/self/fd/0)';
const IS_STDIN = new RegExp(`^${STDIN}$`);
const FILES_FROM = new RegExp(`^--files-from=${STDIN}$`);
const TAR_FROM = new RegExp(`^-[A-Za-z]*T${STDIN}$`);
const namesFrom = (args, joined, option) => args.some((x, k) => joined.some((j) => j.test(x)) || (option.test(x) && IS_STDIN.test(args[k + 1] ?? '')));
const NAME_TAKERS = new Map(Object.entries({
  tar: (a) => Boolean(tarReads(a).read) && namesFrom(a, [FILES_FROM, TAR_FROM], /^(?:--files-from|-[A-Za-z]*T)$/),
  zip: (a) => a.some((x) => x === '--names-stdin' || /^-[A-Za-z]*@/.test(x)),
  cpio: (a) => a.some((x) => x === '--create' || x === '--pass-through' || (x.startsWith('-') && !x.startsWith('--') && /[op]/.test(x))),
  pax: (a) => a.some((x) => /^-[A-Za-z]*w/.test(x)),
  rsync: (a) => namesFrom(a, [FILES_FROM], /^--files-from$/),
}));
const ABOVE_COMMANDS = new Map(Object.entries({
  rgrep: (a) => grepReads(['-r', ...a]), ugrep: ugrepReads, ug: ugrepReads, pax: paxReads, git: gitReads, ditto: dittoReads, cpio: () => ({}),
  aws: awsReads, rclone: rcloneReads, gsutil: (a) => gsutilReads(a), gcloud: (a) => gsutilReads(a, 'storage'), azcopy: azcopyReads,
  grep: grepReads, egrep: grepReads, fgrep: grepReads, rg: rgReads, ag: rgReads, ack: rgReads, findstr: findstrReads,
  cp: cpReads, copy: psCopy, cpi: psCopy, 'copy-item': psCopy,
  scp: (a) => { const o = letters(a, 'cFiJloPS'); return o.has('r') ? { read: allButLast(o.pos) } : {}; },
  rsync: (a) => { const o = letters(a, 'efBMT'); return o.has('r', 'a', '--recursive', '--archive') ? { read: allButLast(o.pos) } : {}; },
  robocopy: winCopyReads, xcopy: winCopyReads, tar: tarReads, zip: zipReads, '7z': sevenReads, '7za': sevenReads,
  'compress-archive': (a) => ({ read: psSources(psArgs(a)) }),
  diff: (a) => { const o = letters(a); return o.has('r', '--recursive') ? { read: o.pos } : {}; },
  find: findReads, fd: fdReads, fdfind: fdReads, tree: (a) => ({ list: orHere(letters(a, 'LPIo').pos), kind: 'sh' }),
  ls: lsReads, gci: childItemReads, 'get-childitem': childItemReads, dir: childItemReads,
}));
const MOVE_WORDS = new Set(['cd', 'chdir', 'pushd', 'sl', 'set-location', 'push-location', 'popd', 'pop-location']);
const ABOVE_NAMES = new Set([...ABOVE_COMMANDS.keys(), ...MOVE_WORDS, 'xargs']);
function moveTo(name, args, base) {
  if (/^pop/.test(name) || args[0] === '-') return null;
  const words = /^(?:cd|chdir)$/.test(name) && /^\/d$/i.test(args[0] ?? '') ? args.slice(1) : args;
  return folderOf(words.find((a) => !a.startsWith('-')) ?? '~', base);
}

// a loop's own text from where it starts: up to the done that closes it, or the end of its { } blocks. All the rest when
// the end is not found (a PowerShell loop with no block ends with its statement)
const LOOP_ENDS = /(?:^|[;&|\n])[ \t]*(do|done)(?![\w-])/g;
function loopText(rest) {
  let depth = 0;
  if (/(?:^|[;&|\n])[ \t]*do(?![\w-])/.test(rest) && !/^[^;\n]*\{/.test(rest)) {
    for (const m of rest.matchAll(LOOP_ENDS)) {
      depth += m[1] === 'do' ? 1 : -1;
      if (depth <= 0) return rest.slice(0, m.index + m[0].length);
    }
    return rest;
  }
  if (!rest.includes('{')) return /^[^;\n]*/.exec(rest)[0];
  for (const m of rest.matchAll(/[{}]/g)) {
    depth += m[0] === '{' ? 1 : -1;
    // -begin { } -process { }: the next block is the loop's too
    if (depth <= 0 && !/^[ \t]*(?:-[A-Za-z]{1,12}[ \t]*)?\{/.test(rest.slice(m.index + 1, m.index + 41))) return rest.slice(0, m.index + 1);
  }
  return rest;
}
const opensFiles = (text) => SECRET_READER.test(text) || KEY_CHANGER.test(text);
const MAX_LOOPS = 16; // past this many in one walk, all the rest is read once
// One pass over the command's segments (a quoted string a shell runs is walked the same way). state: base, the folder
// the shell is in; handed, true inside a substitution something opens; powershell
function walkAbove(text, state, depth = 0) {
  let end = 0, before = '', piped = false, listed = null, xargs = false, loops = 0, checked = 0;
  // whether the loop starting here opens files. One inside text already read is not read again, so a walk stays linear
  const loopOpens = (from) => {
    if (from < checked) return false;
    const rest = text.slice(from);
    const body = ++loops > MAX_LOOPS ? rest : loopText(rest);
    checked = from + body.length;
    return opensFiles(body);
  };
  for (const m of text.matchAll(SEGMENT)) {
    const gap = text.slice(end, m.index);
    // a { } block and 2>&1 end no pipeline stage; | goes on to the next one; anything else ends the pipeline
    if (!/^[{}]*$/.test(gap) && !(gap === '&' && /[<>]$/.test(before))) {
      piped = /^[{}]*\|&?[{}\n]*$/.test(gap);
      if (!piped) listed = null;
      xargs = false;
    }
    end = m.index + m[0].length;
    before = m[0];
    const fallback = gap.includes('||'); // a cd here runs only when what came before failed
    const raw = m[0].match(WORD) ?? [], w = raw.map(unquote), names = raw.map((x) => scannedName(x, ABOVE_NAMES));
    if (listed && piped) {
      if (listed === 'ps' && TAKES.test(m[0])) return true;
      if (LOOPS.test(m[0]) && loopOpens(m.index)) return true;
    }
    const runs = runnerArg(raw, w, names, false);
    let allPrefix = true, launched = false, opened = false, substituted = false, hits = 0;
    for (let i = 0; i < w.length; i++) {
      const name = names[i];
      if (listed && piped && xargs && OPENS.has(name)) return true;
      if (depth < 8 && /["']/.test(raw[i]) && /[\s;&|]/.test(w[i]) && runs(i)) {
        // a string that is itself a substitution ("$(...)", "`...`") gives what it lists to the command it stands in
        if (walkAbove(w[i], { ...state, handed: state.handed || (opened && /^\s*\$[( ]/.test(w[i])) }, depth + 1)) return true;
      }
      const command = allPrefix || launched || /(?:^|=)\$$/.test(w[i - 1] ?? '');
      allPrefix &&= ASSIGNMENT.test(w[i]) || LAUNCHERS.has(name) || SHELL_KEYWORD.has(w[i]);
      launched ||= LAUNCHERS.has(name) || RUNS_REST_SHELL.has(name);
      substituted ||= w[i].endsWith('$');
      const handsOn = opened && substituted;
      opened ||= OPENS.has(name);
      if (!command || !ABOVE_NAMES.has(name)) continue;
      if (++hits > MAX_COMMANDS_PER_SEGMENT) throw new Error(`${hits} search or copy commands in one command segment are more than the guard reads (${MAX_COMMANDS_PER_SEGMENT}): split the command`);
      if (name === 'xargs') { xargs = true; continue; }
      const args = dropRedirects(raw.slice(i + 1)).map(unquote);
      if (MOVE_WORDS.has(name)) { if (!fallback) state.base = moveTo(name, args, state.base); continue; }
      if (listed && piped && NAME_TAKERS.get(name)?.(args)) return true;
      // in PowerShell ls is Get-ChildItem, so its -r goes down into folders
      const rootsOf = name === 'ls' && state.powershell ? childItemReads : ABOVE_COMMANDS.get(name);
      const { read = [], list = [], kind } = rootsOf(args, piped);
      if (read.some((r) => isAbove(r, state.base))) return true;
      if (!list.some((r) => isAbove(r, state.base))) continue;
      if (state.handed || handsOn) return true;
      if (/^(?:for|foreach)$/i.test(w[0] ?? '') && loopOpens(end)) return true;
      listed = listed === 'ps' ? listed : kind;
    }
  }
  return false;
}
// cheap first: nothing without one of these words searches, lists or copies (git only with --no-index)
const ABOVE_HINT = new RegExp(String.raw`(?<![\w$-])(?:${[...ABOVE_COMMANDS.keys()].filter((k) => k !== 'git').join('|')})(?![\w-])|--no-index(?![\w-])`, 'i');
// a PowerShell or cmd path that ends in \ (C:\Users\me\ , $HOME\ , ..\..\): there the \ is a separator, never an escaped
// space or quote. In PowerShell every such word is a path. Elsewhere it is one that reads as a Windows path, or a lone \;
// before a quote \ is bash's escape, so there only "..\" or "\" standing whole counts, and never for bash. Never before
// (: \( is bash's. One pass over the words
const WINDOWS_PATH = /^(?:~|\$|%|[A-Za-z]:|\.{1,2}\\|\\\\)/;
const endSlashes = (text, shell) => text.replace(/[^\s"';&|()]+/g, (word, at) => {
  const next = text.charAt(at + word.length);
  if (!word.endsWith('\\') || next === '(') return word;
  if (shell !== 'powershell') {
    if (word !== '\\' && !WINDOWS_PATH.test(word)) return word;
    if (next === '"' || next === "'") {
      if (shell === 'bash' || text.charAt(at - 1) !== next || !/^\s?$/.test(text.charAt(at + word.length + 1))) return word;
    } else if (word === '\\' && !/^\s?$/.test(next)) return word;
  }
  let k = word.length;
  while (word[k - 1] === '\\') k--;
  return word.slice(0, k) + '/'.repeat(word.length - k);
});
// read as written (a bash quoted path, a POSIX one) and with \ as the separator it is to PowerShell and cmd
function aboveRead(command, cwd, shell) {
  if (!ABOVE_HINT.test(command.replace(/["'\\\x60^]/g, '')) && !ABOVE_HINT.test(command)) return null;
  const text = stripMessages(command).replace(/\$\{((?:env:)?(?:HOME|USERPROFILE|HOMEPATH))\}/gi, '$$$1').replace(EOL_JOIN, '$1 ').replace(/\x60\r?\n/g, ' ').replace(/\x60/g, ' $ ');
  const base = typeof cwd === 'string' && cwd ? folderOf(cwd) : null;
  // #5115: from the first backslash of a run only, or a run that matches nothing is read again from each of them
  const slashed = endSlashes(text, shell).replace(/(?<!\\)\\+(?=[\w.*~$%?-])/g, (run) => '/'.repeat(run.length));
  return [...new Set([text, slashed])].some((t) => walkAbove(t, { base, handed: false, powershell: shell === 'powershell' })) ? ABOVE_REASON : null;
}
/** A folder a native search tool reads downwards (OpenCode grep, Pi grep): one above a protected folder. */
export const aboveProtected = (path) => typeof path === 'string' && path !== '' && isAbove(path, null);

// #4852: the text of a script (a file the command runs, or a heredoc body it writes and runs) judged as the commands it
// holds: the seat-variable and fresh-environment rules, and the dangerous-command and push rules the same text typed in the
// pane would meet
// #7267: the answer for the same text and parameters, once an evaluate (checkRole reads a script once for each reading of the command that names it).
// Keyed by every input, and by the module state the judgement reads: only an answer that came back is kept (a throw is asked again)
let scriptWhyMemo = null;
function scriptTextWhy(text, role, hostList, vps, protectedBranches, shell) {
  if (scriptWhyMemo === null || text.length < STRIP_LONG_MIN) return scriptTextWhyOnce(text, role, hostList, vps, protectedBranches, shell);
  const key = JSON.stringify([role, hostList, vps, protectedBranches, shell, scriptText, fedWhole === true ? 1 : fedWhole ? 2 : 0, bashOnly, stripShell, seatCaps === null ? null : [...seatCaps], text]);
  if (scriptWhyMemo.has(key)) return scriptWhyMemo.get(key);
  const why = scriptTextWhyOnce(text, role, hostList, vps, protectedBranches, shell);
  if (scriptWhyMemo.size < 8) scriptWhyMemo.set(key, why);
  return why;
}
// #7341: script text with each variable the script sets once, to a literal, read as that literal where it is used, for the lead-only
// rules (T="node --test", then nice $T "$1" in a function, runs node, not a possible cb merge-green --go). Only a set that holds
// whenever a later line runs: a line of its own at the top level (no block, quote, heredoc or comment open before it), the name
// written nowhere else as a word (no read, printf -v, unset, declare -n, +=, second set; in quotes too), no ${T:=...}, no use before
// it, and no source, . or eval anywhere, which could change it unseen. Any other variable is left as written. One pass, one replace
const SCRIPT_SET = /([A-Za-z_]\w*)=((?:'[^'\n]*'|"[^"$`\\\n]*"|[^\s;&|()<>$`\\'"#])*)[ \t]*;?[ \t]*(?=\n|$)/y;
const SCRIPT_OPENS = new Set(['if', 'case', 'for', 'while', 'until', 'select']), SCRIPT_CLOSES = new Set(['fi', 'esac', 'done']);
const SCRIPT_WORD = /[A-Za-z_]\w*/y;
const SCRIPT_LEADS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', 'builtin', 'command', 'exec', 'nohup', 'env']);
function scriptLiterals(text) {
  if (!text.includes('$') || !/^[A-Za-z_]\w*=/m.test(text)) return text;
  // a command word: what stands at the start of a line or after ; & | ( { or a keyword that starts a command, outside quotes
  const atCommand = (i) => {
    let k = i - 1;
    while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) k--;
    if (k < 0 || /[\n;&|({!]/.test(text[k])) return true;
    const before = /[A-Za-z_]+$/.exec(text.slice(Math.max(0, k - 15), k + 1))?.[0];
    return before !== undefined && SCRIPT_LEADS.has(before);
  };
  const sets = new Map(); // name -> { value, at } of a top-level set, or null when it is set more than once
  // open: the blocks open here ('(', '{', or the keyword); a ) with a case on top ends a case pattern; any other mismatch: not read
  const open = [], PAIRS = { ')': '(', '}': '{', fi: 'if', esac: 'case' };
  const close = (x) => {
    const top = open.at(-1);
    if (x === ')' && top === 'case') return true;
    if (x === 'done' ? !['for', 'while', 'until', 'select'].includes(top) : top !== PAIRS[x]) return false;
    open.pop();
    return true;
  };
  let q = '', lost = false;
  for (let i = 0; i < text.length && !lost; i++) {
    const c = text[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (q === '"') { if (c === '\\') i++; else if (c === '"') q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(text[i - 1]))) { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') { lost = true; break; } // a heredoc body: not read past it
    if (c === '{' || c === '(') { open.push(c); continue; }
    if (c === '}' || c === ')') { if (!close(c)) { lost = true; break; } continue; }
    if (c === '.' && /[ \t]/.test(text[i + 1] ?? '') && atCommand(i)) { lost = true; break; } // . file: what it sets is unseen
    if (!/[A-Za-z_]/.test(c) || (i > 0 && /[\w$]/.test(text[i - 1]))) continue;
    if ((i === 0 || text[i - 1] === '\n') && open.length === 0) {
      SCRIPT_SET.lastIndex = i;
      const m = SCRIPT_SET.exec(text);
      if (m) {
        sets.set(m[1], sets.has(m[1]) ? null : { value: m[2].replace(/'([^']*)'|"([^"]*)"/g, '$1$2'), name: i, at: SCRIPT_SET.lastIndex });
        i = SCRIPT_SET.lastIndex - 1;
        continue;
      }
    }
    SCRIPT_WORD.lastIndex = i;
    const word = SCRIPT_WORD.exec(text)[0];
    if ((word === 'source' || word === 'eval') && atCommand(i)) { lost = true; break; } // what it sets is unseen
    if (SCRIPT_OPENS.has(word)) open.push(word);
    else if (SCRIPT_CLOSES.has(word) && !close(word)) { lost = true; break; }
    i += word.length - 1;
  }
  if (lost || sets.size === 0) return text;
  // every other appearance of a set name: a word of its own spoils it; a use ($T, ${T}) before the set, or with an operator, too
  for (const m of text.matchAll(/(\$\{?[!#]?)?(?<![\w])([A-Za-z_]\w*)/g)) {
    const s = sets.get(m[2]);
    if (!s) continue;
    if (!m[1]) { if (m.index !== s.name) sets.set(m[2], null); continue; }
    const after = text[m.index + m[0].length];
    if (m.index < s.at || m[1].length > 2 || (m[1] === '${' && after !== '}')) sets.set(m[2], null);
  }
  return text.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (all, braced, bare, at) => {
    const s = sets.get(braced ?? bare);
    return s && at >= s.at ? s.value : all;
  });
}
// #7357: a one-line function whose body hands its arguments to a command (q() { cb "$@" 2>&1 | head -1; }: "$@" the body's only
// positional parameter, last in its command but for redirects) is read, for the lead-only rules, at each call: q run x as cb run x,
// and "$@" in the body as nothing. Left as written: a name defined twice, never called, or written anywhere but at a command position
// (eval q, xargs q, f=q, "q"); a body with "$1" or the like, or words after "$@"; every function of a text that sources a file or evals
// (what q is there is unseen). At most SCRIPT_FUNCTIONS functions, one pass of the text each
const SCRIPT_FUNCTIONS = 8;
const SCRIPT_FUNCTION = /^[ \t]*(?:function[ \t]+([A-Za-z_][\w-]*)[ \t]*(?:\(\)[ \t]*)?|([A-Za-z_][\w-]*)[ \t]*\(\)[ \t]*)\{(.*)\}[ \t]*;?[ \t]*$/gm;
const SCRIPT_POSITIONAL = /\$(?:[0-9*#@]|\{[!#]?[0-9*#@])/g;
const ARGS_LAST = /(?:^|[;&|({])[ \t]*([^;&|({]*?)[ \t]*(?:"\$@"|\$@)((?:[ \t]+\d*(?:>>?|<)&?[ \t]*[^\s;&|)}]+)*)[ \t]*(?=[;&|)}]|$)/;
const SCRIPT_UNSEEN = /(?:^|[\n;&|({\x60])[ \t]*(?:(?:then|do|else|elif|if|while|until|!)[ \t]+)*(?:source|eval|\.)(?=[ \t])/;
function scriptFunctionArgs(text) {
  if (!text.includes('$@') || SCRIPT_UNSEEN.test(text)) return text;
  const defs = new Map();
  for (const m of text.matchAll(SCRIPT_FUNCTION)) {
    const name = m[1] ?? m[2];
    if (defs.has(name)) { defs.set(name, null); continue; }
    const uses = m[3].match(SCRIPT_POSITIONAL) ?? [], last = ARGS_LAST.exec(m[3]);
    defs.set(name, uses.length === 1 && uses[0] === '$@' && last && last[1] && !/^\$|["'\\]/.test(last[1]) ? { prefix: last[1], def: m[0] } : null);
  }
  let out = text, n = 0;
  for (const [name, d] of defs) {
    if (!d || ++n > SCRIPT_FUNCTIONS) continue;
    const at = out.indexOf(d.def);
    if (at < 0) continue; // (an earlier function's calls changed it: left as written)
    const end = at + d.def.length, word = new RegExp(`(?<![\\w$./-])${name.replace(/-/g, '\\-')}(?![\\w./=-])`, 'g');
    const rest = out.slice(0, at) + '\0'.repeat(d.def.length) + out.slice(end);
    let calls = 0;
    for (const m of rest.matchAll(word)) {
      let k = m.index - 1;
      while (k >= 0 && (rest[k] === ' ' || rest[k] === '\t')) k--;
      const before = /[A-Za-z_]+$/.exec(rest.slice(Math.max(0, k - 15), k + 1))?.[0];
      if (!(k < 0 || /[\n;&|({!\x60]/.test(rest[k]) || (before !== undefined && SCRIPT_LEADS.has(before)))) { calls = -1; break; }
      calls++;
    }
    if (calls <= 0) continue;
    const head = d.def.slice(0, d.def.indexOf('{') + 1);
    out = out.slice(0, at).replace(word, d.prefix) + head + d.def.slice(head.length).replace(/"\$@"|\$@/, '') + out.slice(end).replace(word, d.prefix);
  }
  return out;
}
function scriptTextWhyOnce(text, role, hostList, vps, protectedBranches, shell) {
  const checked = new Set();
  const freshChecked = new Set();
  const freshLeaves = new Set();
  // The branch list is fixed here. Hidden pushes reuse word positions, then judge them against each whole reading.
  const pushSegments = { direct: new Set(), hidden: new WeakMap(), leaves: new Set() };
  const seatChecked = new Set();
  const judgeOne = (text) => {
    if (seatChecked.has(text)) return null;
    const why = seatVarChangeOne(text, text, false, false);
    if (!why && seatChecked.size < 1024) seatChecked.add(text);
    return why;
  };
  for (const r of new Set(readings(text).flatMap((x) => unredirected(x)))) {
    const inner = innerCommands(stripMessages(r));
    if (inner.length > MAX_SPLIT_STRINGS) return TOO_MANY_STRINGS;
    // #7149: the gh and az rules of a role that may not merge. #7341: with the script's set-once literals read in, and the quotes in
    // its comments blanked (# RLEAD's kit: a quote bash never pairs, which these rules paired with the next one and lost the lines between).
    // #7357: every comment blanked, and a "$@" wrapper's calls read as its command
    const lead = role ? leadOnlyRules(uncommented(scriptFunctionArgs(scriptLiterals(r)), true), role, shell) : null;
    if (lead) return lead;
    for (const t of [...new Set([r, bareCommands(r), ...inner])].flatMap(withUncommented)) {
      // Joining lines and stripping redirects or comments can produce the same script reading.
      if (checked.has(t)) continue;
      if (checked.size < 64) checked.add(t);
      const why = (role ? judgeSeatVars(t, WHOLE, false, 0, undefined, false, judgeOne) ?? freshEnv(t, hostList, role, vps, undefined, freshChecked, freshLeaves) : null) ?? check(t)
        ?? ((b) => (b ? pushReason(b) : null))(checkProtectedPush(t, protectedBranches, pushSegments));
      if (why) return why;
    }
  }
  return null;
}
// #4923, #5061: text inside a search pattern is not a command. When the whole command is a read-only search (grep, rg,
// findstr, Select-String, perhaps after a cd, fed by cat or ls or by any command that starts its pipeline (#6375: that command
// is still judged as written), cut by head, tail, wc or cut, joined by ; && || | or a new
// line, its only redirects to /dev/null, nul, $null or 2>&1), the pattern argument is read as a bare word P by the two
// rules that took its text for a command: the fresh-environment start (#4669) and the fence write (#4345). Anything
// else, even one word outside the list (a substitution, a here-document, <, a file redirect, & alone, a flag that runs
// a program such as rg --pre), is judged as written. File names are left in place. One pass over sticky tokens, no
// token can be read two ways, so a failed read ends the pass: linear.
const SEARCH_TOKEN = {
  bash: /[ \t]+|(\r?\n|;|&&|\|\||\|)|((?:[12]?>[ \t]*(?:\/dev\/null|nul|\$null)|2>&1)(?=[ \t;&|\r\n]|$))|((?:[\w.\/:=,+@~*?[\]-]|\x5c[\w.*\x5c\/-]|\x27[^\x27\u2018-\u201f]*\x27|\x22(?:\x5c[^\u2018-\u201f]|[^\x22\x5c$\x60\u2018-\u201f]|\$(?![\w({[!@#*?$-]))*\x22)+)/y,
  strict: /[ \t]+|(\r?\n|;|&&|\|\||\|)|((?:[12]?>[ \t]*(?:\/dev\/null|nul|\$null)|2>&1)(?=[ \t;&|\r\n]|$))|((?:[\w.\/:=,+@~*?[\]-]|\x5c[\w.*\x5c\/-]|\x27[^\x27\u2018-\u201f]*\x27|\x22(?:[^\x22\x5c$\x60\u2018-\u201f]|\$(?![\w({[!@#*?$-]))*\x22)+)/y,
};
const SEARCHER = /^(?:grep|egrep|fgrep|rg|findstr|select-string|sls)$/i;
const SEARCH_FEED = /^(?:cat|type|get-content|gc|ls|dir|gci|get-childitem|head|tail|wc|cut|uniq|select-object|measure-object)$/i;
const SEARCH_BAD_FLAG = /^--(?:pre|hostname)/i; // rg --pre runs a program on each file
const SEARCH_RENAMES = /^(?:alias|unalias|set-alias|new-alias|sal|nal|function|filter|eval|source|\.|enable|hash|iex|invoke-expression|export|declare|typeset|set|shopt|setopt|trap|local|readonly|builtin|command|import-module|ipmo)$/i;
// #6375 review: whether a word beside a search may name a file or command grep, rg ... as the shell reads it: its quotes and
// backslashes off (gr\ep, 'gr'ep), cut at / \ : (~/bin/grep, alias:grep, function:grep) and at [ ] = (BASH_CMDS[grep]); a piece
// with a glob (g?ep, g*p, g[r]ep) counts when it can match one of the names, and a long one or one with more than three * counts
// outright: each name is at most 17 characters, so a match stays cheap. A \ is read both ways: bash's escape, PowerShell's folder
const SEARCH_NAMES = ['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls', 'grep.exe', 'rg.exe', 'findstr.exe'];
const globNames = (piece) => {
  if (piece.length > 40 || (piece.match(/\*+/g) ?? []).length > 3) return true;
  try {
    const re = new RegExp(`^${piece.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`, 'i');
    return SEARCH_NAMES.some((n) => re.test(n));
  } catch { return true; }
};
const pieceNames = (piece) => (/[*?[]/.test(piece) && globNames(piece)) || piece.split(/[[\]=]/).some((p) => SEARCHER.test(p.replace(/\.exe$/i, '')));
const namesSearcher = (word) => {
  const bare = word.replace(/["']/g, '');
  return bare.split(/[\\/:]/).some(pieceNames) || (bare.includes('\\') && bare.replace(/\\/g, '').split(/[/:]/).some(pieceNames));
};
// flags that take the next word as their value (a wrong guess only blanks a file name, which a read-only search never writes)
const SEARCH_VALUE_SHORT = { grep: new Set('ABCmdDfe'.split('')), rg: new Set('ABCmgtTEjMrfed'.split('')) };
const SEARCH_VALUE_LONG = /^--(?:after-context|before-context|context|max-count|file|include|exclude|exclude-dir|exclude-from|directories|devices|label|binary-files|glob|iglob|type|type-not|type-add|encoding|threads|max-columns|max-depth|replace|sort|sortr|ignore-file|colors?)$/i;
// long options that take no value, by their exact names (grep and rg)
const SEARCH_SWITCH_LONG = /^--(?:recursive|dereference-recursive|line-number|no-line-number|ignore-case|no-ignore-case|smart-case|case-sensitive|count|count-matches|files-with-matches|files-without-match|only-matching|invert-match|word-regexp|line-regexp|fixed-strings|extended-regexp|basic-regexp|perl-regexp|pcre2|no-filename|with-filename|quiet|silent|no-messages|null|null-data|text|binary|byte-offset|initial-tab|line-buffered|no-ignore|hidden|follow|multiline|json|vimgrep|heading|no-heading|column|stats|files|sort-files|trim|passthru|unrestricted|crlf|no-config|version|help)$/;
const SELECT_VALUE = /^-(?:path|literalpath|include|exclude|context|encoding|culture)$/i;
const SELECT_SWITCH = /^-(?:casesensitive|simplematch|list|quiet|notmatch|allmatches|raw|nomatches)$/i;
function searchSpans(words) {
  const name = words[0].text.toLowerCase(), spans = [];
  // a quote or backslash in a word that is a flag once unquoted (rg --p""re, -\-pre): judged as written
  if (words.some((w) => /["'\\]/.test(w.text) && w.text.replace(/["'\\]/g, '').startsWith('-'))) return null;
  // #6375 review: a pattern given by a flag (-e, -f, --regexp, --file, -Pattern, /c:, /g:) makes every bare word a file searched
  // (grep .env -e KEY reads .env). So bare words wait: only the first, and only when no flag gave one, is the pattern
  let bare = null, flagged = false;
  const take = (w, from = 0) => { if (!bare) bare = [w.start + from, w.end]; };
  const given = (w, from = 0) => { flagged = true; if (w) spans.push([w.start + from, w.end]); };
  const done = () => (flagged ? spans : bare ? [bare] : []);
  if (name === 'findstr') {
    for (const w of words.slice(1)) {
      if (/^\/c:/i.test(w.text)) given(w, 3);
      else if (/^\/g:/i.test(w.text)) given(null);
      else if (!/^\/[a-z]/i.test(w.text)) take(w);
    }
    return done();
  }
  if (name === 'select-string' || name === 'sls') {
    let after = false;
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (!after && /^-pattern$/i.test(w.text) && words[i + 1]) { given(words[++i]); continue; }
      const attached = /^-pattern:/i.exec(w.text);
      if (!after && attached) { given(w, attached[0].length); continue; }
      if (w.text.startsWith('-') && w.text.length > 1 && !after) {
        if (SELECT_VALUE.test(w.text)) i++;
        else if (!SELECT_SWITCH.test(w.text)) return null; // a parameter this does not know: judged as written
        continue;
      }
      take(w);
    }
    return done();
  }
  const valued = SEARCH_VALUE_SHORT[name === 'rg' ? 'rg' : 'grep'];
  let after = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i], t = w.text;
    // #4789: after the mark rg's own walk (codeStrings) stops reading --pre where it thinks the options ended; a placeholder for the
    // pattern would hide what makes that wrong (a glob, a quote, an empty word), so a --pre word there leaves the line judged as written
    if (after && SEARCH_BAD_FLAG.test(t)) return null;
    if (after || !/^-./.test(t)) { take(w); continue; }
    if (t === '--') { after = true; continue; }
    if (SEARCH_BAD_FLAG.test(t)) return null;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const long = eq < 0 ? t : t.slice(0, eq);
      if (/^--(?:regexp|file)$/i.test(long)) {
        if (/^--regexp$/i.test(long)) { if (eq >= 0) given(w, eq + 1); else given(words[++i]); }
        else { given(null); if (eq < 0) i++; }
        // (grep's --color and --colour take a value only after =: the next word is the pattern, which the secret rule relies on)
      } else if (SEARCH_VALUE_LONG.test(long)) { if (eq < 0 && (name === 'rg' || !/^--colou?r$/i.test(long))) i++; }
      // #6375 review N1: grep takes any unique prefix of a long option (--reg=KEY is --regexp, --inc is --include): a long option
      // not known here by its exact name leaves the whole command judged as written
      else if (!SEARCH_SWITCH_LONG.test(long)) return null;
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      if (!valued.has(t[k])) continue;
      const attached = k + 1 < t.length;
      if (t[k] === 'e') { if (attached) given(w, k + 1); else given(words[++i]); }
      else if (t[k] === 'f') { given(null); if (!attached) i++; }
      else if (!attached) i++;
      break;
    }
  }
  return done();
}
// Only query operands are search text. Option arguments (especially --jq and --template) keep their own reading.
function ghQuerySpans(words) {
  const group = words[1]?.text, sub = words[2]?.text;
  const list = (group === 'pr' || group === 'issue') && sub === 'list';
  if (!list && !(group === 'search' && /^(?:code|commits|issues|prs|repos)$/.test(sub))) return [];
  const spans = [];
  let options = true;
  for (let i = 3; i < words.length; i++) {
    const w = words[i], value = shellValue(w.text);
    if (options && value === '--') { options = false; continue; }
    if (options && value.startsWith('-')) {
      if (list && (w.text === '--search' || w.text === '-S')) {
        const query = words[++i];
        if (query) spans.push([query.start, query.end]);
      } else if (list && w.text.startsWith('--search=')) {
        spans.push([w.start + '--search='.length, w.end]);
      } else if (!value.includes('=') && !/^-[A-Za-z].+/.test(value) && !/^(?:--draft|-d|--web|-w|--help|-h)$/.test(value)) {
        i++; // An unknown option may consume the next word. Leave both visible.
      }
    } else if (!list) spans.push([w.start, w.end]);
  }
  return spans;
}
export function sparePatterns(command, shell, sedOnly = false, ghQueries = false) {
  if (command.length > 1024 * 1024) return command;
  const token = SEARCH_TOKEN[shell === 'bash' ? 'bash' : 'strict'];
  const segments = [];
  // piped: the piece follows a | (a newline right after one carries the pipeline on)
  let words = [], pos = 0, piped = false;
  while (pos < command.length) {
    token.lastIndex = pos;
    const m = token.exec(command);
    if (!m) return command;
    const [text, sep, redirect, word] = m;
    if (sep !== undefined) {
      segments.push({ words, piped });
      piped = sep === '|' || (piped && !words.length && /\n/.test(sep));
      words = [];
    } else if (word !== undefined) words.push({ text, start: pos, end: pos + text.length });
    else if (redirect === undefined && !/^[ \t]+$/.test(text)) return command;
    pos += text.length;
  }
  segments.push({ words, piped });
  const loneGh = ghQueries && command.includes('gh') && segments.filter(({ words }) => words.length && !SEARCH_FEED.test(words[0].text)).length === 1;
  const spans = [];
  let searches = 0;
  for (const { words: seg, piped: fed } of segments) {
    if (!seg.length) continue; // an empty piece (a trailing ; or a blank line)
    const head = seg[0].text;
    if (head === 'gh' && loneGh) {
      const queries = ghQuerySpans(seg);
      if (queries.length) { spans.push(...queries); searches++; continue; }
    }
    // A numeric sed print program contains addresses only. Keep the file operands in every reading.
    if (head === 'sed' && seg[1]?.text === '-n' && /^'\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)*'$/.test(seg[2]?.text)) {
      spans.push([seg[2].start, seg[2].end]);
      searches++;
      continue;
    }
    if (head === 'cd' && seg.length === 2) continue;
    if (SEARCH_FEED.test(head)) continue;
    // #6375: another command may stand beside a search or start its pipeline (cb job log 1 2>&1 | grep -E "#1|at x"): it is judged
    // as written, only the patterns are spared. A later stage must still be a search or a feed, so the matches never go on to a
    // shell, and a word that can make grep another program (alias, eval, source, hash, trap, an assignment) leaves all as written
    // (so does a word that names a file grep, rg ... beside it: ln -s /usr/bin/at ~/bin/grep)
    // #6718: cb search and cb mem find only read the board: every word that is not a flag is search text, like a grep pattern
    const board = head === 'cb' && (seg[1]?.text === 'search' || (seg[1]?.text === 'mem' && seg[2]?.text === 'find'));
    if (!SEARCHER.test(head) && !board) {
      if (fed || SEARCH_RENAMES.test(head) || head.includes('=') || seg.some((x) => namesSearcher(x.text))) return command;
      continue;
    }
    if (sedOnly) continue;
    const found = board ? seg.slice(seg[1].text === 'mem' ? 3 : 2).filter((w) => !w.text.startsWith('-')).map((w) => [w.start, w.end]) : searchSpans(seg);
    if (!found) return command;
    spans.push(...found);
    searches++;
  }
  if (!searches || !spans.length) return command;
  let out = '', at = 0;
  for (const [a, b] of spans) { out += command.slice(at, a) + 'P'; at = b; }
  return out + command.slice(at);
}
// #6655: in PowerShell the backtick is the escape character, so gh pr mer`ge runs gh pr merge, and at a line end it joins the lines.
// Where the shell is PowerShell, or is not named on a Windows machine, the gh and az rules read the command once more with the escapes
// taken out: an escaped character, or one built from its code (backtick, u, braces, 1-6 hex digits), stands for itself where it can be
// part of a gh or az word, and is the letter x everywhere else. The second reading never gains a quote, a backslash or any other sign the
// reader takes as syntax, which would hide what follows (PR 452 review). A special escape, `n or `t, is read as its letter: gh would
// fail on what it really spells. An escaped blank or apostrophe stays as written. null: nothing to read again
// #6720: an escaped apostrophe too: Write-Output `'x; gh pr merge 5 `' is a command after the ;, an apostrophe being a plain character to
// PowerShell, while the reader sees a quoted string. It reads as the letter x, which is no quote, so this reading still gains none (the
// reading as written is judged as well, so a single-quoted PowerShell string that ends in `' is read there)
const PS_ESCAPE = /\x60(?:u\{([0-9A-Fa-f]{1,6})\}|(\r?\n)|([^\s]))/g;
const PS_WORDLY = /^[A-Za-z0-9_.:=\/-]$/;
function psPlain(_all, hex, lineEnd, ch) {
  if (lineEnd !== undefined) return ' ';
  const code = hex === undefined ? -1 : parseInt(hex, 16);
  const c = hex === undefined ? ch : code <= 0x10ffff ? String.fromCodePoint(code) : '';
  return PS_WORDLY.test(c) ? c : 'x';
}
// #6720: az devops invoke --area git --resource pullRequests --http-method PATCH sets a pull request's status to completed or abandoned: the
// merge, by the REST route. A writing method (anything but GET, HEAD or OPTIONS, the default being GET) on pullRequests, or a method or a
// resource the shell fills in, is the merge. --http-method=X and the short -a / -r spellings count; an option's value is the next word.
const AZ_READ_METHOD = /^(?:get|head|options)$/i;
function azInvoke(args, grouped, base) {
  const value = (name, short) => {
    for (let k = 0; k < args.length; k++) {
      const x = args[k];
      if (x === name || (short && x === short)) return [args[k + 1] ?? '', base + k + 1];
      if (x.startsWith(`${name}=`)) return [x.slice(name.length + 1), base + k];
    }
    return null;
  };
  const filled = (x, k) => grouped?.has(k) || /^[$@(]/.test(x) || /[$\x60]/.test(x);
  const resource = value('--resource', '-r'), method = value('--http-method');
  if (resource === null || (!filled(...resource) && !/^pullrequests?$/i.test(resource[0]))) return null;
  if (method === null || (!filled(...method) && AZ_READ_METHOD.test(method[0]))) return null;
  return `az devops invoke with ${method[0].slice(0, 20)} on pullRequests (or a method or resource the shell fills in) can merge or abandon a pull request: read with GET, ${LEAD_MERGES}`;
}
function psUnticked(command, shell) {
  if (shell === 'bash' || (shell !== 'powershell' && process.platform !== 'win32') || !command.includes('\x60')) return null;
  const text = command.replace(PS_ESCAPE, psPlain);
  // a command that names neither gh nor az (quotes and escapes taken out) holds nothing the second scan reads
  return text === command || !/gh|az/i.test(text.replace(/[\x22\x27\\^]/g, '')) ? null : text;
}
// #6720: the string a pwsh or powershell -c / -Command is given is PowerShell code, whatever shell the hook names (from bash, its backticks,
// built strings, iex and smart quotes were read as bash text): it is judged by checkRole again as a PowerShell command line. -EncodedCommand
// is the code in base64 (UTF-16LE): read decoded, and refused when it cannot be decoded. A nesting past 4 levels is refused.
const PS_PROGRAMS = new Set(['pwsh', 'powershell']);
const PS_COMMAND_FLAG = /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i;
const PS_ENCODED_FLAG = /^-e(?:c|nc\w*)?$/i;
const PS_NESTING = 4;
let psNesting = 0;
// The words after each pwsh or powershell are read off the raw text with decodeWord (the splitter that scanCommands uses turns a backtick into
// $, and PowerShell's escape character must reach the inner reading): quotes read the way the shell hands the string over. At most 8 programs
// and 64 words each; the string is the words after -c / -Command (joined with a blank, as PowerShell joins them) or the word after -EncodedCommand.
// A pwsh or powershell word RUNS unless it is inside quotes, in the body of a heredoc, or in a message's text (stripMessages blanks a message
// option's value first): those are text, and main allows them (R1 on PR 684). Every other place counts, behind any launcher (timeout 5, nice -n 5,
// stdbuf -oL, watch), in a pipeline, a group or a substitution: one forward pass, linear. Inside double quotes a $( ) or a backtick substitution runs.
const PS_RUN_WORD = /(?:pwsh|powershell)(?:\.exe)?(?=[ \t])/iy;
function psRuns(text) {
  const n = text.length, at = [], pending = [];
  let quote = '', i = 0;
  while (i < n && at.length <= 5000) {
    const c = text[i];
    if (c === '\\' && quote !== "'") { i += 2; continue; }
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && (c === '\x60' || (c === '$' && text[i + 1] === '('))) {
        // a substitution inside double quotes runs: its first word is a command word
        let j = i + (c === '$' ? 2 : 1);
        while (text[j] === ' ' || text[j] === '\t') j++;
        PS_RUN_WORD.lastIndex = j;
        if (PS_RUN_WORD.test(text)) at.push(j);
      }
      i++;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    if (c === '\n' && pending.length) {
      // the bodies of the heredocs that began on this line, each to its terminator line
      i++;
      for (const h of pending.splice(0)) {
        while (i < n) {
          let e = text.indexOf('\n', i);
          if (e < 0) e = n;
          let line = text.slice(i, e).replace(/\r$/, '');
          // an unquoted delimiter: bash expands $( ) and backticks in the body, so a command word after one runs (R1 on PR 684)
          if (!h.quoted && at.length <= 5000) for (const s of line.matchAll(/(?:\$\(|\x60)[ \t]*(?=(?:pwsh|powershell))/gi)) at.push(i + s.index + s[0].length);
          if (h.dash) line = line.replace(/^\t+/, '');
          i = Math.min(n, e + 1);
          if (line === h.id) break;
        }
      }
      continue;
    }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const h = /<<(-?)[ \t]*(['"]?)([A-Za-z_][\w-]*)\2/y;
      h.lastIndex = i;
      const m = h.exec(text);
      if (m) { pending.push({ id: m[3], dash: m[1] === '-', quoted: m[2] !== '' }); i = h.lastIndex; continue; }
    }
    if ((c === 'p' || c === 'P') && !/[\w.-]/.test(text[i - 1] ?? ' ')) {
      PS_RUN_WORD.lastIndex = i;
      if (PS_RUN_WORD.test(text)) { at.push(i); i = PS_RUN_WORD.lastIndex; continue; }
    }
    i++;
  }
  return at;
}
function nestedPowerShell(req) {
  const text = stripMessages(req.command);
  const starts = psRuns(text);
  if (starts.length > 5000) return 'more than 5000 pwsh or powershell words in one line: split it';
  let seen = 0;
  for (const start of starts) {
    const m = [/^(?:pwsh|powershell)(?:\.exe)?/i.exec(text.slice(start, start + 16))[0]];
    m.index = start;
    const words = [];
    for (let i = m.index + m[0].length; i < text.length && words.length < 64;) {
      while (i < text.length && /[ \t]/.test(text[i])) i++;
      if (i >= text.length || /[;&|\n\r]/.test(text[i])) break;
      const [v, e] = decodeWord(text, i, false);
      if (e === i) { i++; continue; }
      words.push(v);
      i = e;
    }
    const k = words.findIndex((x) => PS_COMMAND_FLAG.test(x) || PS_ENCODED_FLAG.test(x));
    if (k < 0) continue;
    if (++seen > 8) return 'more than 8 pwsh or powershell commands with a -c string in one line: split it';
    const name = m[0].trim(), encoded = PS_ENCODED_FLAG.test(words[k]);
    let payload;
    if (encoded) {
      const b64 = words[k + 1] ?? '';
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return `${name} ${words[k]} without base64 code: its code cannot be read, so write the command out`;
      payload = Buffer.from(b64, 'base64').toString('utf16le');
    } else payload = words.slice(k + 1).join(' ');
    if (!payload.trim()) continue;
    if (psNesting >= PS_NESTING) return `${name} strings nested deeper than the guard reads: write the command out`;
    psNesting++;
    try {
      // the whole judgement, as a command typed in PowerShell (iex of a built string, a script block, smart quotes and the rest are refused there)
      const inner = evaluate({ ...req, command: payload, shell: 'powershell', readScript: null });
      if (!inner.allow) return `${name} ${words[k]} runs PowerShell code: ${inner.reason}`;
    } finally { psNesting--; }
  }
  return null;
}
// fromScript: command is a string a script may hand to a shell (#6629), not a line the seat typed
// #7238 comes last: a rule that names the command (cb merge-green --go, gh pr merge, a push) says so first, and a script the guard cannot read is
// refused only when no other rule had a better reason. PowerShell's . $c is no bash source: its own rules read it
export function checkRole(command, role, options = {}) {
  const why = checkRoleRules(command, role, options);
  if (why || !role || options.fromScript || options.shell === 'powershell' || can(role, 'merge')) return why;
  return unreadScriptFile(String(command ?? ''), options.deployHost, options.freshShell === true);
}
function checkRoleRules(command, role, { readScript = null, hosts = [], deployHost, shell, cwd, protectedBranches = [], fromScript = false, psForeachValue = false } = {}) {
  if (!role) return null;
  if (!ROLES.includes(role) && !seatCaps) return `unknown CB_ROLE "${role}"`;
  const hostList = Array.isArray(hosts) ? hosts : [];
  const spared = sparePatterns(String(command ?? ''), shell); // #4923, #5061
  const ticked = ticksRead(spared, shell); // #6622: a second reading, which only adds refusals
  const seatVars = seatVarChange(String(command ?? ''), shell) ?? freshEnvOutsideScript(spared, hostList, role, deployHost, shell)
    ?? (ticked === null ? null : freshEnvOutsideScript(ticked, hostList, role, deployHost, shell));
  if (seatVars) return seatVars;
  const rgConfig = ripgrepConfigSet(String(command ?? '')); // #6956
  if (rgConfig) return rgConfig;
  if (typeof readScript === 'function') {
    const pending = calledIn(String(command ?? ''), '', deployHost), seen = new Set();
    let bytes = 0;
    scriptText = true; // #6657
    try {
    for (let i = 0; i < pending.length; i++) {
      if (i >= 32) return 'shell script traversal exceeds the guard limit (32 files): split the command';
      const { path: p, cwd, deployHost: vps, checkOnly } = pending[i], key = `${cwd}\n${p}\n${vps}\n${checkOnly === true}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const text = readScript(p);
      // #4852: the hook's reader returns null when the file is not there (written by this same command, or never there,
      // as bash nonexist.sh). That is not "nothing to judge": the script the command will run was not read. A device
      // (/dev/null on the same line) is not a script.
      if (typeof text !== 'string') {
        // a device, or a feed's numeric argument (tail -n 5 ok.sh | sh): not a script. Anything else the command
        // runs and the reader cannot open is the script that will run, unread (#4852)
        if (/^(?:\/dev\/|\/proc\/)/.test(p) || /^(?:nul|\$null)$/i.test(p) || /^[+-]?\d+$/.test(p)) continue;
        // PR 618 review (LOW): one named only after sh -n or bash -n is read, never run
        // PR 618 review: nor in a string a script hands on (fromScript), whose words are read two ways: execv('/bin/sh',
        // ('sh', '-c', 'ls')) is also read with its argv[0], so sh there would be a script; a missing file there stays as on main
        if (checkOnly || fromScript) continue;
        return `running ${p.slice(0, 120)}: the guard reads a script before the command runs, so it cannot see this one's text. Write the file in one command and run it in the next, or use your file editing tool`;
      }
      bytes += text.length;
      if (bytes > 1024 * 1024) return 'shell scripts exceed the guard read limit (1 MB): split the command';
      // #4776: bash drops a script's carriage returns too. #7046: a file bash runs, or whose shebang is bash, is bash
      // text even when the hook names no shell (or names another): \" stays an escaped quote there
      const bodyShell = pending[i].shell === 'bash' || /^#![^\n]*[/ \t]bash(?=\s|$)/.test(text) ? 'bash' : shell;
      const read = readings(text, bodyShell);
      // #4803, #4777: without redirects, and each again without the comments that hold a quote
      {
        const why = scriptTextWhy(text, role, hostList, vps, protectedBranches, bodyShell);
        if (why === TOO_MANY_STRINGS) return `running ${p.slice(0, 120)}: ${why}`;
        if (why) return `running ${p.slice(0, 120)}, whose text is ${why}`;
      }
      // other languages quote their own way, so only a shell's script is held to this
      if (shellScript(p, text) && read.some((r) => unplacedRedirect(r, bodyShell))) return `running ${p.slice(0, 120)}: ${UNPLACED}`;
      // the scripts it runs, as read without them, so a CRLF script's calls count once; with a CR alone (PowerShell ends
      // a line there) as written too
      const named = /\r(?!\n)/.test(text) ? read : read.slice(-1);
      for (const t of named) pending.push(...calledIn(t, cwd, vps));
    }
    } finally { scriptText = false; }
  }
  const secret = secretRead(String(command ?? ''), shell);
  if (secret) return secret;
  const above = rawAndJoined((c) => aboveRead(c, cwd, shell))(String(command ?? '')); // #5012
  if (above) return above;
  const fence = fenceWrite(shell === 'bash' && LITERAL_BUG.test(spared) ? 'cb bug' : spared, cwd, shell);
  if (fence) return fence;
  const gitConfig = gitConfigFileWrite(String(command ?? ''), shell); // #4661 S1
  if (gitConfig) return gitConfig;
  const gitSettings = gitEnv(String(command ?? '')) ?? peeledGitEnv(String(command ?? '')); // #5141, and the layers of -c strings
  if (gitSettings) return gitSettings;
  const trust = squadTrustRun(command);
  if (trust) return trust;
  const pi = piRun(command);
  if (pi) return pi;
  const readOnly = readOnlySeat(role);
  const pushRules = (w, j) => {
    if (readOnly) return `git push: ${readsOnly(role)}`;
    const { words, opts, del } = pushArgs(w, j);
    if (opts.some((x) => FORCE_OPT.test(x)) || words.some((x) => x.startsWith('+'))) {
      return 'force push (-f, --force, --force-with-lease, --force-if-includes or a +refspec) rewrites a shared branch: push new commits instead';
    }
    if (opts.some((x) => EVERY_BRANCH_OPT.test(x))) return `git push ${opts.find((x) => EVERY_BRANCH_OPT.test(x))} writes every branch: push one branch by name, ${NAME_IT}`;
    if (words.length < 2) return `git push that names no branch (git's config picks one, maybe main): name it, ${NAME_IT}`;
    const head = words.slice(1).map((r) => destination(r, del)).find((d) => d === 'HEAD' || d === '@');
    if (head) return `git push to ${head} writes the current branch under its own name, maybe main: name the destination, e.g. git push origin HEAD:feat/my-card`;
    return null;
  };
  const gitScan = (text, both) => scanCommands(unbrace(spacedStaticAssign(text)), GIT, (w, i) => {
    const syn = dashedGitWords(w, i); // #7012
    if (syn) return gitHides(syn, 0, 1, role, command) ?? (syn[1] === 'push' ? pushRules(syn, 1) : null);
    if (/^git-[\w.-]+$/.test(cmdName(w[i]))) return null; // a dashed name that is not the program git runs
    const filled = filledGit(w, i); // #4815: a command the shell fills in, read as git
    const j = filled < 0 ? gitSub(w, i) : filled;
    if (filled >= 0 && filledPart(w[j] ?? '')) return both && !psForeachValue && isProgram(w, i) ? bothFilled(w[i], w[j]) : null;
    const why = gitHides(w, i, j, role, command) // #4638: aliases, push and commit plumbing, a read-only role's git ci
      ?? (w[j] === 'push' ? pushRules(w, j) : null);
    return why && filled >= 0 ? why + filledNote(w[i]) : why;
  }, runnerArg, gitOrFilled);
  // #6375: the body of a quoted heredoc that a script interpreter reads (python3 - <<'E', as #4949 places it) is that language's
  // text, which no shell fills in and no git runs when the script can start no process: `${a} ${b}` there is no program and
  // argument, `git PREPR` no alias. A script that can (os.system("$G $H")) hands such words to a shell: its body is read
  const git = gitScan(runsBody(String(command ?? '')), true);
  if (git) return git;
  // #5251: the same programs run by their own name or path (git-remote-https, /usr/lib/git-core/git-receive-pack, git-http-push.exe),
  // where a command starts
  // git's exec path asked for or named in a way the program scan cannot follow (execPathProgram)
  const built = execPathProgram(command);
  if (built) return `a program whose path is built from git's exec path (${built}) can be any helper or plumbing there and pushes past the role rules: run the program by its own name, ${PUSH_WHY}`;
  const programs = scanCommands(unbrace(command), GIT_PROGRAMS, (w, i) => {
    if (!isCommandWord(w, i)) return null;
    const name = cmdName(w[i]);
    const why = pushProgram(name.slice(4), w.slice(i + 1), role);
    return why ? `${name}: ${why}` : null;
  }, runnerArg, (_w, name, i) => /^git-[\w.-]+$/.test(name[i]));
  if (programs) return programs;
  const branch = protectedPush(command, ['main', 'master']);
  if (branch) return pushReason(branch);
  // #6635: an alias for git (every role: the branch rules hold the lead too), gh or az (every role but the lead)
  const aliased = scanCommands(unbrace(command), ALIAS_MAKERS, (w, i) => {
    if (w.names[i] === 'alias' && w.slice(i + 1).some((arg) => MESSAGE_ALIAS.test(arg))) return MESSAGE_SHADOW;
    const psAlias = psAliasWhy(w, w.names, i); // #7260
    if (psAlias) return psAlias;
    const target = aliasedProgram(w, w.names, i);
    if (!target || (target !== 'git' && target !== ALIAS_FILLED && target !== DRIVE_WRITE && can(role, 'merge'))) return null;
    if (target === DRIVE_WRITE) return `${w[i].slice(0, 30)} writes ${target}, which makes a name run git or gh past the role rules: run the program by its own name`;
    if (target === ALIAS_FILLED) return `${w[i].slice(0, 20)} makes an alias for ${target}, which can be git or gh run under another name past the role rules: write the alias's program out`;
    return `${w[i].slice(0, 20)} makes an alias for ${target}, which runs ${target} under another name past the role rules (they read ${target} by its name): run ${target} by its own name`;
  }, runnerArg, aliasMaker);
  if (aliased) return aliased;
  // #6972: a copy or link of git, gh or az under another name runs them past every rule above and below, which name the program
  // (read on the text with its brace groups too: unbrace drops {,2} and the name it makes)
  const programVars = programVariables(command);
  const rename = (w, i) => renamedProgram(w, i, programVars);
  let renamed = scanCommands(unbrace(command), RENAMERS, rename, runnerArg);
  // brace groups are written out only for a copy, link or move; any other command skips the pass
  if (!renamed && String(command ?? '').includes('{') && RENAMER_WORD.test(command)) {
    const exp = expandBraceWords(command);
    renamed = exp.closed ? scanCommands(exp.text, RENAMERS, rename, runnerArg) : RENAMED;
  }
  if (renamed) return renamed;
  // #7081: the same program copied by a reader and a write
  // (the line is tested for a write once, not by each reader: 20,000 cat commands read a 220 KB line 20,000 times)
  const copied = COPY_WRITE.test(command) ? scanCommands(unbrace(command), COPY_READERS, (w, i) => copiedByReader(w, i, programVars), runnerArg) : null;
  if (copied) return copied;
  if (MESSAGE_FUNCTION.test(command) && MESSAGE_FUNCTION.test(blankQuoted(stripMessages(command)))) return MESSAGE_SHADOW;
  return leadOnlyRules(command, role, shell, psForeachValue);
}
// The gh and az rules of a role that may not merge: only the lead merges, and a read-only seat changes nothing on GitHub.
// #7149: checkRole holds a typed command to them, and the text of each script it reads before a run too
function leadOnlyRules(command, role, shell, psForeachValue = false) {
  if (can(role, 'merge')) return null;
  const green = mergeGreenRun(command, psForeachValue); // #6681
  if (green) return green;
  const readOnly = readOnlySeat(role);
  // #4638: a brace group with no space in it outside quotes (gh's {owner}, {repo}, {branch}; ${OWNER}, ${env:X}) read
  // without its braces, or the braces end the segment and hide the rest of a gh api call (gh api
  // repos/{owner}/{repo}/pulls/5/merge -X PUT)
  const ghRule = (w, i) => {
    let j = pastOpts(w, i + 1, GH_OPT_ARG);
    const runs = ghRuns(w, i, j); // #4661 L2
    if (runs) return runs;
    if (w[j] === 'api') return ghApiWrites(w, j) ? GH_WRITES : null; // #4638
    if (w[j] === 'alias' && /^(?:set|import)$/.test(w[pastOpts(w, j + 1, GH_OPT_ARG)] ?? '')) return `gh alias ${w[pastOpts(w, j + 1, GH_OPT_ARG)]} renames a gh command past the merge rule: ${LEAD_MERGES}`;
    // #6928 (R2): a word the shell fills in where pr or merge stands, a PowerShell expression (gh pr ('mer'+'ge') 5, $('merge'),
    // @('merge')) or a $ or @ word, can be that word
    const filledAt = (k) => w.grouped?.has(k) || /^[$@]/.test(w[k] ?? '');
    const filledMerge = `gh ${w[j]} ...: a word the shell fills in stands where pr or merge goes, so this can be gh pr merge: write the words out, or ${LEAD_MERGES}`;
    if (filledAt(j)) {
      const k = pastOpts(w, j + 1, GH_OPT_ARG);
      if (w[k] === 'merge' || filledAt(k)) return filledMerge;
    } else if (w[j] === 'pr') {
      const k = pastOpts(w, j + 1, GH_OPT_ARG);
      if (filledAt(k)) return filledMerge;
      if (w[k] === 'merge') return `gh pr merge: ${LEAD_MERGES}`;
    }
    if (w[j] !== 'pr') return readOnly ? ghChanges(w, i, j, role) : null; // #6638
    const gh0 = j; // ghChanges reads the command word, not the pr verb the lines below move j to
    j = pastOpts(w, j + 1, GH_OPT_ARG);
    if (w[j] === 'merge') return `gh pr merge: ${LEAD_MERGES}`;
    if (filledAt(j)) return filledMerge; // #6928
    // #6656: a word the shell fills in (gh pr $X 5, gh pr @a) or none of gh pr's own can be merge when it runs
    if (w[j] !== undefined && !GH_PR_COMMANDS.has(w[j]) && ghMayRun(w, i)) {
      return `gh pr ${w[j]}: ${filledPart(w[j]) || w[j].startsWith('@') ? 'a subcommand the shell fills in' : 'not a gh pr subcommand'}, which can be merge when it runs: name the subcommand, and ${LEAD_MERGES}`;
    }
    return readOnly ? ghChanges(w, i, gh0, role) : null; // #6638
  };
  const unticked = psUnticked(String(command ?? ''), shell); // #6655: a second reading, which only adds refusals
  const gh = scanCommands(unbrace(command), GH, ghRule, runnerArg) ?? (unticked === null ? null : scanCommands(unbrace(unticked), GH, ghRule, runnerArg));
  if (gh) return gh;
  const azRule = (w, i) => {
    let j = pastOpts(w, i + 1, AZ_OPT_ARG);
    if (w[j] === 'devops' && w[pastOpts(w, j + 1, AZ_OPT_ARG)] === 'invoke') return azInvoke(w.slice(j + 1), w.grouped, j + 1); // #6720
    if (w[j] !== 'repos') return null;
    j = pastOpts(w, j + 1, AZ_OPT_ARG);
    if (w[j] !== 'pr') return null;
    j = pastOpts(w, j + 1, AZ_OPT_ARG);
    if (w[j] !== 'update' && w[j] !== 'create') return null;
    // #6928: a PowerShell expression argument (--status ('comp'+'leted')) can be any of them: the shell fills it in, and so is a word
    // with a filled part (comp$x, "comp$('leted')", a backtick), unless it is the value of an option that cannot merge
    // a word starting with @ is a PowerShell splat (@a: its items are words of their own) wherever it stands (R2 round 3)
    const filled = (x, k) => w.grouped?.has(k) || x[0] === '@' || (/[$\x60]/.test(x) && !AZ_FREE_VALUE.test(w[k - 1]) && !AZ_FREE_VALUE_SET.test(x));
    return w.slice(j + 1).some((x, k) => MERGES_PR(x) || filled(x, j + 1 + k))
      ? `az repos pr ${w[j]} with complete, auto-complete or bypass-policy merges the pull request (or an argument the shell fills in that can be one): ${LEAD_MERGES}` : null;
  };
  // #6678: az is read again the same way, without PowerShell's backticks
  return scanCommands(command, AZ, azRule, runnerArg) ?? (unticked === null ? null : scanCommands(unticked, AZ, azRule, runnerArg));
}

const ASK = `interactive ask-user tools (AskUserQuestion and the like) are disabled here: they stop this session until Ahmed answers, and he is often away.
Ask on Agents Board instead, then KEEP WORKING on something else:

  cb ask <project> "<question>" -o "<Label>=<why / tradeoff>" -o "<Label (Recommended)>=<why>" [-c "<context, markdown>"] [--multi]

- Give the same options and explanations you would have put in the ask tool. Options are required;
  --free (no options) only for a fact: a URL, a name, a number.
- Add --blocking -t <task id> only if that task truly cannot continue; it parks the task in Blocked.
- The answer arrives in this session by itself (cb relay); without a relay, check with \`cb pending\`. More: cb help ask`;

// #4737: the command with split or built spellings of git, gh and az read out, judged beside the command as written (never
// instead of it: which shell runs it is not known here, so this reading can only add a block). In order: $'...' decoded
// ($'g\x69t'); $(echo g) and its backtick form read as the word; {gi,} as gi; the name's letters joined across what a
// shell can drop between them (a backtick, ^, "", '', a backslash, $(), $(true), ${x}, $@, $*, $!, $1); and $x where the
// same command sets x to one of the names. A name built any other way (from two variables, a file, a decoder) is not
// read: server-side branch protection is the fence for those.
const ANSI_C = /\$'((?:\\.|[^'\\])*)'/g;
const ANSI_ESCAPE = new RegExp(String.raw`${ANSI_NUMBER.source}|\\([\s\S])`, 'g');
const ANSI_NAMED = { n: '\n', t: '\t', r: '\r' };
const ansiText = (body) => body.replace(ANSI_ESCAPE, (all, x, u, long, oct, ch) => (ch !== undefined ? ANSI_NAMED[ch] ?? ch
  : ansiChar(all, x, u, long, oct)));
const requote = (s) => (s.includes("'") ? `"${s.replace(/["\\$`]/g, '\\$&')}"` : `'${s}'`);
// every run of blanks below is bounded: two open-ended ones side by side were quadratic (30 s on 200 KB, past the hook's
// timeout, and a timed-out hook allows; PR 135 review)
const PRINTS = String.raw`(?:-[neE]{1,3}|--|'%[sb](?:\\n)?'|"%[sb](?:\\n)?"|%[sb])`; // echo's options, printf's format
const SAYS = String.raw`(?:echo|printf)(?:[ \t]{1,4}${PRINTS}){0,3}[ \t]{1,4}`;
// (a word that starts with - is an option, echo -n, which prints nothing: not a name)
const ECHOED = new RegExp(String.raw`\$\([ \t]{0,4}${SAYS}(["']?)(?!-)([\w.-]+)\1[ \t]{0,4}\)|\`${SAYS}(["']?)(?!-)([\w.-]+)\3\``, 'g');
const EMPTY_BRACE = /\{([a-z]{1,3}),\}/gi;
// what a shell leaves out of a word: a command that prints nothing, and an expansion with nothing in it, quoted or not
const NOTHING = String.raw`(?:(?:echo|printf)[ \t]{1,4}(?:""|'')|true|false|echo|:)`;
const EMPTY = String.raw`(?:\$\([ \t]{0,4}(?:${NOTHING}[ \t]{0,4})?\)|\$\{(?:\w+|[@*])(?::?[-=+])?\}|\$[@*!1-9])`;
const EMPTIES = new RegExp(EMPTY, 'g');
const GAP = String.raw`(?:\`[ \t]{0,4}${NOTHING}[ \t]{0,4}\`|\`|\^|"${EMPTY}{1,4}"|\$?""|\$?''|\\|${EMPTY})`;
// no gap holds a name's first letter except inside ${...}, where a word character or { is before it: so a match never
// starts inside another's gaps, and the unbounded * stays linear
// (cmd drops a caret before the first letter too: ^g^i^t)
const SPLIT_NAME = new RegExp(String.raw`(?<![\w{$])\^?(?:g${GAP}*i${GAP}*t|g${GAP}*h|a${GAP}*z)(?!\w)`, 'gi');
const GAPS = new RegExp(GAP, 'g');
// #5132: a seat variable's name (CB_ROLE ...) split the same ways, and by quotes around any letter ('C'B_ROLE): one gap per
// alternative with no overlap (a quote is one gap, never also half of an empty pair), so a failed match cannot backtrack
// into many ways. A match starts at its first letter only: linear
// Any substitution glued in is a gap, whatever it holds (it may print nothing, or a letter): the name is read without it, judged
// beside the command as written. Bounded, each alternative opens with a different character: no way to backtrack into many
// (A glued substitution is dropped by dropGlued first; here only the single characters a shell or PowerShell drops: a backtick, a
// caret, a backslash, a quote, the $ of $"...". One character each, none of them two ways: nothing to backtrack into.)
const SEAT_GAP = String.raw`(?:\x60|\^|\\|\$(?=[\x22\x27])|[\x22\x27])`;
const SEAT_NAMES = ['CB_ROLE', 'CB_AGENT', 'CB_CAPS', 'CB_OPENCODE2_ACTIVE'];
// Only where the shell takes the word as an argument (export, declare, env, unset ...): C""B_ROLE=x at the start of a command is not
// an assignment in bash (the name must be unquoted), so it stays as it is
const SEAT_SPLIT = new RegExp(String.raw`(?<=(?<![\w.-])(?:export|declare|typeset|local|readonly|unset|env|set|setx|printenv)(?![\w.-])[^;&|\n]{0,200})(?<![\w{$])(?:${SEAT_NAMES.map((n) => [...n].join(SEAT_GAP + '*')).join('|')})(?!\w)`, 'gi');
const SEAT_GAPS = new RegExp(SEAT_GAP, 'g');
// Any substitution or parameter glued into a word (r`true`m, r$(true $(true))m, r"$(true)"m, r${x}m, r$1m) is unknown: whatever it
// prints is part of the word. The word is read without it, judged beside the command as written, so it can only add a block.
// One left-to-right pass: backticks pair as bash pairs them, $( and ${ close where the parentheses and braces balance (a quote
// inside a body hides its brackets), and a substitution glued is one with a word character, $ or a backtick on each side
// (or another removed one beside it). Each closing is found once, from a stack: linear
const GLUE_EDGE = /[\w.-]/;
const GLUE_SPECIAL = /[0-9@*!#?$-]/;
function substitutionEnds(text) {
  const closeParen = new Map(), closeBrace = new Map(), parens = [], braces = [];
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (parens.length > 0 && (c === '"' || c === "'") && text[i - 1] !== '\\') {
      quote = quote === '' ? c : quote === c ? '' : quote;
      continue;
    }
    if (quote !== '') continue;
    if (c === '(') parens.push(text[i - 1] === '$' ? i - 1 : i);
    else if (c === ')') {
      const open = parens.pop();
      if (open !== undefined) closeParen.set(open, i + 1);
    } else if (c === '{' && text[i - 1] === '$') braces.push(i - 1);
    else if (c === '}') {
      const open = braces.pop();
      if (open !== undefined) closeBrace.set(open, i + 1);
    }
  }
  return { closeParen, closeBrace };
}
// What bash reads literally is not read for substitutions: single-quoted text, and a character after a backslash (also inside
// double quotes and backticks). The same text with those characters replaced, one for one, so every position still lines up. Quotes
// nest as bash nests them: in a double-quoted string and in a $( ) or backtick body a quote opens its own. One pass over a stack
// A single-quoted string that a shell runs (after -c, -Command, /c, eval, -exec ...) is code, not text: it is left as it is.
class Refusal extends Error {}
const GLUE_MASK = '\x01';
const GLUE_CODE_FLAG = /(?:^|\s)(?:-[A-Za-z]*c|-command|--command|eval|-exec|-execdir|-ok|-okdir|\/[ck])\s*$/i;
// A PowerShell command (ps) has no backslash escape, and its backtick escapes the next character instead of starting a
// substitution. No here-document body is masked: the guard reads every body as code (a body with reveal-shaped text is refused even
// when it only writes a file: the accepted false block, #5132 round ten)
function maskLiteral(text, ps = false) {
  if (!/['\\`]/.test(text)) return text;
  const out = text.split(''), stack = ['c'];
  for (let i = 0; i < text.length; i++) {
    if (out[i] === GLUE_MASK) continue;
    const c = text[i], top = stack[stack.length - 1];
    if (top === 's' || top === 'k') {
      if (c === "'") stack.pop();
      else if (top === 's') out[i] = GLUE_MASK;
      continue;
    }
    if (c === (ps ? '`' : '\\')) {
      out[i] = GLUE_MASK;
      if (i + 1 < text.length) out[i + 1] = GLUE_MASK;
      i++;
      continue;
    }
    if (top === 'd') {
      if (c === '"') stack.pop();
      else if (c === '$' && text[i + 1] === '(') {
        stack.push('(');
        i++;
      } else if (c === '`') stack.push('`');
      continue;
    }
    if (c === "'") stack.push(GLUE_CODE_FLAG.test(text.slice(Math.max(0, i - 24), i)) ? 'k' : 's');
    else if (c === '"') stack.push('d');
    else if (c === '(') stack.push('(');
    else if (c === ')' && top === '(') stack.pop();
    else if (c === '`') {
      if (top === '`') stack.pop();
      else stack.push('`');
    }
  }
  return out.join('');
}
// Where a body holds what the scan below does not model exactly (a backslash, case, #, a here-document, a ${ } or a nested
// substitution in a ${ }, a quote or backslash in a ${ }, a body that does not close, or one over 2000 characters), the closer is
// not hunted for: the word before the opener, unquoted and with the pieces before any substitution taken out just before it
// joined on, is looked up among the names the guard fences, and one that is a name or the start of one is refused (the
// substitution may print the rest). Each opener reads at most a name's length back, so the lookup is linear
const GLUE_NAME_WORDS = [...new Set([...FENCE_WORDS, ...ADDED_WORDS, ...PLAIN_WORDS, 'git', 'gh', 'az', 'env', 'export', 'declare', 'typeset', 'readonly',
  'local', 'unset', 'setx', 'taskkill', 'kill', 'sudo', 'bash', 'sh', 'cb_role', 'cb_agent', 'cb_caps', 'cb_opencode2_active'].map((w) => w.toLowerCase()))];
const GLUE_PREFIXES = new Set();
let GLUE_MAX = 0;
for (const name of GLUE_NAME_WORDS) {
  GLUE_MAX = Math.max(GLUE_MAX, name.length);
  for (let k = 1; k <= name.length; k++) GLUE_PREFIXES.add(name.slice(0, k));
}
const GLUE_TAIL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd', 'wsl', 'gh', 'git', 'az']);
const GLUE_UNMODELLED_PAREN = /[\\#]|<<|\$\{|(?<![\w-])case(?![\w-])/;
const GLUE_NAME_BUILT = 'a command or variable name built with a substitution the guard cannot read exactly: write the name out';
const PARAMETER = /\$(?:\{|[A-Za-z_]\w*|[0-9@*?#!$-])/g;
const PS_PARAMETER = /\$(?:\{|(?:[A-Za-z_]\w*:)?(?:\w+|[?^$]))/g;
const PARAM_HINT = /\$[\w{@*?#!$^\\`-]/;
const PARAM_MARK = '\x07';
const PARAM_NAMES = new Set(['parameter-built']);
const PARAM_NEIGHBOR = /[\w.$`-]/;
const METHOD_AFTER = /\.(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*\(/y;
const START_VALUES = ['argumentlist', 'args', 'credential', 'environment', 'redirectstandarderror', 'redirectstandardinput',
  'redirectstandardoutput', 'verb', 'windowstyle', 'workingdirectory', 'erroraction', 'errorvariable', 'outvariable'];
const START_SWITCHES = ['loaduserprofile', 'nonewwindow', 'passthru', 'usenewenvironment', 'wait', 'whatif', 'confirm', 'verbose', 'debug'];
const builtPsFile = (word = '') => {
  const file = word.replace(/["']/g, '').split(/[\\/]/).at(-1);
  return file.includes(PARAM_MARK) && file !== PARAM_MARK;
};
function psLauncherBuildsFile(raw, i) {
  const name = cmdName(raw[i]);
  if (name === 'cmd') {
    const at = raw.findIndex((w, j) => j > i && /^\/{1,2}[ck]$/i.test(w));
    if (at < 0 || !raw[at + 1]) return false;
    const command = unquote(raw[at + 1]);
    return builtPsFile(command.match(WORD)?.[0]) || (/^[^\s]*[\\/]/.test(command) && builtPsFile(command));
  }
  if (!['start-process', 'saps', 'start'].includes(name)) return false;
  let positional, unknown = false;
  for (let j = i + 1; j < raw.length; j++) {
    const opt = /^-([^:]+)(?::(.*))?$/.exec(raw[j]);
    if (!opt) { positional ??= raw[j]; continue; }
    const flag = opt[1].toLowerCase();
    if ('filepath'.startsWith(flag) || flag === 'pspath') return builtPsFile(opt[2] || raw[j + 1]);
    if (START_VALUES.some((p) => p.startsWith(flag))) {
      if (!opt[2]) j++;
    } else if (!START_SWITCHES.some((p) => p.startsWith(flag))) unknown = true;
  }
  return builtPsFile(positional) || (unknown && raw.slice(i + 1).some(builtPsFile));
}
function parameterBuildsCommand(source, ps = false) {
  // Recognize a quoted redirect filename while its variable still has its original spelling.
  const text = dotTargets(source);
  const read = maskLiteral(ps ? text : dataBodyBlanked(text), ps);
  const closeBrace = read.includes('${') ? substitutionEnds(read).closeBrace : null;
  let marked = '', from = 0;
  for (const m of read.matchAll(ps ? PS_PARAMETER : PARAMETER)) {
    if (m.index < from) continue;
    const end = m[0] === '${' ? closeBrace.get(m.index) : m.index + m[0].length;
    if (end === undefined) continue;
    let left = m.index - 1, right = end;
    while (text[left] === '"' || text[left] === "'") left--;
    while (text[right] === '"' || text[right] === "'") right++;
    // A standalone argument or directory component leaves the basename unchanged.
    const prefix = PARAM_NEIGHBOR.test(text[left] ?? '') || left + 1 === from && from > 0;
    if (!prefix && !PARAM_NEIGHBOR.test(text[right] ?? '')) continue;
    if (!prefix && text[right] === '.' && m[0] !== '${') {
      METHOD_AFTER.lastIndex = right;
      if (/^\$(?:_|psitem)$/i.test(m[0]) || METHOD_AFTER.test(text)) continue;
    }
    marked += text.slice(from, m.index) + PARAM_MARK;
    from = end;
  }
  if (!from) return false;
  marked += text.slice(from);
  if (ps) {
    for (const part of marked.matchAll(SEGMENT)) {
      const raw = part[0].match(WORD) ?? [];
      const dot = raw[0] === '.', word = raw[dot ? 1 : 0];
      if (!word) continue;
      const called = dot || (marked[part.index - 1] === '&' && marked[part.index - 2] !== '&');
      if (called && builtPsFile(word)) return true;
      // PowerShell looks up a bare command name literally. Its launcher arguments expand.
      if (!called && /^["'$@[(\x07]/.test(word)) continue;
      if (psLauncherBuildsFile(raw, dot ? 1 : 0)) return true;
    }
    return false;
  }
  // Keep the expansion in its shell word while the shared scanner locates the program.
  return scanCommands(marked, PARAM_NAMES, () => true, runnerArg, (w, _names, i) => {
    const word = w[i];
    if (!word.includes(PARAM_MARK) || ASSIGNMENT.test(word)) return false;
    const name = word.slice(word.lastIndexOf('/') + 1);
    return name.includes(PARAM_MARK) && name !== PARAM_MARK && isProgram(w, i);
  });
}
// the word before the opener at `at`: word characters, with quotes and backslashes taken out, across what was removed just before
// (ranges maps the end of a removed substitution to its start)
function glueWordBefore(text, at, ranges) {
  let word = '', j = at;
  for (let steps = 0; j > 0 && word.length <= GLUE_MAX && steps < 4 * GLUE_MAX; steps++) {
    const c = text[j - 1];
    if (GLUE_EDGE.test(c)) {
      word = c + word;
      j--;
    } else if (c === '"' || c === "'" || c === '\\') j--;
    else if (ranges.has(j)) j = ranges.get(j);
    else break;
  }
  return word;
}
function dropGlued(text, ps = false) {
  if (!/[$`]/.test(text)) return text;
  // #7006: a data heredoc's body (bash expands nothing in it, and no command runs it) is blanked in what is scanned,
  // at its own length so the offsets still match text: a JS template's ${T} there is no name the shell builds.
  // A cat or tee with no file is not data (ruling B): that body stays read
  const read = maskLiteral(ps ? text : dataBodyBlanked(text), ps), { closeParen, closeBrace } = substitutionEnds(read);
  let out = '', last = 0, removedTo = -1;
  const ranges = new Map();
  for (let i = 0; i < read.length;) {
    const c = read[i], d = read[i + 1];
    let end = -1, exact = true;
    if (c === '`') {
      const j = read.indexOf('`', i + 1);
      // no closing backtick: bash would not parse it, and PowerShell reads it as an escape: nothing to read
      if (j < 0) {
        i++;
        continue;
      }
      if (j > 0) end = j + 1;
      exact = j > 0 && j - i <= 2000 && !text.slice(i + 1, j).includes('\\');
    } else if (c === '$') {
      if (d === '(') {
        end = closeParen.get(i) ?? -1;
        exact = end > 0 && end - i <= 2000 && !GLUE_UNMODELLED_PAREN.test(text.slice(i + 2, end - 1));
      } else if (d === '{') {
        end = closeBrace.get(i) ?? -1;
        exact = end > 0 && end - i <= 2000 && !/["'\\`]|\$\(/.test(text.slice(i + 2, end - 1));
      } else if (d !== undefined && GLUE_SPECIAL.test(d)) end = i + 2;
    }
    if (!exact) {
      const word = glueWordBefore(text, i, ranges);
      if (word !== '' && word.length <= GLUE_MAX && GLUE_PREFIXES.has(word.toLowerCase())) throw new Refusal(GLUE_NAME_BUILT);
    }
    if (end < 0 || !exact) {
      i++;
      continue;
    }
    // one in double quotes of its own, "$(true)", is taken with them
    let from = i, to = end;
    if (text[i - 1] === '"' && text[end] === '"' && i - 1 >= last) {
      from = i - 1;
      to = end + 1;
    }
    const before = text[from - 1], after = text[to];
    const left = from === removedTo || (before !== undefined && GLUE_EDGE.test(before));
    const right = after !== undefined && (GLUE_EDGE.test(after) || after === '$' || after === '`');
    // #7184: one glued to the end of a shell's or a guarded tool's name (bash"$(true)", gh$(x)) is read as printing nothing too:
    // then that program runs with the words after it
    const tail = left && !right && GLUE_TAIL_NAMES.has(glueWordBefore(text, from, ranges).toLowerCase());
    if ((left && right) || tail) {
      out += text.slice(last, from);
      last = to;
      removedTo = to;
      ranges.set(to, from);
    }
    i = end;
  }
  return out + text.slice(last);
}
const seatSplit = (text) => text.replace(SEAT_SPLIT, (m) => m.replace(SEAT_GAPS, ''));
const NAME_SET = /(?<![\w$-])\$?([a-z_]\w*)[ \t]*=[ \t]*(["']?)(git|gh|az)\2(?![\w=./\\-])/gi;
const VAR_USE = /\$(?:\{(\w+)\}|(\w+))/g;
// #4828: $x = git rev-parse main (PowerShell; no shell reads it as a string) runs git and $x takes the output, so it
// does not hold the name: a $ target, no quotes, and more words in the same statement. The call itself is still judged,
// and one glued to the = ($x =git push) is set apart so that it is
const MORE_WORDS = /^[ \t]{1,64}[^\s;&|#)}<>]/;
const takesOutput = (match, quote, text, end) => match.startsWith('$') && !quote && MORE_WORDS.test(text.slice(end, end + 65));
// #5165: set -- W1 W2 ... makes those words the positional ones; a later "$@", $@, "$*", $* or $N (quoted or not, braced or
// not) stands for them: set -- rm "$1"; "$@" -rf X runs rm. Read in one pass, each stretch with the words of the last set before
// it; the result is judged beside the command as written, so it can only add a block
const SET_WORDS = /(?<![\w-])set[ \t]+--(?![\w-])([^;&|\n]*)/g;
const POSITIONAL = /\x22\$(?:([@*])|(\d)|\{(\d)\}|\{([@*])\})\x22|\$(?:([@*])|(\d)|\{(\d)\}|\{([@*])\})/g;
const SET_PIECES = /(?:[^\s"']|"[^"]*"|'[^']*')+/g;
// What a set -- can expand to is capped: the text read out may be 8 times the command and 4000 characters over, and past it the command
// is refused (set -- "$@" "$@" repeated doubles the list each time; many segments naming a long list multiply it)
function spliceSet(text) {
  if (!text.includes('--') || !/set[ \t]+--/.test(text)) return text;
  let out = '', last = 0, words = null, room = 8 * text.length + 4000;
  const apply = (chunk) => (words === null ? chunk : chunk.replace(POSITIONAL, (all, ...g) => {
    const all_ = g[0] ?? g[3] ?? g[4] ?? g[7], digit = g[1] ?? g[2] ?? g[5] ?? g[6];
    const put = all_ !== undefined ? words.join(' ') : digit === '0' ? all : words[Number(digit) - 1] ?? '';
    room -= put.length;
    if (room < 0) throw new Error('set -- words that expand past what the guard reads (8 times the command): split the command, or name the words');
    return put;
  }));
  for (const m of text.matchAll(SET_WORDS)) {
    const head = m[0].length - m[1].length, given = apply(m[1]);
    out += apply(text.slice(last, m.index)) + m[0].slice(0, head) + given;
    words = given.trim().match(SET_PIECES) ?? [];
    last = m.index + m[0].length;
  }
  return out + apply(text.slice(last));
}
export function revealed(command, shell) {
  // PowerShell rules only where the hook says it is PowerShell: a cmdlet name anywhere in a bash command (echo gci, # sls) must not
  // switch the reading and make a bash backtick an escape
  const powershell = shell === 'powershell';
  const read = command.replace(ANSI_C, (_all, body) => requote(ansiText(body)))
    .replace(ECHOED, (_all, _q, a, _p, b) => a ?? b)
    .replace(EMPTY_BRACE, '$1')
    .replace(SPLIT_NAME, (m) => m.replace(GAPS, ''))
    .replace(/\$(?=(["'])(?:git|gh|az)\1)/gi, ''); // $"git" is git: the dollar goes with the locale quote
  // a seat variable's name split as PowerShell reads it (a lone backtick) and, once the glued substitutions are out, as bash does
  const text = seatSplit(dropGlued(seatSplit(read), powershell));
  const set = new Map();
  const spaced = text.replace(NAME_SET, (all, name, quote, tool, at, whole) => {
    if (!takesOutput(all, quote, whole, at + all.length)) {
      set.set(name, tool);
      return all;
    }
    const head = all.slice(0, -tool.length);
    return /[ \t]$/.test(head) ? all : `${head} ${tool}`;
  });
  return set.size ? spaced.replace(VAR_USE, (all, a, b) => set.get(a ?? b) ?? all) : spaced;
}

// #5114: a shell takes quotes, backslashes (bash), backticks (PowerShell) and carets (cmd) out of a command word, so
// r""m, \rm and "r"m run rm. This reading writes the words that stand where a command may as bare names, judged beside
// the command as written (never instead of it), so it can only add a block. A command may stand first in a segment,
// after assignments, a keyword or a launcher (then any later word too, unless wholly quoted, which is how an argument's
// text is written), as a shell's -c or /c string, after eval or iex, and after find's -exec. A quoted argument anywhere
// else stays as written. One pass: each token once, and a quoted assignment value is read to its first quote or \
const COMMAND_TOKEN = /[;&|\n(){}]|[A-Za-z_]\w*\+?=(?:"[^"\\\n]*"|'[^'\\\n]*')[^\s;&|(){}]*|[^\s;&|(){}]+/g;
const SPLITTERS = /["'\\^\x60]/;
const QUOTED_PIECE = /\$?\x22([\w.-]*)\x22|\$?\x27([\w.-]*)\x27/g; // $"..." quotes too, as bash reads it
// a backtick or caret only inside a word: a leading backtick opens a substitution in bash
const ESCAPE_MARK = /(?:\\|(?<=[\w.\x22\x27-])[\x60^])(?=[\w-])/g;
const FLAG_MARKS = /[\x22\x27\\$]/g; // a shell's -c flag may be split too
// a name, or a path to one, perhaps with the quote that opens or closes a command string
const BARE_NAME = /^[\x22\x27]?(?:[\w.:~\\/-]*[\\/])?[A-Za-z_][\w.-]*[\x22\x27]?$/;
const WHOLLY_QUOTED = /^(?:\x22[^\x22]*\x22|\x27[^\x27]*\x27)$/;
const SHELL_STRING_FLAG = /^(?:-[a-z]*c|-co(?:m(?:m(?:a(?:nd?)?)?)?)?|\/\/?[ck])$/i;
const TAKES_COMMAND = /^(?:eval|iex|invoke-expression|-(?:exec|execdir|ok|okdir))$/i;
// a backtick that opens a substitution, bare, after an assignment or inside double quotes: a command stands after it
const SUBSTITUTION_OPEN = /^(?:[A-Za-z_]\w*\+?=)?\x22?\x60/;
// PowerShell calls a method on a quoted string, 'a'.Replace( or ('a').Replace(: an expression, which bash cannot parse
const QUOTED_MEMBER = /^(?:\x22[^\x22]*\x22|\x27[^\x27]*\x27)(\.\w+)?$/;
const MEMBER_AFTER = /[ \t]{0,4}\)\.\w+\(/y;
function memberCall(token, text, end) {
  const quoted = QUOTED_MEMBER.exec(token);
  if (!quoted) return false;
  if (quoted[1]) return text.charAt(end) === '(';
  MEMBER_AFTER.lastIndex = end;
  return MEMBER_AFTER.test(text);
}
function bareWord(word) {
  if (!SPLITTERS.test(word)) return word;
  let bare = word.replace(QUOTED_PIECE, '$1$2');
  if (!/[/:]|^\./.test(bare)) bare = bare.replace(ESCAPE_MARK, ''); // a path keeps its backslashes
  return BARE_NAME.test(bare) ? bare : word;
}
// words, when given, takes each word where a command may stand, as typed and as read
export function bareCommands(text, words = null) {
  if (!words && !SPLITTERS.test(text)) return text;
  // A standalone literal note has no command words in its body. Unquoting a body line can manufacture an early terminator.
  if (!words && bashOnly && text.includes('<<')) {
    const nl = text.indexOf('\n');
    const note = nl >= 0 && NOTE_HEADER.exec(text.slice(0, nl));
    if (note && stripMessages(text).trimEnd() === note[0] + '\n' + note[3].replace(/['"\\]/g, '')) return text;
  }
  let start = true, launched = false, shell = false, runs = false;
  return text.replace(COMMAND_TOKEN, (token, at) => {
    if (token.length === 1 && ';&|\n(){}'.includes(token)) {
      // a path glued to a ) or } goes on the same word ($(pwd)\x), so no command starts there
      start = !((token === ')' || token === '}') && /^[\\/]/.test(text.charAt(at + 1)));
      launched = shell = runs = false;
      return token;
    }
    const open = SUBSTITUTION_OPEN.exec(token)?.[0] ?? '';
    const here = start || runs || open !== '';
    const reads = (here || (launched && !WHOLLY_QUOTED.test(token))) && !memberCall(token, text, at + token.length);
    const bare = reads ? open + bareWord(token.slice(open.length)) : token;
    if (reads) words?.push({ typed: token, bare });
    const name = cmdName(bare.slice(open.length));
    if (here) {
      const launches = token === '!' || LAUNCHERS.has(name) || SHELL_KEYWORD.has(name);
      launched ||= launches;
      start = launches || ASSIGNMENT.test(token) || (launched && token.startsWith('-'));
    }
    shell ||= POSIX_SHELLS.has(name) || RUNS_REST_SHELL.has(name) || name === 'su';
    runs = TAKES_COMMAND.test(name) || TAKES_COMMAND.test(bare) || (shell && SHELL_STRING_FLAG.test(bare.replace(FLAG_MARKS, '')));
    return bare;
  });
}

// PR 308 second review: a command string is unquoted as the shell that gets it does, a level at a time, and read as
// bare commands there. Which shell runs the tool's own line is not known, so that line is read as bash's and as
// PowerShell's. A string is judged on its own only where a command word in it, read bare, is not the word typed in the
// string with just its outer quotes off, so a command with plain quoting gets no further reading. Each level reads
// disjoint pieces of the one above, at most 8 deep: linear
const BASH_WORDS = /[;&|\n(){}<>\x60]|(?:\$\x27(?:\\[\s\S]|[^\x27\\])*\x27?|\x22(?:\\[\s\S]|[^\x22\\])*\x22?|\x27[^\x27]*\x27?|\\[\s\S]|[^\s;&|(){}<>\x22\x27\\\x60])+/g;
const PS_WORDS = /[;&|\n(){}<>]|(?:\x22(?:\x60[\s\S]|\x22\x22|[^\x22\x60])*\x22?|\x27(?:\x27\x27|[^\x27])*\x27?|\x60[\s\S]|[^\s;&|(){}<>\x22\x27\x60])+/g;
const SEPARATOR_TOKEN = /^[;&|\n(){}<>\x60]$/;
const BASH_PIECE = /\$\x27((?:\\[\s\S]|[^\x27\\])*)\x27?|\$?\x22((?:\\[\s\S]|[^\x22\\])*)\x22?|\x27([^\x27]*)\x27?|\\([\s\S])/g;
const PS_PIECE = /\x22((?:\x60[\s\S]|\x22\x22|[^\x22\x60])*)\x22?|\x27((?:\x27\x27|[^\x27])*)\x27?|\x60([\s\S])/g;
const bashValue = (w) => w.replace(BASH_PIECE, (_m, ansi, double, single, escaped) => ansi?.replace(/\\([\\\x27])/g, '$1')
  ?? double?.replace(/\\([\\\x22$\x60])|\\\n/g, '$1') ?? single ?? (escaped === '\n' ? '' : escaped));
const psValue = (w) => w.replace(PS_PIECE, (_m, double, single, escaped) => double?.replace(/\x60([\s\S])|\x22(\x22)/g, '$1$2')
  ?? single?.replaceAll('\x27\x27', '\x27') ?? escaped);
const outerOff = (w) => w.replace(/^\$?([\x22\x27])([\s\S]*)\1$/, '$2');
const QUOTE_ESCAPED_ABOVE = /(?<!\\)\\+([\x22\x27])/g;
const TAKES_REST = new Set(['eval', 'iex', 'invoke-expression', 'cmd', 'pwsh', 'powershell']);
const POWERSHELL_STRING = new Set(['iex', 'invoke-expression', 'pwsh', 'powershell']);
const SHELL_STRING_WORD = /^(?:-[A-Za-z]*c[A-Za-z]*|--command)$/;
const SHELL_VALUE_OPTION = /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/;
const MAX_REST_TAKERS = 4;
const MAX_SPLIT_STRINGS = 256; // more than any real command: each one is judged by every rule
const TOO_MANY_STRINGS = `more than ${MAX_SPLIT_STRINGS} command strings with their own quoting: split the command`;
// PR 308 final check: the words after a shell's -c string are its $0, $1 ..., and run where the string names them. A
// string that moves those words (shift, set --) or takes part of one cannot have them put in place
const NAMES_WORDS = /\$(?:[@*\d]|\{!?(?:[@*]|\d))/;
const NAMED_WORD = /\x22\$(?:([@*\d])|\{([@*]|\d+)\})\x22|\$\{([@*]|\d+)\}|\$([@*\d])/g;
// #5132: a word taken into a variable, an array, a loop or a read goes on under another name, so the string cannot have the
// words put in place either: a=$1, export a=$1, a=("$@"), printf -v a "$1", read a <<< "$1", for a; do, for a in "$@"
const MOVES_WORDS = /\$\{!|\$\{(?:[@*]|\d+)(?![@*\d}])|(?<![\w-])(?:shift|set[ \t]+--|mapfile|readarray|getopts|read|printf[ \t]+-v)(?![\w-])|=[^;&|\n]{0,300}?\$[@*\d{]|(?<![\w-])(?:for|select)[ \t]+[\w]{1,64}[ \t]{0,4}(?:;|do(?![\w-])|in[ \t][^;\n]{0,400}\$[@*\d{])|<<<[ \t]{0,4}[\x22\x27]?\$[@*\d{]/;
const UNPLACED_WORDS = 'a split command word in a -c string whose later words the guard cannot put in place: write the command in the string';
// In program position, a quoted substitution passes the printer's output to the interpreter.
const PRINTED_PROGRAM = /(\$\(|\x60)[ \t]*(echo|printf)(?=[ \t])/g;
const PRINT_END = /[ \t]*([)\x60])/y;
const LITERAL_PRINT_WORD = /[ \t]+('[^']*'|"[^"$\\\x60]*"|[^\s'"$\\\x60();|&<>*?\[\]{}~#]+)/y;
function printerOutput(name, args, size) {
  let output;
  if (name === 'printf') {
    const format = handedOn(args[0] ?? '');
    if (format.startsWith('-') || format.replace(/%%|%s/g, '').includes('%') || /\\(?![ntr\\])/.test(format)) throw new Refusal(FED_UNREADABLE);
    output = printfOutput(args, 4 * size + 1000, true);
    if (output === null) throw new Refusal(FED_UNREADABLE);
  } else {
    const values = args.map(handedOn);
    if (values[0] === '-n') values.shift();
    if (/^-[neE]+$/.test(values[0]) || values.some(word => word.includes('\\'))) throw new Refusal(FED_UNREADABLE);
    output = values.join(' ');
  }
  let end = output.length;
  while (end && output[end - 1] === '\n') end--;
  return output.slice(0, end);
}
function printedProgram(code) {
  const chunks = [];
  let end = 0;
  PRINTED_PROGRAM.lastIndex = 0;
  for (let head; (head = PRINTED_PROGRAM.exec(code));) {
    const args = [];
    LITERAL_PRINT_WORD.lastIndex = PRINTED_PROGRAM.lastIndex;
    let at = LITERAL_PRINT_WORD.lastIndex;
    for (let word; (word = LITERAL_PRINT_WORD.exec(code));) {
      args.push(word[1]);
      at = LITERAL_PRINT_WORD.lastIndex;
    }
    PRINT_END.lastIndex = at;
    if (PRINT_END.exec(code)?.[1] !== (head[1] === '$(' ? ')' : '`')) throw new Refusal(FED_UNREADABLE);
    chunks.push(code.slice(end, head.index), printerOutput(head[2], args, at - head.index));
    end = PRINTED_PROGRAM.lastIndex = PRINT_END.lastIndex;
  }
  return chunks.length ? chunks.join('') + code.slice(end) : null;
}

function interpreterAlias(value) {
  const words = value.trim().split(/[ \t]+/);
  let i = 0;
  while (words[i] === 'command' || words[i] === 'builtin') i++;
  const name = cmdName(words[i] ?? '');
  if (name === 'eval' && i + 1 === words.length) return 'eval';
  if (SHELL_PLAIN.has(name) && i + 2 === words.length && /^-[A-Za-z]*c[A-Za-z]*$/.test(words[i + 1]) && !/[oO]/.test(words[i + 1])) return name + ' -c';
  if (/\beval\b/.test(value) || (/\b(?:ba|da|k|z)?sh\b/.test(value) && /[ \t]-[A-Za-z]*c/.test(value))) {
    throw new Refusal('write the interpreter command directly so its program can be checked');
  }
  return null;
}
// #7181: where the hook names bash, a line that is only text is not also read as PowerShell, whose "\" is a whole string
// (M="\"pwsh -c 'gh pr merge 5'\"" is one bash string, text). Only text: that second reading also refuses, by luck, what bash does run
// ($( ) or a backtick inside double quotes, the single quotes around it being plain characters there; an eval of a stored value; a
// program name built from an expansion), so a line that holds any of those, a comment, a here-document, $'...' or a parenthesis, or a
// command word that is not a plain message or print command, keeps both readings. Every quote pairs the bash way (a backslash outside
// single quotes skips the next character). One pass
const TEXT_ONLY_COMMANDS = new Set(['echo', 'printf', 'cb', 'gh', 'git', 'tail', 'head', 'cat', 'tee', 'wc', 'grep', 'export', 'declare', 'local', 'readonly', 'true', ':']);
function bashTextOnly(text) {
  if (!text.includes('\\"')) return false;
  let outside = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { outside += '\u0001'; i += 2; continue; }
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) return false;
      outside += '\u0001';
      i = j + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '\x60' || (text[j] === '$' && text[j + 1] === '(')) return false;
      }
      if (j >= text.length) return false;
      outside += '\u0001';
      i = j + 1;
      continue;
    }
    if (c === '#' || c === '\x60' || c === '(' || c === ')' || c === '<' || c === '>' && text[i + 1] === '(' || (c === '$' && /['"(]/.test(text[i + 1] ?? ''))) return false;
    outside += c;
    i++;
  }
  for (const statement of outside.split(/[;&|\n]+/)) {
    const words = statement.split(/[ \t\r]+/).filter(Boolean);
    let k = 0;
    while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k])) k++;
    if (k < words.length && !TEXT_ONLY_COMMANDS.has(words[k])) return false;
  }
  return true;
}
// shell: the hook's own word for the line (see bashTextOnly); where it names PowerShell or nothing, both readings stay (#6951)
export function innerCommands(text, shell) {
  const found = new Set(), done = new Set(), judged = new Set();
  let room = 8 * text.length + 4000; // all the putting in place of one command: it keeps the work linear
  // true while reading a string whose later words could not be put in place: a split command word met deeper is refused
  let unplaced = false;
  // the string with the words after words[at] where it names them, as typed; null when they cannot be put there
  // an assignment whose value is a substitution or array that takes a positional word, however long its body or whatever it
  // holds before it: a=$(true; echo "$1"), a=`...`, a=( $(...) ). The body is found by the brackets' own balance; its size is paid
  // for from the same room
  const carriedInSubstitution = (code) => {
    if (!NAMES_WORDS.test(code) || !code.includes('=')) return false;
    // every $(, ( and backtick pair after the first = (what is quoted or escaped as bash reads it is left out), with no window: its
    // body is to its close, or to the end when it does not close
    const eq = code.indexOf('='), read = maskLiteral(code), { closeParen } = substitutionEnds(read);
    const spans = [];
    for (const m of read.matchAll(/\$\(|\(/g)) if (m.index > eq) spans.push([m.index, closeParen.get(m.index) ?? code.length]);
    for (let open = -1, i = read.indexOf('\x60'); i >= 0; i = read.indexOf('\x60', i + 1)) {
      if (open < 0) open = i;
      else {
        if (open > eq) spans.push([open, i + 1]);
        open = -1;
      }
      if (open >= 0 && read.indexOf('\x60', i + 1) < 0 && open > eq) spans.push([open, code.length]);
    }
    for (const [open, end] of spans) {
      room -= end - open;
      if (room < 0) throw new Refusal(UNPLACED_WORDS);
      if (NAMES_WORDS.test(code.slice(open, end))) return true;
    }
    return false;
  };
  const placed = (code, words, at) => {
    // out of room refuses: a command that spends it (many names of many words) must not get its later strings unjudged
    room -= words.length - at;
    if (room < 0) throw new Refusal(UNPLACED_WORDS);
    if (MOVES_WORDS.test(code) || carriedInSubstitution(code)) return null;
    const after = words.slice(at + 1), rest = after.slice(1).join(' ');
    room -= code.length + (code.match(NAMED_WORD)?.length ?? 0) * (rest.length + 1);
    if (room < 0) throw new Refusal(UNPLACED_WORDS);
    return code.replace(NAMED_WORD, (_m, quoted, braced, inBraces, bare) => {
      const name = quoted ?? braced ?? inBraces ?? bare;
      return name === '@' || name === '*' ? rest : after[name] ?? '';
    });
  };
  // a quote that is only escaped for the level above is no difference: a plain nest gets no further reading
  const level = (words) => words.join('\n').replace(QUOTE_ESCAPED_ABOVE, '$1');
  // filled: the string with its later words in place (placed), where it names any
  const judge = (code, plain, ps, depth, filled) => {
    // the rest of a line and the word after -c are often the same string
    const key = `${ps ? 'p' : 'b'}${plain}\0${code}\0${filled}`;
    if (judged.has(key)) return;
    judged.add(key);
    const commands = [], asTyped = [];
    const bare = bareCommands(code, commands);
    bareCommands(plain, asTyped);
    if (level(commands.map((w) => w.bare)) !== level(asTyped.map((w) => w.typed))) {
      if (filled === null || (unplaced && filled === undefined)) throw new Refusal(UNPLACED_WORDS);
      found.add(bare);
      if (filled !== undefined) {
        found.add(bareCommands(filled));
        read(filled, ps, depth + 1);
      }
    }
    // the words in place reach every deeper level too (an eval or a nested -c inside the string), not only this one, and
    // are judged by every rule as a whole, as they run: env "$@" with -i after $0 is env -i (#5132)
    if (typeof filled === 'string' && filled !== code) {
      found.add(filled);
      found.add(bareCommands(filled));
      read(filled, ps, depth + 1);
    }
    const before = unplaced;
    if (filled === null) unplaced = true;
    read(code, ps, depth + 1);
    unplaced = before;
  };
  // Every word of a line is looked at once, however far along: the string after a shell's -c, past further options,
  // and what eval, ssh, cmd, pwsh and iex take of the rest of the line
  const line = (words, value, depth, aliases, readPrinters = true) => {
    if (!words.length) return;
    const first = value(words[0]);
    if (aliases && first === 'alias') {
      for (const word of words.slice(1)) {
        const def = /^([\w.-]+)=([\s\S]*)$/.exec(value(word));
        if (def) {
          const target = interpreterAlias(def[2]);
          if (target) aliases.set(def[1], target);
        }
      }
    }
    const alias = aliases?.get(first);
    if (alias) words = [...alias.split(/[ \t]+/), ...words.slice(1)];
    const program = (code) => {
      const printed = readPrinters && (code.includes('$(') || code.includes('`')) && !PRINTERS.has(cmdName(first)) ? printedProgram(code) : null;
      if (printed !== null || alias) {
        const inner = printed ?? code;
        found.add(inner);
        read(inner, false, depth + 1);
      }
    };
    let shell = false, pending = false, skip = false, takers = 0;
    for (let i = 0; i < words.length; i++) {
      const x = value(words[i]);
      if (pending) {
        if (skip) skip = false;
        else if (/^(?:-$|[-+].)/.test(x)) skip = SHELL_VALUE_OPTION.test(x);
        else {
          pending = false;
          program(x);
          judge(x, outerOff(words[i]), false, depth, NAMES_WORDS.test(x) || MOVES_WORDS.test(x) ? placed(x, words, i) : undefined);
        }
      }
      if (shell) {
        const joined = /^--command=/.exec(x)?.[0];
        if (joined) judge(x.slice(joined.length), outerOff(words[i].slice(joined.length)), false, depth);
        else if (SHELL_STRING_WORD.test(x) || SHELL_STRING_FLAG.test(x)) {
          pending = true;
          skip = SHELL_VALUE_OPTION.test(x);
        }
      }
      const name = cmdName(bareWord(x));
      shell ||= POSIX_SHELLS.has(name) || name === 'su';
      // only a few, each reading all that is left: a line of nothing but these names stays linear
      if (takers < MAX_REST_TAKERS && (TAKES_REST.has(name) || name === 'ssh')) {
        const args = words.slice(i + 1), spaced = name === 'ssh' ? args.filter((w) => /\s/.test(value(w))) : null;
        const codes = spaced ? spaced.map(value) : codeStrings(name, args, false, value);
        const plain = spaced ? spaced.map(outerOff) : codeStrings(name, args, false, outerOff);
        takers = codes.length ? MAX_REST_TAKERS : takers + 1;
        codes.forEach((code, k) => {
          if (name === 'eval') program(code);
          judge(code, plain[k] ?? '', POWERSHELL_STRING.has(name), depth);
        });
      }
    }
  };
  const read = (command, ps, depth) => {
    const key = `${ps ? 'p' : 'b'}${unplaced ? 'u' : ''}${command}`;
    // each string once: one taken both as the rest of a line and as the word after -c must not double the work per level
    if (depth > 8 || found.size > MAX_SPLIT_STRINGS || !SPLITTERS.test(command) || done.has(key)) return;
    done.add(key);
    const readWord = ps ? psValue : bashValue;
    const decode = scriptText ? (word) => scriptPart(readWord, word) : readWord;
    const printerWords = command.includes('"') && /\$\([ \t]*(?:echo|printf)[ \t]/.test(command) ? new Map() : null;
    const value = printerWords ? (word) => printerWords.get(word) ?? decode(word) : decode;
    const aliases = command.includes('alias') ? new Map() : null;
    let words = [];
    const tokens = new RegExp(ps ? PS_WORDS : BASH_WORDS);
    for (let match; (match = tokens.exec(command));) {
      let token = match[0];
      // An inner quote in "$(echo "two words")" belongs to the substitution, so the shell argument continues past it.
      if (printerWords && token.includes('"') && /\$\([ \t]*(?:echo|printf)[ \t]/.test(token)) {
        const { word, read } = targetWord(command, match.index, '\\', null);
        room -= read;
        if (room < 0) throw new Refusal(FED_UNREADABLE);
        if (word !== null && read >= token.length) {
          token = command.slice(match.index, match.index + read);
          tokens.lastIndex = match.index + read;
          printerWords.set(token, word);
        }
      }
      if (!SEPARATOR_TOKEN.test(token)) words.push(token);
      else if (words.length) {
        line(words, value, depth, aliases);
        words = [];
      }
    }
    line(words, value, depth, aliases);
    if (printerWords?.size) {
      // Keep the original inner-command readings as well. Only the complete words above supply printer arguments.
      words = [];
      for (const [token] of command.matchAll(ps ? PS_WORDS : BASH_WORDS)) {
        if (!SEPARATOR_TOKEN.test(token)) words.push(token);
        else if (words.length) { line(words, decode, depth, null, false); words = []; }
      }
      line(words, decode, depth, null, false);
    }
  };
  read(text, false, 0);
  if (!(shell === 'bash' && bashTextOnly(text))) read(text, true, 0);
  return [...found];
}

// One decision for one tool call. req: { tool: 'shell' | 'edit' | 'ask' | 'unknown'; command?; role?; protectedBranches?;
// allowAsk?; agent? (CB_AGENT); paths? (an edit's targets, editTargets) }. Returns { allow: true } or { allow: false, kind, reason }: kind 'dangerous' (a dangerous command or a
// CB_PROTECTED_BRANCHES push), 'role' (a role rule), 'input' (unreadable input, unknown tool or role) or 'ask'. The
// shim words the reason for its CLI. It fails closed: anything it cannot read or decide blocks.
// #4626: an interactive session in a board seat. Codex's exec_command can leave a process running, and write_stdin then
// types into it with no hook at all (rust-v0.160.0), so a shell, REPL, database client, editor, pager or remote login
// opened through an allowed command would run, unjudged, whatever the seat types next: a full fence bypass. Claude's Bash
// has no stdin, so a seat gets the same here: a command that reads the seat's input as commands is refused, and its
// one-shot form (bash -c, python x.py, psql -c, ssh -n host cmd, input from < file or a heredoc) is allowed. Only for
// a shim that says the tool has a stdin (stdin: true, Codex), and only in a role seat. What counts:
// - in a pipeline's first stage, with no < redirect, heredoc or herestring, not in a loop whose input is redirected or
//   piped: a shell with no -c or script (sh -, bash -s, sudo -s, su), an interpreter with no code or script (python,
//   node -i, perl, php -a), a REPL, client or debugger (psql, mysql, sqlite3 app.db, redis-cli, gdb), an editor or pager
//   (vim, less, man), a multiplexer (tmux, script), a remote login (ssh host, ssh host bash, telnet, nc), docker or
//   kubectl exec/run/attach with -i (the command inside judged the same way), xargs and awk with no input file, and the
//   shell's read, mapfile and select;
// - cat, tee, head and other pass-throughs reading that input into a stage that runs it (cat | sh);
// - anywhere: /dev/tty, and a PowerShell console read (Read-Host, [Console]::ReadLine, $input piped on);
// - all of this inside bash -c "...", pwsh -Command "...", cmd /c "...", su -c, $(...) and backticks.
// One pass over the words, and an inner command is a substring read at most SESSION_DEPTH times deeper: linear. Fail
// closed: an unknown option to docker or kubectl -i, a docker run -i, or a nesting past the limit counts as a session.
const SESSION_DEPTH = 4;
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'yash', 'fish', 'csh', 'tcsh']);
const PYTHON = /^(?:python[\d.]*|py|pypy[\d.]*|ipython[\d.]*)$/;
// Interpreters: s = short options, l = long ones; code ends the options with code or an exit (a one-shot), inter makes it
// interactive, arg takes a value. A first word that is not an option is a script (one-shot); '-' is the input (a session).
const SESSION_INTERP = {
  python: { s: { code: 'cmVh', inter: 'i', arg: 'WXQ' }, l: { code: ['--version', '--help'], arg: ['--check-hash-based-pycs'] } },
  node: { s: { code: 'epcvh', inter: 'i', arg: 'rC' }, l: { code: ['--eval', '--print', '--test', '--run', '--check', '--version', '--help', '--v8-options'], inter: ['--interactive'], arg: ['--require', '--import', '--loader', '--experimental-loader', '--conditions', '--input-type', '--title', '--env-file'] } },
  perl: { s: { code: 'eEvhV', inter: 'd', arg: '' }, l: { code: ['--version', '--help'] } },
  ruby: { s: { code: 'evh', inter: '', arg: 'rIC' }, l: { code: ['--version', '--help'] } },
  php: { s: { code: 'rfvhimlS', inter: 'a', arg: 'cdz' }, l: { code: ['--version', '--help', '--run', '--file'], inter: ['--interactive'] } },
  lua: { s: { code: 'ev', inter: 'i', arg: 'l' }, l: {} },
  julia: { s: { code: 'eEvh', inter: 'i', arg: 'pJt' }, l: { code: ['--eval', '--print', '--version', '--help'], inter: ['--interactive'], arg: ['--project', '--threads'] } },
  r: { s: { code: 'efh', inter: '', arg: '' }, l: { code: ['--version', '--help', '--file'] } },
  expect: { s: { code: 'cfv', inter: 'i', arg: '' }, l: {} },
  tclsh: { s: { code: '', inter: '', arg: '' }, l: {} }, // #4658 I3: a script is a one-shot, none is a REPL
  wish: { s: { code: '', inter: '', arg: '' }, l: {} },
};
// #4658 I1: a one-shot whose own code opens a session. For a shell, a call whose first string is the bare shell: the
// string closes right after the name, or what follows still gives it nothing to run (-i; an options object; an argument
// list that is empty or only the shell or -i; a Python keyword other than input= and stdin=). So system('sh build.sh')
// and ['bash', '-c', ...] pass. Blanks are bounded, so a long run of them stays linear. Code that builds these names is
// not read: --disable unified_exec_tty is what stops a seat typing into what it starts (PR 104).
const SHELL_PATH = String.raw`(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:(?:ba|z|da|k|c|tc|fi)?sh|(?:pwsh|powershell|cmd)(?:\.exe)?)`;
// the numbered groups count across SPAWNS_SHELL: \1 the shell string's quote, \2 a list item's, \3 the next string's
const BARE_LIST = String.raw`[\[(][ \t]{0,4}(?:(["'])(?:${SHELL_PATH}|-i)\2[ \t]{0,4},?[ \t]{0,4})?[\])]`;
const BARE_NEXT = String.raw`\{|${BARE_LIST}|(?!(?:input|stdin)\b)[A-Za-z_]\w{0,30}[ \t]{0,4}=|(["'])(?:-i\3|(?:ba|z)?sh\3[ \t]{0,4}[)\]])`;
const SPAWNS_SHELL = new RegExp(String.raw`(?<!\w)(?:exec\w*|system|spawn\w*|popen|Popen|call|check_call|check_output|run|Command)[ \t]{0,4}\(?[ \t]{0,4}\[?[ \t]{0,4}(["'])${SHELL_PATH}(?:[ \t]{1,4}-i)?\1[ \t]{0,4}(?:$|[)\];}]|,[ \t]{0,4}(?:${BARE_NEXT}))`);
const CODE_OPENS = {
  python: /\b(?:pty\.spawn|code\.interact|InteractiveConsole|InteractiveInterpreter|pdb\.(?:set_trace|run\w{0,8}|pm|post_mortem))[ \t]{0,4}\(|(?<![\w.'"])breakpoint[ \t]{0,4}\(/,
  node: /\b(?:require|import)[ \t]{0,4}\([ \t]{0,4}["'](?:node:)?repl["']|\bfrom[ \t]{1,4}["'](?:node:)?repl["']/,
  ruby: /\bbinding\.(?:irb|pry)\b|\b(?:IRB|Pry)\.start\b/,
};
const REPL_MODULES = new Set(['code', 'pdb', 'asyncio', 'IPython', 'bpython', 'ptpython']);
// the module python -m runs: options are read up to the script or -c
function pythonModule(args) {
  for (let i = 0; i < args.length && args[i].startsWith('-'); i++) {
    const m = /^-[bBdEhiIOPqRsSuvx]*([mcWX])(.*)$/.exec(args[i]);
    if (!m) continue;
    if (m[1] === 'm') return m[2] || args[i + 1] || null;
    if (m[1] === 'c') return null;
    if (!m[2]) i++;
  }
  return null;
}
// #4658 I2: a package runner starts the command that follows. sub: the subcommands that do; before: options with a value
// ahead of the subcommand; val: options with a value ahead of the command; call: options whose value is a command string
const SESSION_RUNNERS = {
  npx: { val: new Set(['-p', '--package', '-w', '--workspace']), call: new Set(['-c', '--call']) },
  bunx: { val: new Set(['-p', '--package']) },
  bun: { sub: new Set(['x']), before: new Set(['--cwd']), val: new Set(['-p', '--package']) },
  npm: { sub: new Set(['exec', 'x']), before: new Set(['--prefix', '-w', '--workspace']), val: new Set(['-p', '--package', '-w', '--workspace']), call: new Set(['-c', '--call']) },
  pnpm: { sub: new Set(['exec', 'dlx']), before: new Set(['--filter', '-F', '-C', '--dir']), val: new Set(['--filter', '-F', '-C', '--dir', '--package']) },
  yarn: { sub: new Set(['exec', 'dlx']), before: new Set(['--cwd']), val: new Set(['-p', '--package']) },
  uv: { sub: new Set(['run']), before: new Set(['--directory', '--project']), val: new Set(['--with', '--python', '-p', '--project', '--directory', '--env-file', '--extra', '--group']) },
  poetry: { sub: new Set(['run']), before: new Set(['-C', '--directory', '-P', '--project']), val: new Set() },
  pipenv: { sub: new Set(['run']), before: new Set(), val: new Set() },
  bundle: { sub: new Set(['exec']), before: new Set(), val: new Set() },
};
// what a runner starts: { text } (a command string), { words }, or null when this call starts nothing the guard reads
function runnerStarts(spec, args) {
  let sub = !spec.sub, i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) {
      if (sub) break;
      if (!spec.sub.has(a)) return null;
      sub = true;
      continue;
    }
    if (a === '--') { i++; break; }
    // a call option takes its command string as the next word or after =, before or after the subcommand
    const eq = a.indexOf('=');
    if (spec.call?.has(eq < 0 ? a : a.slice(0, eq))) return { text: eq < 0 ? args[i + 1] ?? '' : a.slice(eq + 1) };
    if ((sub ? spec.val : spec.before).has(a)) i++;
  }
  return sub && i < args.length ? { words: args.slice(i) } : null;
}
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const INTERP_OF = (n) => (PYTHON.test(n) ? 'python' : n === 'nodejs' ? 'node' : n === 'luajit' ? 'lua' : n === 'rscript' ? null : SESSION_INTERP[n] ? n : null);
// always a session, unless --version or --help comes first
const SESSION_ALWAYS = new Set(['tmux', 'screen', 'byobu', 'script', 'irb', 'pry', 'ghci', 'jshell', 'erl', 'scala', 'sbcl', 'guile', 'racket', 'clj',
  'clojure', 'ocaml', 'utop', 'swipl', 'groovysh', 'jdb', 'evcxr', 'gore','telnet', 'mosh', 'rlogin', 'ftp', 'lftp', 'vim', 'vi', 'nvim', 'view', 'vimdiff', 'nano', 'pico', 'micro',
  'joe', 'ed', 'ex', 'less', 'more', 'most', 'pg', 'man', 'info', 'mc', 'lldb', 'pdb', 'mongo', 'bc', 'dc']);
// clients: a session unless one of these options (a query, a file, an exit) is given; '-' as a value reads the input
const SESSION_CLIENT = {
  psql: /^(?:-[A-Za-z]*[cfl]|--command|--file|--list|-V|--version|--help|-\?)(?:=|$)/,
  mysql: /^(?:-e.*|--execute|-V|--version|--help|-\?)(?:=|$)/,
  mariadb: /^(?:-e.*|--execute|-V|--version|--help|-\?)(?:=|$)/,
  mongosh: /^(?:--eval|-f|--file|--version|--help|.*\.js)(?:=|$)/,
  sqlcmd: /^(?:-Q|-i|-\?|--version)(?:=|$)/,
  cqlsh: /^(?:-e|--execute|-f|--file|--version|--help)(?:=|$)/,
  'clickhouse-client': /^(?:-q|--query|--queries-file|--version|--help)(?:=|$)/,
  emacs: /^(?:--batch|-batch|--script|-script|--version|--help)(?:=|$)/,
  gdb: /^(?:-batch|--batch|--version|--help)(?:=|$)/,
  sftp: /^-b$/,
  top: /^-[A-Za-z]*b|^--batch/,
  nc: /^-[A-Za-z]*z/, ncat: /^-[A-Za-z]*z/, netcat: /^-[A-Za-z]*z/,
};
// one-shot once a word that is not an option follows (the SQL, the command); options here take a value
const SESSION_POSITIONAL = {
  sqlite3: { need: 2, arg: new Set(['-cmd', '-separator', '-newline', '-nullvalue', '-init', '-mmap']), exit: /^-(?:version|help)$/ },
  duckdb: { need: 2, arg: new Set(['-cmd', '-separator', '-newline', '-nullvalue', '-init']), exit: /^-(?:version|help|c)$/ },
  nslookup: { need: 1, arg: new Set(), exit: /^-version$/ }, // #4658 I3
  'redis-cli': { need: 1,arg: new Set(['-h', '-p', '-s', '-a', '-u', '-n', '-r', '-i', '-d', '--user', '--pass', '--eval']), exit: /^--(?:version|help|eval)$/ },
};
// a wrapper runs the next command: opts take a value; shell = options that open a shell when no command follows
const SESSION_WRAP = {
  sudo: { opts: new Set(['-u', '-g', '-C', '-D', '-p', '-r', '-t', '-U', '-T', '-R', '-h', '--user', '--group', '--chdir', '--prompt', '--role', '--type', '--other-user', '--command-timeout', '--chroot', '--close-from', '--host']), shell: /^-[A-Za-z]*[si]|^--(?:shell|login)$/ },
  doas: { opts: new Set(['-u', '-C']), shell: /^-[A-Za-z]*s/ },
  env: { opts: new Set(['-u', '-C', '--unset', '--chdir']) },
  nohup: {}, command: { lookup: /^-[A-Za-z]*[vV]/ }, builtin: {}, exec: { opts: new Set(['-a']) }, time: { opts: new Set(['-f', '-o', '--format', '--output']) },
  nice: { opts: new Set(['-n', '--adjustment']) }, ionice: { opts: new Set(['-c', '-n', '-t', '--class', '--classdata']) },
  timeout: { opts: new Set(['-s', '-k', '--signal', '--kill-after']), positional: 1 }, gtimeout: { opts: new Set(['-s', '-k', '--signal', '--kill-after']), positional: 1 },
  stdbuf: { opts: new Set(['-i', '-o', '-e']) }, setsid: {}, chronic: {}, unbuffer: {}, winpty: {}, busybox: {}, coproc: {},
};
const LOOP_START = new Set(['while', 'until', 'for', 'select']);
const PASS_THROUGH = new Set(['cat', 'tac', 'tee', 'dd', 'head', 'tail', 'tr', 'cut', 'sed', 'grep', 'sort', 'uniq', 'base64', 'xxd', 'rev', 'nl', 'fold', 'paste']);
const PASS_FILES = new Set(['cat', 'tac', 'base64', 'xxd', 'rev', 'nl', 'sort', 'uniq', 'fold', 'paste']); // every plain word is a file
const RUNS_INPUT = new Set([...POSIX_SHELLS, 'pwsh', 'powershell', 'cmd', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua', 'luajit', 'julia', 'r',
  'rscript', 'iex', 'invoke-expression', 'xargs', 'awk', 'gawk', 'mawk', 'nawk', 'source', '.', 'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd',
  'mongosh', 'redis-cli', 'ssh', 'su', 'sudo', 'doas', 'expect', 'tclsh', 'wish']);
const STDIN_DEV = /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;
// #4947: the digits before the < are read only from their run's first digit. Without the lookbehind every digit of a run
// with no < after it started its own read to the run's end: 43 s for 200,000, past the hook's timeout. It holds the digits
// alone: a < right after the digit that ended the copy before (<&0<&0) still starts a match of its own
const STDIN_REDIR = /(?:(?<!\d)\d+)?(?:<&[ \t]*\d+|<[ \t]*(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)(?![\w/]))/g;
// a redirect word (<&0, 2>&1, >out, and a bare < or > whose target is the next word): never an argument to judge
const REDIR_WORD = /^\d*(?:<<?<?|>>?|<>|>\||&>>?|[<>]&)(.*)$/;
const dropRedirects = (args) => { const out = []; for (let i = 0; i < args.length; i++) { const m = REDIR_WORD.exec(args[i]); if (!m) out.push(args[i]); else if (!m[1]) i++; } return out; };
// B3: these take the terminal whatever feeds them (ls | vim -, git log | less), so a pipe or < is no way out
const SESSION_TTY = new Set(['vim', 'vi', 'nvim', 'view', 'vimdiff', 'nano', 'pico', 'micro', 'joe', 'less', 'more', 'most', 'pg', 'man', 'info', 'mc',
  'tmux', 'screen', 'byobu', 'fzf', 'sk', 'peco', 'tig', 'htop', 'btop', 'lazygit', 'ranger', 'nnn', 'lynx', 'w3m', 'dialog', 'whiptail']);
// B3: git's interactive modes read hunks or a todo list from the seat (add -p, rebase -i): short letters and long names
const GIT_INTERACTIVE = { add: ['ipe', ['--interactive', '--patch', '--edit']], commit: ['p', ['--interactive', '--patch']], clean: ['i', ['--interactive']],
  rebase: ['i', ['--interactive']], checkout: ['p', ['--patch']], reset: ['p', ['--patch']], restore: ['p', ['--patch']], stash: ['p', ['--patch']] };
// B1: a literal assignment earlier in the command (X=bash, export X="python -i"), read through when $X is the command word
const VAR_SET = /(?:^|[\s;&|(])(?:(?:export|local|readonly|declare|typeset)[ \t]+(?:-\w+[ \t]+)*)?([A-Za-z_]\w*)=('[^']*'|"[^"$`\\]*"|[^\s;&|()$`'"\\]*)/g;
const VAR_WORD = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/;
// B1: a substitution as the command word ($(echo bash), `echo bash`), past assignments and a few wrappers
const SUBST_CMD = /^[\s{(!]*(?:(?:[A-Za-z_]\w*=\S*|exec|command|builtin|eval|sudo|env|nohup|time|then|do|else)[ \t]+)*["']?(?:\$\(|`)/;
const PS_READ = /(?<![\w-])read-host(?![\w-])|\[(?:system\.)?console\]::(?:readline|readkey|read|in|openstandardinput)(?!\w)|\$host\.ui\.(?:readline|rawui\.readkey)|\$input\s*\||\bin\s+\$input(?!\w)/i;
// a segment's words, quote-aware; ( ) and a backtick end a piece (a new command position: $(...), (...), `...`)
const SESSION_TOKEN = /"(?:\\.|[^"\\])*"?|'[^']*'?|\\[\s\S]|[()`]|\s+|[^\s()`"'\\]+/g;

const SESSION = (what) => `${what} opens an interactive session, and what a seat types into it later (Codex write_stdin) is never checked by the guard (#4626). Run it one-shot instead: bash -c "...", python x.py or -c, psql -c, ssh -n host cmd, or give it its input with < file or a heredoc`;
// #4944: in PowerShell $env:NAME = <literal> sets a variable and runs nothing, though it starts a statement with a $.
// The whole segment is the assignment and its value a quoted string with nothing to fill in, or a number: PowerShell runs
// a bare word. No curly quote, which ends a PowerShell string too. It stands alone: nothing but blanks, ; and line ends
// before it (& there calls what the variable holds), and after it a ; or a line end whose next line does not start with
// | or && (PowerShell 7 carries the value on into them). And no ( { or [ stands anywhere before it: inside a bracket
// the assignment hands its value on, so & ( ... ) runs it. Not a depth count, which a ) in a comment or a string would
// fool (PR 245 review). Only the names a local test run needs (PR 245 review: any other can change what runs next):
// CB_TEST_DB, PGPORT, and NODE_OPTIONS as the heap size alone, since --require and --import run code
const PS_ENV_SET = /^[ \t\r]*\$env:(?:(?:cb_test_db|pgport)[ \t]*=[ \t]*(?:'[^']*'|"[^"$\x60]*"|\d+)|node_options[ \t]*=[ \t]*(["'])--max-old-space-size=\d+\1)[ \t\r]*$/i;
const OPENER = /[({[]/;
const PS_APART = /^[ \t\r\n;]*$/;
const PS_ENDED = /[ \t\r]*(?:$|;|\n(?![ \t\r\n]*(?:\||&&)))/y;
// opened: where text's first ( { or [ stands, or -1, found once for all segments
function psEnvSet(text, segs, k, opened) {
  if (opened >= 0 && opened < segs[k].start) return false;
  if (!PS_ENV_SET.test(segs[k].s) || PS_QUOTE.test(segs[k].s) || !PS_APART.test(text.slice(k ? segs[k - 1].end : 0, segs[k].start))) return false;
  PS_ENDED.lastIndex = segs[k].end;
  return PS_ENDED.test(text);
}

/** The interactive session a command opens, as a short name, or null (see above). shell: 'powershell' when the line is. */
// #6969: the body of a quoted heredoc is data (a review body quoting select ... or `psql`) only where its command is a known
// reader of data: a gh message command or cb, alone on its line, or cat/tee into a file with nothing after the body.
// Any other header keeps the body, so a shell the guard does not name (. /dev/stdin, pwsh, perl) and a file written now and
// run later stay judged as before (R2 on PR 580: fail closed, not "unless the header names a shell")
const DATA_HEREDOC = /^[ \t]*(?:(?:gh[ \t]+(?:pr|issue)[ \t]+(?:comment|review|create|edit)|cb)[ \t][^|;&$()\x60\\<>\n]*|(?:cat|tee)(?:[ \t][^|;&$()\x60\\<\n]*)?)<<-?[ \t]*(['"])\w+\1[^|;&$()\x60\\<\n]*$/;
// each such heredoc (header line, body and end line, as replaceHeredocs gives it) through data(all, line, id); the rest as written.
// #7006: the built-name rule blanks these, except a cat or tee that names no file (ruling B, dataBodyBlanked)
// #6954 (lead's ruling B): for that rule (unnamed), a cat or tee into a file with more after it is data too, where no other
// word of the command names a file it writes (a run of the file written then is what PR 580 keeps judged)
function dataHeredocs(raw, shell, data, unnamed = false) {
  if (shell === 'powershell' || !raw.includes('<<')) return raw;
  const last = raw.trimEnd();
  let budget = 4 * raw.length; // each heredoc reads the rest of the command once per file: past this, it stays judged (linear)
  return replaceHeredocs(raw, (all, line, id, _starts, at) => {
    const fileWriter = /^[ \t]*(?:cat|tee)\b/.test(line);
    if (!DATA_HEREDOC.test(line)) return all;
    if (!fileWriter || last.endsWith(all.trimEnd())) return data(all, line, id);
    const files = unnamed && heredocFiles(line);
    if (!files || (budget -= raw.length * files.length) < 0) return all;
    return namedNowhere(`${raw.slice(0, at)}\n${raw.slice(at + all.length)}`, files) ? data(all, line, id) : all;
  });
}
// #6954: whether no word of rest names one of files: its name without the extension, in any case, with quotes and backslashes
// taken out. A glob, a brace, a $, a backtick or a % there may spell it, so each counts as naming it, and a written file
// whose name is a glob is no name the guard knows (fail closed)
function namedNowhere(rest, files) {
  if (/[*?[{$\x60%]/.test(rest) || files.some((f) => /[*?[{]/.test(f))) return false;
  const words = rest.replace(/["'\\]/g, '').toLowerCase();
  return files.every((f) => !words.includes(f.replace(/^.*[\\/]/, '').replace(/(.)\.[^.]*$/, '$1').toLowerCase()));
}
// #7006 ruling B: a cat or tee header names a file when it redirects into one, or tee is given a path.
// No file, a device (/dev, /proc) or a target the guard cannot read is not one: the body stays read. One pass over the header.
// The files it names, or null (#6954)
function heredocFiles(line) {
  const tee = /^[ \t]*tee(?![\w-])/.test(line);
  let i = 0, cmd = true;
  const saw = [];
  const plain = (w) => w.length > 0 && !w.startsWith('-') && !/[$`]/.test(w) && !/^\/+(?:\.\/+)*(?:dev|proc)\//.test(w);
  while (i < line.length) {
    const c = line[i];
    if (c === ' ' || c === '\t' || c === '|' || c === '&' || c === ';') { i++; continue; }
    if (c === '\\') { i += 2; continue; }
    if (c === '<' && line[i + 1] === '<') {
      i += 2;
      if (line[i] === '-') i++;
      while (line[i] === ' ' || line[i] === '\t') i++;
      const q = line[i];
      if (q === '"' || q === "'") {
        const end = line.indexOf(q, i + 1);
        i = end < 0 ? line.length : end + 1;
      } else while (i < line.length && line[i] !== ' ' && line[i] !== '\t') i++;
      continue;
    }
    if (c === '>') {
      i++;
      if (line[i] === '>') i++;
      while (line[i] === ' ' || line[i] === '\t') i++;
      if (line[i] === '&') return null;
      let q = '';
      if (line[i] === '"' || line[i] === "'") q = line[i++];
      const start = i;
      while (i < line.length && (q ? line[i] !== q : !/[\s|&;<>]/.test(line[i]))) i++;
      const target = line.slice(start, i);
      if (q && line[i] === q) i++;
      if (!plain(target)) return null;
      saw.push(target);
      continue;
    }
    if (c === '<') { i++; continue; }
    let q = '';
    if (c === '"' || c === "'") { q = line[i++]; }
    const start = i;
    while (i < line.length && (q ? line[i] !== q : !/[\s|&;<>"']/.test(line[i]))) i++;
    if (i === start && !q) { i++; continue; }
    const word = line.slice(start, i);
    if (q && line[i] === q) i++;
    if (cmd) { cmd = false; continue; }
    if (!tee || word.startsWith('-')) continue;
    if (!plain(word)) return null;
    saw.push(word);
  }
  return saw.length ? saw : null;
}
// #7006: the text with each data heredoc's body blanked at its own length (lines and offsets match the text).
// A cat or tee that names no file is not blanked: the body is what the terminal sees, so it stays read (ruling B)
// #6954: and a file written with more after it, where nothing else names the file. Both readers are the built-name rule: dropGlued,
// and revealedByLine, which reads each body line alone through it
const dataBodyBlanked = (text) => dataHeredocs(text, undefined, (all, line, id) => {
  if (!all.startsWith(line) || !all.endsWith(id)) return all;
  if (/^[ \t]*(?:cat|tee)(?![\w-])/.test(line) && !heredocFiles(line)) return all;
  return line + all.slice(line.length, all.length - id.length).replace(/[^\n]/g, ' ') + id;
}, true);
// #7339: the end line of a heredoc is no command: bash never runs it, so PY (py, the Python launcher) or SCRIPT ended python3 - <<'PY' with a session. Taken
// out of each heredoc the guard reads as bash does (replaceHeredocs: a quoted delimiter); what follows the end line is still read
const withoutHeredocEnds = (text, shell) => (shell === 'powershell' || !text.includes('<<') ? text
  : replaceHeredocs(text, (all, line, id) => (all.startsWith(line) && all.endsWith(id) ? all.slice(0, all.length - id.length) : all)));
export function stdinSession(command, shell) {
  const raw = String(command ?? ''), vars = new Map();
  const cmd = withoutHeredocEnds(dataHeredocs(raw, shell, (_all, line, id) => `${line}\n${id}`), shell);
  vars.powershell = shell === 'powershell'; // read at depth 0 only: an inner string may be another shell's
  for (const m of cmd.matchAll(VAR_SET)) vars.set(m[1], m[2].replace(/^(['"])([^]*)\1$/, '$2'));
  return sessionIn(cmd, false, 0, vars);
}

// #4865: a PowerShell filter block starts with the pipeline's own item ($_.role -eq 'x', $PSItem.Name): a value, not a
// program. Only what is a filter is spared, never what merely shows no sign of being something else: the whole block,
// from the { right after Where-Object or ForEach-Object (? and % too) to its }, in one segment, is the item or one of
// its properties, comparisons with a literal or another property, and -and, -or, -not. A literal is a number, $true,
// $false, $null, a single-quoted string, or a double-quoted one with nothing to fill in or escape. No such text can
// assign or start a program in PowerShell, and bash reads it as arguments of the filter. Any other block is judged as
// before. And the block alone is not enough: whether its { opens a block, and what its quotes pair with, hangs on all the
// text before it. So the whole command must be text both shells read alike (PS_PLAIN_COMMAND), the words right before the
// { only the filter and its -FilterScript or -Process, and nothing may stand between the } and the next separator
const PS_FILTER_HEAD = /^\s*(?:where-object|foreach-object|\?|%)(?:\s+-(?:filterscript|process))?\s*$/i;
const PS_MEMBER = String.raw`\$(?:_|PSItem)(?:\.[a-z_]\w*)*`;
const PS_VALUE = String.raw`(?:${PS_MEMBER}|'[^']*'|"[^"$\x60\\]*"|-?\d+(?:\.\d+)?(?:[kmgtp]b)?|\$(?:true|false|null))`;
const PS_COMPARED = String.raw`(?:[ \t]+-(?:eq|ne|like|notlike|match|notmatch|gt|lt|ge|le|contains|in)[ \t]+${PS_VALUE})?`;
// the item that leads needs a property: where a shell fills in $_ before PowerShell reads it, a bare one is a program
const PS_BODY = String.raw`[ \t]*(?=\$(?:_|PSItem)\.)${PS_MEMBER}${PS_COMPARED}(?:[ \t]+-(?:and|or)(?:[ \t]+-not)?[ \t]+${PS_VALUE}${PS_COMPARED})*[ \t]*`;
const PS_FILTER_EXPR = new RegExp(`^${PS_BODY}$`, 'i');
// plain characters (no # < > $ @ & ( ) { } or backtick), strings with nothing to fill in or escape, and filter blocks. Each
// string or block starts with a character that is not plain, so the repeat reads the text one way only: linear
const PS_PLAIN = String.raw`[\w \t\r\n.:,/\\|;?%*=+\[\]-]*`;
// a string stands by itself: a blank, a new line, ; or | before it (and } after it too), never glued to other text
const PS_STRING = String.raw`(?<![^ \t\r\n;|])(?:'[^']*'|"[^"$\x60\\]*")(?![^ \t\r\n;|}])`;
const PS_PLAIN_COMMAND = new RegExp(String.raw`^${PS_PLAIN}(?:(?:${PS_STRING}|\{${PS_BODY}\})${PS_PLAIN})*$`, 'i');
// refused anywhere: a curly quote (PowerShell pairs it with a plain one), two quotes side by side ('' is one quote inside a
// string to PowerShell and nothing to bash), \ before a quote (an escape to bash only) and --% (PowerShell takes what
// follows as it stands)
const plainFilters = (t) => !PS_QUOTE.test(t) && !/[\x22\x27]{2}|\\[\x22\x27]|-[\x22\x27\x60\u2018-\u201f]*-[\x22\x27\x60\u2018-\u201f]*%/.test(t) && PS_PLAIN_COMMAND.test(t);

function sessionIn(cmd, fed, depth, vars = new Map()) {
  if (depth > SESSION_DEPTH) return 'a command nested deeper than the guard reads';
  // #4865: only a command typed directly is spared. How a handed-on string reads (pwsh -c, cmd /c, ssh, eval, $( )) hangs
  // on the quoting of the shell around it, so every such string is judged as before
  const typed = depth === 0 && plainFilters(cmd);
  // B2: a stdin copy (<&0, exec 3<&0; <&3, < /dev/stdin) goes before the split (its & would cut the segment): removing it
  // only takes a feed away, never adds one
  // #4658: find's {} is a word of its own, not a brace that ends the command (-exec bash {} runs each file as a script)
  const text = cmd.replace(EOL_JOIN, '$1 ').replace(/`\r?\n/g, ' ').replace(STDIN_REDIR, ' ').replace(/(?<=[ \t])\{\}(?=[\s;+\\]|$)/g, '__found__');
  if (PS_READ.test(replaceQuoted(text.replace(/'[^']*'/g, "''"), (q) => (q[0] === '"' ? '""' : q), PS_STRING_AT, PS_STRING_BODY))) return 'a PowerShell console read (Read-Host, [Console]::ReadLine, $input)';
  const segs = [...text.matchAll(SEGMENT)].map((m) => ({ start: m.index, end: m.index + m[0].length, s: m[0] }));
  const n = segs.length;
  const piped = new Uint8Array(n), joined = new Uint8Array(n), redir = new Uint8Array(n), loopFed = new Uint8Array(n);
  const pieces = segs.map((g) => piecesOf(g.s));
  const lead = (k) => { const p = pieces[k][0]; if (!p) return ''; const i = p.w.findIndex((x) => !ASSIGNMENT.test(x)); return i < 0 ? '' : p.w[i]; };
  const stack = [];
  for (let k = 0; k < n; k++) {
    const gap = k ? text.slice(segs[k - 1].end, segs[k].start) : '';
    // | or |& carries the pipeline on (a blank stage before a newline too); & right after > or < is 2>&1, not a new command
    joined[k] = k > 0 && (/^\|&?$/.test(gap) || (gap === '&' && /[<>]\s*$/.test(segs[k - 1].s)) || (/^\n+$/.test(gap) && !segs[k - 1].s.trim() && joined[k - 1]));
    piped[k] = joined[k] && (gap !== '&' || piped[k - 1]);
    // PR 104 review B2: <&0, <&3 (a copy of some descriptor, maybe the input: exec 3<&0) and < /dev/stdin read the seat's
    // own input, so they are no feed (fail closed on any <&N)
    redir[k] = /</.test(replaceQuoted(segs[k].s, () => '').replace(/<\(/g, '').replace(STDIN_REDIR, ''));
    const w0 = lead(k);
    if (LOOP_START.has(w0)) stack.push(k);
    else if (w0 === 'done' && stack.length) { const j = stack.pop(); loopFed[j] = redir[k] || piped[j]; }
  }
  const powershell = depth === 0 && vars.powershell, opened = powershell ? text.search(OPENER) : -1;
  const loops = [];
  let feeding = 0, pass = null;
  for (let k = 0; k < n; k++) {
    if (SUBST_CMD.test(segs[k].s)) return 'a command named by a substitution ($(...) or `...` as the command word)';
    const w0 = lead(k);
    if (LOOP_START.has(w0)) { loops.push(loopFed[k]); feeding += loopFed[k]; }
    const here = fed || piped[k] || redir[k] || feeding > 0;
    if (w0 === 'done' && loops.length) feeding -= loops.pop();
    if (!joined[k]) pass = null;
    if (powershell && psEnvSet(text, segs, k, opened)) continue;
    for (const p of pieces[k]) {
      for (const q of p.inner) { const r = sessionIn(q, here, depth + 1, vars); if (r) return r; }
      if (p.w.some((x) => x === '/dev/tty')) return '/dev/tty';
      if (!here && p.w.some((x) => STDIN_DEV.test(x))) return p.w.find((x) => STDIN_DEV.test(x));
      const at = commandAt(p);
      if (at.shell) { if (!here) return at.shell; continue; }
      if (at.subst) return 'a command named by a substitution ($(...) or `...` as the command word)';
      if (at.i < 0) continue;
      let name = cmdName(p.raw[at.i]), args = dropRedirects(p.w.slice(at.i + 1));
      // #4944: PowerShell's . calls what the variable holds, as & does (bash's . reads a script file, a one-shot)
      if (powershell && p.w[at.i] === '.' && args[0]?.startsWith('$')) return `a command named by a variable (. ${args[0].slice(0, 40)}), which the guard cannot read: name the program`;
      // (once a segment: ${ } is a variable's name and @{ } a hashtable, so neither opens a block)
      if (at.i === 0 && typed && p === pieces[k][0] && k > 0 && text.slice(segs[k - 1].end, segs[k].start) === '{'
        && PS_FILTER_HEAD.test(segs[k - 1].s) && text[segs[k].end] === '}' && PS_FILTER_EXPR.test(segs[k].s)
        && !(k + 1 < n && text.slice(segs[k].end, segs[k + 1].start) === '}' && segs[k + 1].s.trim())) continue;
      if (/[$`]/.test(p.w[at.i])) {
        // B1: $X read through a literal assignment in the command; any other variable or expansion is unreadable
        const v = VAR_WORD.exec(p.w[at.i]), val = v && vars.get(v[1] ?? v[2]);
        if (val === undefined || val === null) return `a command named by a variable (${p.w[at.i].slice(0, 40)}), which the guard cannot read: name the program`;
        const words = val.trim().split(/[ \t]+/).filter(Boolean);
        if (!words.length) continue;
        name = cmdName(words[0]);
        args = [...words.slice(1), ...args];
        if (/[$`]/.test(words[0])) return `a command named by a variable (${p.w[at.i].slice(0, 40)}), which the guard cannot read: name the program`;
      }
      if (pass && (RUNS_INPUT.has(name) || PYTHON.test(name))) return `${pass} | ${name}`;
      if (!here && !joined[k] && PASS_THROUGH.has(name) && passReads(name, args)) pass = name;
      const r = judge(name, args, here, depth, vars);
      if (r) return r;
    }
  }
  return null;
}

// pieces of one segment: { raw, w, inner }; inner holds the text of a double-quoted "$(...)" or "`...`" (a command too)
function piecesOf(seg) {
  const out = [];
  let cur = { raw: [], w: [], inner: [] }, word = null;
  const endWord = () => { if (word !== null) { cur.raw.push(word); cur.w.push(unquote(word)); word = null; } };
  const endPiece = () => { endWord(); if (cur.raw.length || cur.inner.length) out.push(cur); cur = { raw: [], w: [], inner: [] }; };
  for (const [t] of seg.matchAll(SESSION_TOKEN)) {
    if (/^\s/.test(t)) endWord();
    else if (t === '(' || t === ')' || t === '`') endPiece();
    else {
      if (t[0] === '"' && /\$\(|`/.test(t)) cur.inner.push(t.slice(1, t.endsWith('"') && t.length > 1 ? -1 : undefined).replace(/^[^]*?(?:\$\(|`)/, '').replace(/[)`][^)`]*$/, ''));
      word = (word ?? '') + t;
    }
  }
  endPiece();
  return out;
}

// the index of a piece's command word, past VAR=x, shell keywords and wrappers (sudo -u x, env -u X, timeout 5, nohup);
// { shell } when a wrapper opens a shell with no command (sudo -s, sudo -i, doas -s); i = -1 when nothing runs
function commandAt({ raw, w }) {
  let i = 0, shell = null;
  while (i < w.length) {
    const lower = cmdName(raw[i]);
    if (w[i] === '$' && i === w.length - 1 && raw[i] === '$') return { subst: true, i: -1 }; // $( as the command word
    if (ASSIGNMENT.test(w[i]) || SHELL_KEYWORD.has(lower) || LOOP_START.has(lower) && lower !== 'select' || w[i] === '$' || w[i] === '{' || w[i] === '}') { i++; continue; }
    const spec = SESSION_WRAP[lower];
    if (!spec) return { i };
    i++;
    let positional = spec.positional ?? 0;
    for (; i < w.length; i++) {
      const a = w[i];
      if (a === '--') { i++; break; }
      if (lower === 'env' && ASSIGNMENT.test(a)) continue;
      if (!a.startsWith('-') || a === '-') { if (positional > 0) { positional--; continue; } break; }
      if (spec.lookup?.test(a)) return { i: -1 };
      if (spec.shell?.test(a)) shell = `${lower} ${a}`;
      if (spec.opts?.has(a)) i++;
    }
  }
  return shell ? { shell, i: -1 } : { i: -1 };
}

// does a pass-through stage read its input (no file given)?
// PR 104 review B4: grep, sed, head, tail and cut are read option by option, so a file after the pattern, script or count
// is a file (grep foo file | awk); -r with no file searches the folder. tr never takes a file. Unknown: reads (fail closed)
const PASS_ARGS = {
  grep: { val: 'mABCdD', code: 'ef', lval: ['--max-count', '--after-context', '--before-context', '--context', '--devices', '--directories', '--label', '--include', '--exclude', '--exclude-dir', '--color', '--colour', '--binary-files'], lcode: ['--regexp', '--file'] },
  sed: { val: 'l', code: 'ef', lval: ['--line-length'], lcode: ['--expression', '--file'], suffix: 'i' },
  head: { val: 'nc', code: '', lval: ['--lines', '--bytes'], lcode: [], count: true },
  tail: { val: 'ncs', code: '', lval: ['--lines', '--bytes', '--sleep-interval', '--pid', '--max-unchanged-stats'], lcode: [], count: true },
  cut: { val: 'dfcb', code: '', lval: ['--delimiter', '--fields', '--characters', '--bytes', '--output-delimiter'], lcode: [] },
};
PASS_ARGS.egrep = PASS_ARGS.grep; PASS_ARGS.fgrep = PASS_ARGS.grep;
function passOperands(spec, args, onCode) {
  const pos = [];
  let code = false, inPlace = false, firstPos = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { if (firstPos < 0) firstPos = i + 1; pos.push(...args.slice(i + 1)); break; }
    if (spec.count && /^[-+]\d+$/.test(a)) continue; // head -5, tail +5
    if (a.startsWith('--')) {
      let n = a.split('=', 1)[0];
      const optionLength = n.length;
      if (spec === PASS_ARGS.sed && n.length > 2)
        n = spec.lcode.find((flag) => flag.startsWith(n)) ?? n;
      if (spec === PASS_ARGS.sed && n.length > 2 && '--in-place'.startsWith(n)) inPlace = true;
      if (spec.lcode.includes(n)) {
        code = true;
        onCode?.(n, a.includes('=') ? a.slice(optionLength + 1) : args[i + 1], a.includes('=') ? i : i + 1);
      }
      if ((spec.lval.includes(n) || spec.lcode.includes(n)) && !a.includes('=')) i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let c = 1; c < a.length; c++) {
        const ch = a[c];
        if (ch === spec.suffix) { inPlace = true; break; } // sed -i.bak: the rest is the suffix
        if (spec.code.includes(ch)) {
          code = true;
          onCode?.(ch, a.slice(c + 1) || args[i + 1], c + 1 < a.length ? i : i + 1);
        }
        if (spec.val.includes(ch) || spec.code.includes(ch)) { if (c === a.length - 1) i++; break; }
      }
      continue;
    }
    if (firstPos < 0) firstPos = i;
    pos.push(a);
  }
  return { pos, code, inPlace, firstPos };
}

const SED = new Set(['sed']);
// Consume simple addresses, substitutions and commands before looking for a writer.
const SED_TOKEN = /[ \t{};,!$\d~+]+|\/(?:[^/\\\n\[]|\\.)*\/[IMim]*|[sy]([^\w\s\\])(?:(?!\1)[^\\\n\[]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[\dgpIiMm]*|[pPdDgGhHnNxz=]/y;
function sedLineWrites(line, target) {
  if (!/[wW]/.test(line)) return false;
  let at = 0;
  while (at < line.length) {
    SED_TOKEN.lastIndex = at;
    if (!SED_TOKEN.test(line)) break;
    at = SED_TOKEN.lastIndex;
  }
  // The filename or text of these commands extends to the end of the line.
  if (at === line.length || 'rRaic#'.includes(line[at])) return false;
  if ('wW'.includes(line[at])) return target(` ${line.slice(at + 1).trimStart()}`);
  // Unknown syntax: check every possible destination, bounded by the line length.
  let budget = 8 * line.length + 256;
  for (const m of line.slice(at).matchAll(/[wW][ \t]*/g)) {
    const from = at + m.index + m[0].length;
    budget -= line.length - from;
    if (budget < 0 || target(` ${line.slice(from)}`)) return true;
  }
  return false;
}

function sedWritesTo(text, target) {
  if (!/sed/i.test(text.replace(/["'\\`^]/g, ''))) return false;
  return scanCommands(text, SED, (words, i) => {
    if (!isCommandWord(words, i)) return null;
    const scripts = [], args = words.slice(i + 1);
    const { pos, code, inPlace } = passOperands(PASS_ARGS.sed, args, (flag, value) => {
      if (flag === 'e' || flag === '--expression') scripts.push(value ?? '');
    });
    if (!code && pos.length) scripts.push(pos.shift());
    if (inPlace && pos.some((file) => target(` ${file}`))) return true;
    const program = scripts.join('\n');
    return [program, program.replace(/\\\r?\n/g, '')].some((view, i) =>
      (!i || view !== program) && view.split(/\r?\n/).some((line) => sedLineWrites(line, target))) || null;
  }, runnerArg);
}
function passReads(name, args) {
  if (name === 'tee' || name === 'tr') return true;
  if (name === 'dd') return !args.some((a) => /^if=/.test(a));
  if (PASS_FILES.has(name)) return !args.some((a) => a !== '-' && !a.startsWith('-')) || args.includes('-');
  const spec = PASS_ARGS[name];
  if (!spec) return true;
  const { pos, code } = passOperands(spec, args);
  const files = (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'sed') && !code ? pos.slice(1) : pos;
  if (files.includes('-')) return true;
  if (files.length) return false;
  return !((name === 'grep' || name === 'egrep' || name === 'fgrep') && args.some((a) => /^-[A-Za-z]*[rR]/.test(a) && !a.startsWith('--') || a === '--recursive' || a === '--dereference-recursive'));
}

// an interpreter's options: 'session', 'oneshot', or the index of its script word
function interpMode(spec, args) {
  let inter = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-') return 'session';
    if (a === '--') return i + 1 < args.length && !inter ? 'oneshot' : 'session';
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (spec.l.inter?.includes(name)) inter = true;
      else if (spec.l.code?.includes(name)) return inter ? 'session' : 'oneshot';
      else if (spec.l.arg?.includes(name) && !a.includes('=')) i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let c = 1; c < a.length; c++) {
        const ch = a[c];
        if (spec.s.inter.includes(ch)) inter = true;
        else if (spec.s.code.includes(ch)) return inter ? 'session' : 'oneshot';
        else if (spec.s.arg.includes(ch)) { if (c === a.length - 1) i++; break; }
      }
      continue;
    }
    return inter ? 'session' : 'oneshot'; // the script
  }
  return 'session';
}

const isI = (a) => /^-[A-Za-z]*i[A-Za-z]*$/.test(a) && !a.startsWith('--') || /^--interactive(?:=true)?$/.test(a) || /^--stdin(?:=true)?$/.test(a);
// docker or podman exec/compose exec: past its options to the command inside; unknown option = null (fail closed)
function innerAfter(args, from, valued, flags) {
  let i = from;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    const a = args[i];
    if (a === '--') { i++; break; }
    const name = a.split('=')[0];
    if (valued.has(name)) { if (!a.includes('=')) i++; continue; }
    if (flags.test(a)) continue;
    return null;
  }
  return i < args.length ? args.slice(i + 1).join(' ') : null; // args[i] is the container or service
}
const DOCKER_EXEC_ARG = new Set(['-e', '--env', '--env-file', '-u', '--user', '-w', '--workdir', '--detach-keys']);
const DOCKER_EXEC_FLAG = /^(?:-[ditT]+|--detach|--interactive(?:=true)?|--tty|--privileged)$/;
const COMPOSE_EXEC_ARG = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--index']);
const COMPOSE_EXEC_FLAG = /^(?:-[dT]+|--detach|--no-TTY|--no-tty|--privileged|--dry-run)$/;
const COMPOSE_RUN_ARG = new Set([...COMPOSE_EXEC_ARG, '--name', '--entrypoint', '-p', '--publish', '-v', '--volume', '-l', '--label', '--pull', '--cap-add', '--cap-drop']);
const COMPOSE_RUN_FLAG = /^(?:-[dTP]+|--detach|--rm|--no-TTY|--no-tty|--no-deps|--service-ports|--use-aliases|--build|--quiet-pull|--remove-orphans|--dry-run)$/;
const DOCKER_GLOBAL_ARG = new Set(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level', '--url', '--connection']);
const COMPOSE_GLOBAL_ARG = new Set(['-f', '--file', '-p', '--project-name', '--project-directory', '--profile', '--env-file', '--ansi', '--parallel', '--progress']);
const firstWord = (args, from, valued) => {
  for (let i = from; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) return i;
    if (valued.has(a)) i++;
  }
  return -1;
};

// a session's name, or null; inner commands (bash -c, ssh host cmd, docker exec -i c cmd) are read the same way
function judge(name, args, fed, depth, vars = new Map()) {
  if (args[0] === '--version' || args[0] === '--help') return null;
  const inner = (text) => (text === null || !text.trim() ? null : sessionIn(text, fed, depth + 1, vars));
  if (name === 'eval') return inner(args.join(' ')); // B1: eval's words are a command
  if (SESSION_TTY.has(name)) return name; // B3: fed or not
  // #4658 I2: a runner or find -exec starts a command that gets this one's input, so it is judged the same way
  const started = (words) => {
    if (depth >= SESSION_DEPTH) return 'a command nested deeper than the guard reads';
    const word = words[0].replace(/(?<=.)@[^@/]*$/, ''); // node@20 is node
    // a scoped package (@types/node) is not the program its last part names
    return /^@[^/\\]+\/[^/\\]+$/.test(word) ? null : judge(cmdName(word), words.slice(1), fed, depth + 1, vars);
  };
  if (Object.hasOwn(SESSION_RUNNERS, name)) {
    const r = runnerStarts(SESSION_RUNNERS[name], args);
    if (r) return r.words ? started(r.words) : inner(r.text);
  }
  if (name === 'find') {
    for (let i = 0; i < args.length; i++) {
      if (!FIND_RUNS.has(args[i])) continue;
      let end = i + 1;
      while (end < args.length && args[end] !== ';' && args[end] !== '+') end++;
      const hit = end > i + 1 ? started(args.slice(i + 1, end)) : null;
      if (hit) return hit;
      i = end; // each word is read once
    }
    return null;
  }
  if (name === 'read' || name === 'mapfile' || name === 'readarray' || name === 'select') return fed ? null : name;
  if (POSIX_SHELLS.has(name)) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-' || /^-[A-Za-z]*s/.test(a) && !a.startsWith('--')) return fed ? null : `${name} ${a}`;
      if (/^-[A-Za-z]*c/.test(a) && !a.startsWith('--') || a === '--command') return inner(args[i + 1] ?? '');
      if (/^[-+][oO]$/.test(a) || a === '--rcfile' || a === '--init-file') { i++; continue; }
      if (a.startsWith('-') || a.startsWith('+')) continue;
      return null; // a script file
    }
    return fed ? null : name;
  }
  if (name === 'pwsh' || name === 'powershell') {
    if (args.some((a) => /^[-/]noe/i.test(a))) return `${name} -NoExit`;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-') return fed ? null : `${name} -`;
      if (/^[-/](?:c|co|com|comm|comma|comman|command|commandwithargs|cwa|f|fi|fil|file)$/.test(a)) {
        if (args[i + 1] === '-') return fed ? null : `${name} ${args[i]} -`;
        return /^[-/]f/.test(a) ? null : inner(args.slice(i + 1).join(' '));
      }
      if (/^[-/](?:e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/.test(a)) return null;
      if (/^[-/](?:ex|ep|executionpolicy|wd|workingdirectory|o|outputformat|if|inputformat|w|windowstyle|settingsfile|configurationname|configurationfile|custompipename)$/.test(a)) { i++; continue; }
      if (a.startsWith('-') || a.startsWith('/')) continue;
      return null; // a script
    }
    return fed ? null : name;
  }
  if (name === 'cmd') {
    for (let i = 0; i < args.length; i++) {
      if (/^\/k/i.test(args[i])) return 'cmd /k';
      if (/^\/c/i.test(args[i])) return inner([args[i].slice(2), ...args.slice(i + 1)].join(' '));
    }
    return fed ? null : 'cmd';
  }
  if (name === 'su') {
    const c = args.findIndex((a) => a === '-c' || a === '--command');
    if (c >= 0) return inner(args[c + 1] ?? '');
    return fed ? null : 'su';
  }
  if (name === 'ssh') {
    let host = -1;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith('-')) {
        if (/^-[A-Za-z]*[nfN]/.test(a)) return null; // no input (-n, -f) or no command (-N)
        if (/^-[A-Za-z]*[BbcDEeFIiJLlmOopQRSWw]$/.test(a)) i++;
        continue;
      }
      host = i;
      break;
    }
    if (host < 0) return null;
    const rest = args.slice(host + 1).join(' ');
    return rest.trim() ? inner(rest) : fed ? null : 'ssh';
  }
  if (name === 'docker' || name === 'podman' || name === 'nerdctl' || name === 'docker-compose' || name === 'podman-compose') {
    let s = name.endsWith('compose') ? -1 : firstWord(args, 0, DOCKER_GLOBAL_ARG);
    let compose = name.endsWith('compose');
    if (s >= 0 && args[s] === 'compose') { compose = true; }
    if (compose) {
      const c = firstWord(args, s + 1, COMPOSE_GLOBAL_ARG);
      if (c < 0) return null;
      const sub = args[c];
      if (sub === 'attach') return `${name} compose attach`;
      if (sub !== 'exec' && sub !== 'run') return null;
      if (args.slice(c + 1).some((a) => /^(?:-i|--interactive)=false$/.test(a))) return null;
      const r = innerAfter(args, c + 1, sub === 'exec' ? COMPOSE_EXEC_ARG : COMPOSE_RUN_ARG, sub === 'exec' ? COMPOSE_EXEC_FLAG : COMPOSE_RUN_FLAG);
      return r === null ? `${name} compose ${sub}` : inner(r);
    }
    if (s < 0) return null;
    const sub = args[s], opts = args.slice(s + 1);
    if (sub === 'attach') return `${name} attach`;
    if (sub === 'start') return opts.some((a) => isI(a)) && opts.some((a) => /^-[A-Za-z]*a|^--attach/.test(a)) ? `${name} start -ai` : null;
    if (sub !== 'exec' && sub !== 'run' && sub !== 'create') return null;
    if (!opts.some((a) => isI(a))) return null; // no -i: the command inside gets no input
    if (sub !== 'exec') return `${name} ${sub} -i`;
    const r = innerAfter(args, s + 1, DOCKER_EXEC_ARG, DOCKER_EXEC_FLAG);
    return r === null ? `${name} exec -i` : inner(r);
  }
  if (name === 'kubectl' || name === 'oc') {
    const s = firstWord(args, 0, new Set(['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-s', '--server']));
    if (s < 0) return null;
    const sub = args[s], dd = args.indexOf('--', s);
    const opts = args.slice(s + 1, dd < 0 ? undefined : dd);
    if (sub !== 'exec' && sub !== 'attach' && sub !== 'run' && sub !== 'debug') return null;
    if (!opts.some((a) => isI(a))) return null;
    if (sub !== 'exec' || dd < 0) return `${name} ${sub} -i`;
    return inner(args.slice(dd + 1).join(' ')) ;
  }
  if (fed) return null;
  if (SESSION_ALWAYS.has(name)) return name;
  if (name === 'git') {
    const w = ['git', ...args], j = gitSub(w, 0), spec = GIT_INTERACTIVE[w[j]];
    if (spec) {
      for (const a of w.slice(j + 1)) {
        if (a === '--') break;
        if (a.startsWith('--') ? spec[1].includes(a.split('=')[0]) : /^-[A-Za-z]+$/.test(a) && [...a.slice(1)].some((c) => spec[0].includes(c))) return `git ${w[j]} ${a}`;
      }
    }
    return null;
  }
  if (name === 'crontab') return args.some((a) => /^-[A-Za-z]*e/.test(a)) ? 'crontab -e' : null;
  const interp = INTERP_OF(name);
  if (interp) {
    if (interpMode(SESSION_INTERP[interp], args) === 'session') return name;
    const module = interp === 'python' ? pythonModule(args) : null; // #4658 I1
    if (module && REPL_MODULES.has(module)) return `${name} -m ${module}`;
    const code = args.join(' ');
    return SPAWNS_SHELL.test(code) || CODE_OPENS[interp]?.test(code) ? `${name} code that opens a shell, REPL or debugger` : null;
  }
  if (name === 'deno' || name === 'bun') {
    const sub = args.find((a) => !a.startsWith('-'));
    if (sub === 'repl' || (name === 'deno' && sub === undefined)) return `${name}${sub ? ` ${sub}` : ''}`;
    // #4658: code given on the command line is read like Node's
    const code = args.some((a) => /^(?:-e|-p|--eval|--print|eval)(?:=|$)/.test(a)) ? args.join(' ') : '';
    return SPAWNS_SHELL.test(code) || CODE_OPENS.node.test(code) ? `${name} code that opens a shell or REPL` : null;
  }
  if (SESSION_CLIENT[name]) return args.includes('-') || !args.some((a) => SESSION_CLIENT[name].test(a)) ? name : null;
  const pos = SESSION_POSITIONAL[name];
  if (pos) {
    let count = 0;
    for (let i = 0; i < args.length; i++) {
      if (pos.exit.test(args[i])) return null;
      if (pos.arg.has(args[i])) { i++; continue; }
      if (!args[i].startsWith('-')) count++;
    }
    return count >= pos.need ? null : name;
  }
  if (name === 'xargs') return args.some((a) => /^(?:-a|--arg-file)(?:=|$)/.test(a) || /^-a./.test(a)) ? null : 'xargs';
  if (name === 'awk' || name === 'gawk' || name === 'mawk' || name === 'nawk') {
    let prog = false, files = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-f' || a === '-e' || a === '--file' || a === '--source') { prog = true; i++; continue; }
      if (a === '-F' || a === '-v' || a === '--assign' || a === '--field-separator') { i++; continue; }
      if (a.startsWith('-') && a !== '-') continue;
      if (!prog) { prog = true; continue; }
      if (a === '-') return name;
      files++;
    }
    return files ? null : name;
  }
  if (name === 'socat') return args.some((a) => a === '-' || /^(?:stdin|stdio|readline|-)(?:[,:]|$)/i.test(a)) ? 'socat' : null;
  return null;
}

// #4776: Git Bash drops every carriage return, quoted ones too, in -c text, a script file and stdin, so a word split by
// one runs. Text holding any is judged without them as well as as written, never instead: PowerShell ends a line at one
// the braced variable at..j ($ to }) as these readings write it: a plain name (${HOME}, ${env:PATH}, ${VPS}) as it is, so the rules
// that know such names (the lead's deploy host, the $HOME/ exemption) read it as they did; any other name, which can hold a quote,
// a line end or @' (R2: under no shell named they refused must-pass bash), $v
const bracedName = (text, at, j) => (/^[A-Za-z_][\w:]{0,200}$/.test(text.slice(at + 2, j)) ? text.slice(at, j + 1) : '$v');
// every ${...} written $v, quotes or not (a } a backtick escapes does not close it); a ${ with no } leaves the rest as it is. One pass
function bracedAll(text) {
  let out = '', i = 0;
  for (let at; (at = text.indexOf('${', i)) >= 0;) {
    let j = at + 2;
    for (; j < text.length && text[j] !== '}'; j++) if (text[j] === '`') j++;
    if (j >= text.length) break;
    out += text.slice(i, at) + bracedName(text, at, j);
    i = j + 1;
  }
  return out + text.slice(i);
}
// #6675: a PowerShell braced variable's name is any text up to the first } that no backtick escapes, quotes, @' and line ends
// included, so ${@'<LF>} and ${<LF>'@} are two variables, not a here-string around the statement between them. Each is written
// $v, as PowerShell reads it. A ${ in a single-quoted string, a here-string or a comment is text there, so those are copied as
// they are (a ${ in a double-quoted string is a variable). One pass
function psBraced(text) {
  let out = '', i = 0, dq = false; // dq: inside a double-quoted string, where only ${ }, a backtick and the closing " count
  const n = text.length;
  const copyTo = (end) => { out += text.slice(i, end); i = end; };
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      dq = !dq;
      out += c;
      i++;
    } else if (dq && c !== '`' && c !== '$') {
      out += c;
      i++;
    } else if (c === '@' && (text[i + 1] === "'" || text[i + 1] === '"') && /^[ \t]*\r?\n/.test(text.slice(i + 2, i + 2 + ARGS))) {
      // a here-string: text to a line that starts with its closer
      const close = text.indexOf(`\n${text[i + 1]}@`, i + 2);
      copyTo(close < 0 ? n : close + 3);
    } else if (c === "'") {
      let j = i + 1;
      for (; j < n; j++) if (text[j] === "'") { if (text[j + 1] === "'") j++; else break; }
      copyTo(Math.min(n, j + 1));
    } else if (c === '#' && (i === 0 || /[\s;|&(]/.test(text[i - 1]))) {
      const end = text.indexOf('\n', i);
      copyTo(end < 0 ? n : end);
    } else if (c === '<' && text[i + 1] === '#') {
      const end = text.indexOf('#>', i + 2);
      copyTo(end < 0 ? n : end + 2);
    } else if (c === '`') {
      copyTo(Math.min(n, i + 2));
    } else if (c === '$' && text[i + 1] === '{') {
      let j = i + 2;
      for (; j < n && text[j] !== '}'; j++) if (text[j] === '`') j++;
      out += j < n ? bracedName(text, i, j) : '$v';
      i = Math.min(n, j + 1);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
// #6911: bash drops a backslash-newline (one not itself escaped) before it splits words, so gi<backslash-newline>t is git: under bash
// and with no shell named, the text is judged joined too, never instead. PowerShell keeps a backslash as a plain character
const LINE_JOIN = /(?<!\\)((?:\\\\)*)\\\r?\n/g;
// #6968: outside a single-quoted string PowerShell's backtick escapes the next character, so `' and `" there are no quotes;
// bash pairs them with the next quote and hides the statements between. One pass: in '...' a backtick is plain
const PS_ESCAPED_QUOTE = /\x60['"\u2018-\u201f]/;
const PS_SQ = /['\u2018-\u201b]/, PS_DQ = /["\u201c-\u201f]/;
// eqComment: whether a # right after = starts a comment. It does after the operator ($x =#...), not inside an argument word (a=#...),
// and a scan cannot tell the two apart, so readings() reads both ways (PR 589 review)
function psEscapedQuotes(text, eqComment = true) {
  let out = '', from = 0, q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { if (PS_SQ.test(c)) q = null; continue; }
    // a here-string (@' or @" where a token starts, then only blanks to the line end) is text up to a line that starts with '@ or "@:
    // a lone quote in it opens nothing (PR 589 review). None closing it is a parse error there: nothing runs, bash's reading is enough
    if (q === null && c === '@' && (text[i + 1] === "'" || text[i + 1] === '"') && (i === 0 || /[\s;|&(){},=]/.test(text[i - 1]))) {
      let e = i + 2;
      while (text[e] === ' ' || text[e] === '\t' || text[e] === '\r') e++;
      if (text[e] === '\n') {
        const close = text.indexOf(`\n${text[i + 1]}@`, e);
        if (close < 0) return text;
        i = close + 2;
        continue;
      }
    }
    if (c === '\x60') {
      if (PS_SQ.test(text[i + 1] ?? '') || PS_DQ.test(text[i + 1] ?? '')) { out += text.slice(from, i) + '__'; from = i + 2; }
      i++;
      continue;
    }
    if (q === '"') { if (PS_DQ.test(c)) q = null; continue; }
    // a comment's quotes are no quotes (# it's): # where a token starts runs to the line's end, <# to #>
    if (c === '#' && (i === 0 || /[\s;|&(){},]/.test(text[i - 1]) || (eqComment && text[i - 1] === '='))) { i = text.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '<' && text[i + 1] === '#') { i = text.indexOf('#>', i + 2); if (i < 0) break; i++; continue; }
    if (PS_SQ.test(c)) q = "'"; else if (PS_DQ.test(c)) q = '"';
  }
  // a quote still open is a PowerShell parse error: nothing runs there, so bash's reading alone is enough
  // ("`pwd`/`date`" spelled "`pwd`/`date__ would read the tail as an open bash quote)
  if (!out || q) return text;
  if (!text.includes('<<')) return out + text.slice(from);
  // each pair keeps its length, so a heredoc bash reads in this spelling has the same offsets in text: its body goes back
  // as written (a script's own `" stays its own). A << only a backtick-quote hid is in a string here, never a heredoc
  let read = out + text.slice(from);
  const docs = [];
  replaceHeredocs(read, (seg) => seg, docs);
  for (const d of docs) read = read.slice(0, d.nl + 1) + text.slice(d.nl + 1, d.end) + read.slice(d.end);
  return read;
}
// #6947: PowerShell passes an expression's value as the argument: Get-Content ('.e'+'nv') reads .env. Its literal expressions are folded:
// quoted pieces joined by +, a quoted literal in ( ) or $( ) unwrapped, a $('x') in a double-quoted string put in its place. A double-quoted
// piece with a $ or backtick is no literal. Each pass is linear (every pattern steps over a quoted run once); three passes fold a nesting
const PS_LITERAL = String.raw`'[^'\n]*'|"[^"$\x60\n]*"`;
const PS_CONCAT = new RegExp(String.raw`(?:${PS_LITERAL})(?:[ \t]*\+[ \t]*(?:${PS_LITERAL}))+`, 'g');
const PS_LITERAL_PIECE = new RegExp(PS_LITERAL, 'g');
// not a call's parentheses (.Invoke('x')), nor the group iex runs: #6628 spells a [scriptblock]::Create as iex and knows where
// each stood by the exact text, so iex ('x') unwrapped loses that a variable set to it holds a script block
// (the iex is looked for at a match only: a lookbehind over blanks is tried at every position, quadratic on a long blank run)
const PS_GROUP = new RegExp(String.raw`(?<![\w\])])\$?\([ \t]*(${PS_LITERAL})[ \t]*\)`, 'g');
function unwrapGroup(all, literal, at, text) {
  let k = at;
  while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
  return k >= 3 && /^iex$/i.test(text.slice(k - 3, k)) && !/[\w-]/.test(text[k - 4] ?? '') ? all : literal;
}
// a single-quoted string is stepped over whole (returned as it is), so a " inside one never starts a scan (PR 557 review: quadratic)
const PS_SUB_IN_STRING = /'[^'\n]*'|"((?:[^"$\x60\n]|\$\([ \t]*'[^'\n]*'[ \t]*\))*)"/g;
const PS_SUB = /\$\([ \t]*'([^'\n]*)'[ \t]*\)/g;
function joinedLiteral(all) {
  const value = all.match(PS_LITERAL_PIECE).map((p) => p.slice(1, -1)).join('');
  return !value.includes("'") ? `'${value}'` : !value.includes('"') ? `"${value}"` : all;
}
function psFolded(text) {
  let t = text;
  for (let k = 0; k < 3; k++) t = t.replace(PS_SUB_IN_STRING, (all, body) => (body === undefined ? all : `"${body.replace(PS_SUB, '$1')}"`)).replace(PS_CONCAT, joinedLiteral).replace(PS_GROUP, unwrapGroup);
  return t;
}
// #6951: a quoted run as bash pairs it; one left open runs to the end (the closing quote optional), so no quote restarts a scan
const DQ_OR_SQ = /'[^']*'?|"(?:\\[\s\S]|[^"\\])*"?/g;
// #7004: bash ends a backtick substitution at the next unescaped backtick, whatever quote is open inside it: in a `'` b the
// substitution fails on its lone quote and the line still runs, as do the lines after. Read with each such substitution (one
// holding a quote, outside single quotes) spelled as a plain word of its length, so a quote in it no longer pairs with one on a
// later line. A word, not an empty substitution: that reads as a name the shell fills in (#6622, #5161 rows). One pass: linear
// a quote the body itself leaves open (an odd count of one kind, escaped ones aside): only then can it pair with a later one
function unpairedQuote(body) {
  const plain = body.replace(/\\[\s\S]/g, '');
  return (plain.split("'").length - 1) % 2 === 1 || (plain.split('"').length - 1) % 2 === 1;
}
function bashBackticksBlanked(text) {
  let out = '', from = 0, q = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '\x60') {
      let j = i + 1;
      while (j < text.length && text[j] !== '\x60') j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) break; // never closed: bash refuses the line
      if (unpairedQuote(text.slice(i + 1, j))) { out += text.slice(from, i) + text.slice(i, j + 1).replace(/[^\n]/g, '_'); from = j + 1; }
      i = j;
      continue;
    }
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') q = c;
  }
  return from ? out + text.slice(from) : text;
}
// #7170: Start-Process (saps, start) hands its -ArgumentList, or its second positional argument, to the program it starts, a list
// joined with spaces: Start-Process cmd -ArgumentList '/c gh pr merge 5' runs cmd /c gh pr merge 5. psLaunched spells each launch
// that starts a statement as that program typed with those words. A launch with a parameter it does not know, or a value it cannot
// read (a variable's list, a subexpression, a backtick), is left as written; psLaunchUnread refuses such a launch of a shell or
// a guarded tool (R2). Each launch is read once, and the scan goes on past where it stopped, so the work is linear
const PS_LAUNCH_WORD = String.raw`(?<=(?:^|[\n;|&({]|\$[\w:]+[ \t]*=)[ \t]*(?:\.[ \t]+)?)(?:microsoft\.powershell\.management\\)?(?:start-process|saps|start)(?![\w.=-])`;
const PS_LAUNCHER = new RegExp(PS_LAUNCH_WORD, 'i');
const PS_LAUNCH_AT = new RegExp(PS_LAUNCH_WORD, 'gi');
// one item: '..' ('' is a quote), ".." with no backtick, @(..), or a bare word; then a comma for the next item of a list
const PS_LAUNCH_ITEM = /[ \t]*(?:'((?:[^'\n]|'')*)'|"([^"\n\x60]*)"|@\(([^)\n]*)\)|([^\s;|&'"(),{}\x60]+))/y;
const PS_LAUNCH_COMMA = /[ \t]*,/y;
const PS_LAUNCH_END = /[ \t]*(?:$|[\n;|&)}])/y;
// Start-Process's own, then PowerShell's common parameters
const PS_LAUNCH_SWITCH = ['wait', 'passthru', 'nonewwindow', 'loaduserprofile', 'usenewenvironment', 'whatif', 'confirm', 'verbose', 'debug'];
const PS_LAUNCH_VALUE = ['workingdirectory', 'verb', 'windowstyle', 'redirectstandardoutput', 'redirectstandarderror', 'redirectstandardinput', 'credential',
  'erroraction', 'errorvariable', 'warningaction', 'warningvariable', 'informationaction', 'informationvariable', 'outvariable', 'outbuffer',
  'pipelinevariable', 'progressaction'];
const psItemText = (m) => (m[1] !== undefined ? m[1].replaceAll("''", "'") : m[2] ?? m[4]);
// the launch whose words start at `at`: { end, text, file, dyn } (text null when it cannot be read; dyn when a word holds a $)
function psLaunch(text, at) {
  let i = at, file = null, args = null, dyn = false;
  const fail = (end) => ({ end, text: null, file, dyn });
  const list = (from) => {
    const items = [];
    let i = from, held = false;
    for (;;) {
      PS_LAUNCH_ITEM.lastIndex = i;
      const m = PS_LAUNCH_ITEM.exec(text);
      if (!m) return null;
      i = PS_LAUNCH_ITEM.lastIndex;
      if (m[3] !== undefined) {
        // @('a', 'b'): its quoted or bare elements
        for (const e of m[3].split(',')) {
          const q = /^\s*(?:'((?:[^']|'')*)'|"([^"\x60$]*)"|([^\s'"$\x60]+))\s*$/.exec(e);
          if (!q) return null;
          items.push(q[1] !== undefined ? q[1].replaceAll("''", "'") : q[2] ?? q[3]);
        }
      } else items.push(psItemText(m));
      if ((m[2] ?? m[4] ?? '').includes('$')) held = true;
      PS_LAUNCH_COMMA.lastIndex = i;
      if (!PS_LAUNCH_COMMA.test(text)) return { items, end: i, held };
      i = PS_LAUNCH_COMMA.lastIndex;
    }
  };
  const is = (full, n) => n.length > 0 && full.startsWith(n);
  for (;;) {
    PS_LAUNCH_END.lastIndex = i;
    if (PS_LAUNCH_END.test(text)) break;
    const v = list(i);
    if (!v) return fail(i);
    // a parameter: -Name, -Name: before its value, or -Name:value glued (-NoNewWindow:$true)
    const word = v.items.length === 1 && /^[ \t]*-/.test(text.slice(i, v.end)) ? /^-([a-z]+)(?::(.*))?$/is.exec(v.items[0]) : null;
    if (word) {
      const n = word[1].toLowerCase(), glued = word[2] || null;
      const value = (from) => (glued === null ? list(from) : { items: [glued], end: from, held: glued.includes('$') });
      if (n === 'args' || is('argumentlist', n) || n === 'path' || n === 'pspath' || is('filepath', n)) {
        const got = value(v.end);
        if (!got) return fail(v.end);
        if (n === 'args' || is('argumentlist', n)) args = got.items;
        else if (got.items.length === 1) file = got.items[0];
        else return fail(got.end);
        dyn ||= got.held;
        i = got.end;
      } else if (PS_LAUNCH_SWITCH.some((s) => is(s, n))) {
        if (glued !== null && !/^\$(?:true|false)$/i.test(glued)) return fail(v.end);
        i = v.end;
      } else if (PS_LAUNCH_VALUE.some((s) => is(s, n))) {
        const got = value(v.end);
        if (!got) return fail(v.end);
        i = got.end;
      } else return fail(v.end);
      continue;
    }
    // positional: the program, then its argument list
    if (file === null) {
      if (v.items.length !== 1) return fail(v.end);
      file = v.items[0];
    } else if (args === null) args = v.items;
    else return fail(v.end);
    dyn ||= v.held;
    i = v.end;
  }
  if (!file) return fail(i);
  const program = /\s/.test(file) ? `"${file}"` : file;
  return { end: i, text: args ? `${program} ${args.join(' ')}` : program, file, dyn };
}
// R2 on PR 681: what the guard cannot read is refused. A launch it cannot spell out, or whose words hold a variable, is refused
// when its program is a shell, gh, git or az, or is not known. Only launches outside quotes: text naming one is no launch. Quotes
// are paired the bash way and the PowerShell way, and a launch either leaves bare counts ("x\"; saps ... is one in PowerShell).
// A double-quoted PowerShell string holding $( is code there, so it is not blanked
const PS_LAUNCH_RISKY = /^(?:cmd|powershell|pwsh|bash|sh|wsl|gh|git|az)$/;
const PS_LAUNCH_UNREAD = 'a Start-Process (saps, start) of a shell, gh, git or az, or of a program the guard cannot read, whose words it cannot read (a variable, a parameter it does not know): write the command out, or give the launch its program and quoted arguments';
const psLaunchRisky = (file) => {
  const base = String(file ?? '').split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  return !base || /[$\x60(]/.test(base) || PS_LAUNCH_RISKY.test(base);
};
const PS_QUOTED_AT = /'(?:[^']|'')*'|"(?:[^"\x60]|\x60[\s\S]|"")*"/y;
const PS_DQ_BODY = /(?:[^"\x60]|\x60[\s\S]|"")*/y;
const psBlankKeep = (t) => replaceQuoted(t, (s) => (s[0] === '"' && s.includes('$(') ? s : s[0] + ' '.repeat(Math.max(0, s.length - 2)) + s[s.length - 1]), PS_QUOTED_AT, PS_DQ_BODY);
function psLaunchUnread(text) {
  return PS_LAUNCHER.test(text) && (launchUnreadIn(text, blankKeep(text)) || launchUnreadIn(text, psBlankKeep(text)));
}
function launchUnreadIn(text, bare) {
  let skip = 0;
  for (const m of bare.matchAll(PS_LAUNCH_AT)) {
    if (m.index < skip) continue;
    const launch = psLaunch(text, m.index + m[0].length);
    skip = Math.max(launch.end, m.index + m[0].length);
    if ((launch.text === null || launch.dyn) && psLaunchRisky(launch.file)) return true;
  }
  return false;
}
function psLaunched(text) {
  let out = '', from = 0, skip = 0;
  for (const m of text.matchAll(PS_LAUNCH_AT)) {
    if (m.index < skip) continue;
    const launch = psLaunch(text, m.index + m[0].length);
    skip = Math.max(launch.end, m.index + m[0].length);
    if (launch.text === null) continue;
    out += text.slice(from, m.index) + launch.text;
    from = launch.end;
  }
  return from ? out + text.slice(from) : text;
}
// #5250, #5252: bash reads no quote in a heredoc body, but the rules that pair quotes did: it's in a body paired with a later 'x', and the lines
// between (an export of a seat variable, a gh merge) were read as quoted text. This reading leaves each body that holds a quote out (its end line
// stays), and is judged BESIDE the command as written, which holds every body and is judged as before (PR 325: no body is masked), so it can only
// add refusals. The delimiter is read as bash reads it: the whole word after << or <<-, up to a blank or an operator, quotes and backslashes removed
// (END-X, E"O"F, 'E.F', 1, '' ended by an empty line). A word that cannot be read that way (a $, a backtick, an unclosed quote) fails closed: from
// that header on, no quote is a quote, so nothing after it is read as quoted text. One pass over the lines, each read once
const HERE_WORD = /<<(-?)[ \t]*((?:'[^'\n]*'|"[^"$\x60\\\n]*"|\\\S|[^\s;&|<>()'"\\$\x60])*)(['"$\x60]?)/y;
// the word as bash takes it, part by part: '...' keeps its content as written (a backslash or a " stays), "..." keeps its content, a backslash and
// the character after it give that character, and bare text stays as written
const WORD_PART = /'([^']*)'|"([^"]*)"|\\(\S)|([^'"\\]+)/g;
const heredocWord = (raw) => Array.from(raw.matchAll(WORD_PART), (p) => p[1] ?? p[2] ?? p[3] ?? p[4]).join('');
function withoutQuotedBodies(text) {
  if (!text.includes('<<') || !/["']/.test(text)) return [text];
  const lines = text.split('\n');
  // quoted[i]: does a quote stand on line i or after it (a body's quote hides something only if one follows the body)
  const quoted = new Uint8Array(lines.length + 1);
  for (let i = lines.length - 1; i >= 0; i--) quoted[i] = quoted[i + 1] || /["']/.test(lines[i]) ? 1 : 0;
  const out = [];
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    if (!line.includes('<<')) continue;
    const delims = [];
    for (let from = line.indexOf('<<'); from >= 0; from = line.indexOf('<<', from + 2)) {
      if (line[from + 2] === '<' || line[from - 1] === '<') continue; // a here-string, or the rest of <<<
      HERE_WORD.lastIndex = from;
      const m = HERE_WORD.exec(line);
      if (!m) continue;
      if (m[3] || /[$\x60]/.test(m[2])) // fail closed: nothing after this header is read as quoted text
        return [text, out.join('\n') + '\n' + lines.slice(i + 1).join('\n').replace(/["']/g, ' ')];
      delims.push({ tabs: m[1] === '-', word: heredocWord(m[2]) });
      from = HERE_WORD.lastIndex - 2;
    }
    let j = i + 1;
    for (const d of delims) {
      const from = j;
      while (j < lines.length && (d.tabs ? lines[j].replace(/^\t+/, '') : lines[j]) !== d.word) j++;
      const body = lines.slice(from, j);
      // the end line stays (a script reader takes the word as the end of its text), unless a quote stands in it (E"F): that
      // quote is no shell quote either, and would pair with a later one
      const gone = j < lines.length && quoted[j + 1] && /["']/.test(lines[j]);
      if (j < lines.length && quoted[j + 1] && (gone || body.some((b) => /["']/.test(b)))) { changed = true; if (!gone) out.push(lines[j]); j++; }
      else { for (const b of body) out.push(b); if (j < lines.length) out.push(lines[j++]); } // (not push(...body): a large body passes the argument limit, R3 on PR 733)
    }
    i = j - 1;
  }
  return changed ? [text, out.join('\n')] : [text];
}
function readings(text, shell, smart = shell === 'powershell') {
  const read = text.includes('\r') ? [text, text.replaceAll('\r', '')] : [text];
  // #5250, #5252: and with each heredoc body that holds a quote left out (PowerShell has no heredoc: its line is read as written)
  if (shell !== 'powershell' && text.includes('<<')) read.push(...read.flatMap((r) => withoutQuotedBodies(r).slice(1)));
  // #6919: PowerShell takes a smart quote for a plain one of its kind, to open and to close, so its line is also judged with
  // them spelled plain: every rule (the lead-only ones, the seat variables) then sees where its quotes really end
  if (smart && PS_QUOTE.test(text)) read.push(...read.map((r) => r.replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201f]/g, '"')));
  // #6951: nor does PowerShell read a backslash as an escape: in "a\" ; cmd ; echo \"b" the string ends at the first \", and cmd runs.
  // Where the line is PowerShell or no shell is named, it is also judged with each \" spelled ", so every rule sees where the quote ends
  // (the backslash dropped, not replaced: a character glued to a name changes what the name is)
  // Only inside a double-quoted run as bash pairs it: a single-quoted one is stepped over whole (one pass, linear; PR 556 review)
  if (shell !== 'bash' && text.includes('\\"')) {
    const ended = read.map((r) => r.replace(DQ_OR_SQ, (q) => (q[0] === '"' ? q.replaceAll('\\"', '"') : q))).filter((r, i) => r !== read[i]);
    read.push(...ended);
  }
  // #7004: where the line is bash or no shell is named, also with a backtick body that holds a quote blanked (bashBackticksBlanked)
  if (shell !== 'powershell' && text.includes('\x60')) read.push(...read.map(bashBackticksBlanked).filter((r, i) => r !== read[i]));
  // #6968: and with each backtick-escaped quote outside a single-quoted string spelled as two plain characters
  if (smart && PS_ESCAPED_QUOTE.test(text)) {
    const more = new Set(read.flatMap((r) => [psEscapedQuotes(r), psEscapedQuotes(r, false)]));
    read.push(...[...more].filter((r) => !read.includes(r)));
  }
  // #6947: where the line is not bash, also with PowerShell's literal expressions folded to their values (psFolded)
  if (shell !== 'bash' && /[+(]/.test(text)) read.push(...read.map(psFolded).filter((r, i) => r !== read[i]));
  // #7170: and with each Start-Process (saps, start) spelled as the program it starts, typed with its argument list (psLaunched)
  if (shell !== 'bash' && PS_LAUNCHER.test(text)) read.push(...read.map(psLaunched).filter((r, i) => r !== read[i]));
  // #6675: and with PowerShell's braced variables read out, beside, never instead: once as PowerShell pairs quotes, and once with every
  // ${...} read out wherever it stands (R2: a quote psBraced reads otherwise, a curly one or one inside $( ), must not hide a pair).
  // Only where the line may be PowerShell (smart: evaluate() under powershell or no shell named; R2: under bash they refused must-pass
  // bash such as ssh "${VPS}" and "${HOME}/.ssh/k"); callers that judge script text pass nothing
  const all = smart && text.includes('${') ? [...new Set([...read, ...read.map(psBraced), ...read.map(bracedAll)])] : read;
  const out = shell === 'powershell' || !/\\\r?\n/.test(text) ? all : [...new Set([...all, ...all.map((r) => r.replace(LINE_JOIN, '$1'))])];
  // fedPayloads refuses any process substitution these readings cannot place.
  return out.some((r) => r.includes('>(') || r.includes('<(')) ? [...out, ...out.flatMap((r) => procSubReadings(r) ?? [])] : out;
}

// #4803: bash takes a redirect anywhere in a command. One before the command word was read as the command, and the & in
// one (2>&1, &>log) cut the command in two. Text holding a redirect is judged without them too, never instead. << (a
// heredoc) stays. Messages and heredoc data are dropped first: which text is data depends on the redirect (cat > notes
// <<EOF writes its text away). Two readings, since neither is enough: one counts no quotes, so it holds after text that
// throws the count off; one counts them as bash does, into quoted command strings, so a target glued from any pieces
// ("my "log) is one word. A line continuation is also read joined
// a file descriptor of any length: digits are tried from the start of their run only, so a long run is read once
const REDIRECT_MARK = String.raw`(?:(?<!\d)\d+|\*|&|\{[A-Za-z_]\w*\})?(?:<<<|>>|>\||<>|>&|<&|>|(?<!<)<(?![<#(]))&?[ \t]*`;
// part of a target: a substitution (bounded, so the scan stays linear), an escape or a plain character (\x60: a backtick)
const TARGET_PART = String.raw`\$\{[^{}\n]{0,200}\}|\$\([^()\n]{0,200}\)|[<>]\([^()\n]{0,200}\)|\x60[^\x60\n]{0,200}\x60|\\[\s\S]|[^\s"'\x60\\;&|<>(){}]`;
// with no quote count, a quoted part is one where its closing quote ends the word, or a short one with no blank or separator
const LOOSE_QUOTED = String.raw`"(?:\\.|[^"\\\n])*"(?=[\s;&|)]|$)|'[^'\n]*'(?=[\s;&|)]|$)|'[^'\s;&|()<>]{0,200}'|"[^"\\\s;&|()<>$\x60]{0,200}"`;
const REDIRECT = new RegExp(`${REDIRECT_MARK}(?:${LOOSE_QUOTED}|${TARGET_PART})+`, 'g');
const SHELL_NEXT = String.raw`('[^']*'|"(?:\\[\s\S]|[^"\\])*")|\\[\s\S]|${REDIRECT_MARK}`;
const CASE_WORD = /(?<![\w.-])case(?![\w.-])/y; // case.txt and my.case are names
// where the redirect target at i ends, read as one shell word: quotes, $( ), ${ }, <( ), >( ) and backticks nest. -1: it
// does not close. -2: a substitution holds what this count cannot follow (case, a comment, a heredoc). powershell: the
// backtick is the escape and a backslash is plain. One pass
function wordEnd(text, i, powershell, hereString = false) {
  const quotedInput = hereString && !powershell && text[i] === '"';
  const open = []; // what each open quote or bracket waits for
  if ((text[i] === '<' || text[i] === '>') && text[i + 1] === '(') { open.push(')'); i += 2; }
  for (; i < text.length; i++) {
    const c = text[i], want = open[open.length - 1];
    if (want === "'") { if (c === "'") open.pop(); continue; }
    if (c === (powershell ? '`' : '\\')) { i++; continue; }
    if (want === "$'") { if (c === "'") open.pop(); continue; }
    if (c === '`' && !powershell) { if (want === '`') open.pop(); else open.push('`'); continue; }
    if (c === '$') {
      const next = text[i + 1];
      if (next === '(') { open.push(')'); i++; } else if (next === '{') { open.push('}'); i++; } else if (next === "'" && want !== '"') { open.push("$'"); i++; }
      continue;
    }
    if (c === '"') { if (want === '"') open.pop(); else open.push('"'); continue; }
    if (want === '"') continue;
    if (c === "'") { open.push("'"); continue; }
    if (want === ')') {
      CASE_WORD.lastIndex = i;
      // Only the substitution supplying stdin gets this reading. A computed filename still fails closed.
      if (c === '<' && quotedInput && open.length === 2 && open[0] === '"' && text.startsWith('<<<', i) && text[i + 3] !== '<') { i += 2; continue; }
      if ((c === '#' && /[\s;&|()]/.test(text[i - 1])) || (c === '<' && text[i + 1] === '<') || CASE_WORD.test(text)) return -2;
      if (c === ')') open.pop(); else if (c === '(') open.push(')');
      continue;
    }
    if (want === '}') { if (c === '}') open.pop(); else if (c === '{') open.push('}'); continue; }
    if (want === '`') continue;
    if (/[\s;&|<>()]/.test(c)) break;
  }
  return open.length ? -1 : Math.min(i, text.length);
}
// #4825: a string can reach a shell after any options, by <<< or down a pipe, so no option is read: a quoted target
// that cannot be placed refuses where its command, or a later one in its pipeline, names a shell (POSIX_SHELLS, ssh or
// eval; in any case)
const SHELL_NAMED = new RegExp(`(?<![\\w.-])(?:${[...POSIX_SHELLS, 'ssh', 'eval'].join('|')})(?:\\.exe)?(?![\\w.-])`, 'i');
// as written, and with quotes and backslashes taken out, so a split name is seen and a Windows path still is
const namesShell = (text) => SHELL_NAMED.test(text) || SHELL_NAMED.test(text.replace(/["'\\]/g, ''));
const NAME_OVERLAP = 64; // a name split over quotes is looked for this far back
// follows the commands of a pipeline through the unquoted text, to tell when a string lost inside one reaches a shell
// (lost.handed). Each character is looked at once, plus the overlap at each call
function pipelines(text, lost) {
  let from = 0, checked = 0, lostEnd = 0, named = false, held = false;
  // names are read only while a lost string waits for a shell, so a text that loses nothing costs nothing. The look back
  // for a split name stops at the last lost string: its own words are never read
  const look = (to) => {
    if (!held || to <= checked) return;
    if (!named) named = namesShell(text.slice(Math.max(from, lostEnd, checked - NAME_OVERLAP), to));
    checked = to;
    if (named) lost.handed = true;
  };
  return {
    look,
    gap(start, end) {
      if (end <= start) return;
      const piece = text.slice(start, end);
      if (!/[;&\n|]/.test(piece)) return;
      for (const s of piece.matchAll(/\|\||&&|\|&|[;&\n|]/g)) {
        look(start + s.index);
        named = false;
        if (s[0] !== '|' && s[0] !== '|&') held = false;
        from = checked = start + s.index + s[0].length;
      }
    },
    // a string with a lost target, from start to end: what is before it is read now, its own words name no shell
    hold(start, end) {
      held = true;
      lost.quoted = true;
      look(start);
      checked = lostEnd = Math.max(checked, end);
    },
  };
}
// as bash counts quotes: each redirect goes with its whole target. A quoted piece, or a target that holds a command or a
// here-string, is read the same way inside, a few deep. At a target that does not end the reading stops and says so
// (lost.found); lost.quoted: that happened further inside; lost.handed: there, and a shell gets that string. A target that
// does not close under bash's count is read with PowerShell's, switching at most once, so it stays linear
function shellUnredirected(text, left, depth = 0, lost = {}, bashInput = false) {
  const next = new RegExp(SHELL_NEXT, 'g'), pipe = pipelines(text, lost);
  let out = '', done = 0, powershell = false, plain = 0;
  const within = (piece) => {
    const inside = {};
    const bare = shellUnredirected(piece, left, depth + 1, inside);
    if (inside.handed) lost.handed = true;
    return { bare, lost: Boolean(inside.found || inside.quoted) };
  };
  for (let m = next.exec(text); m; m = next.exec(text)) {
    const [match, quoted] = m;
    let swap = match, end = next.lastIndex;
    pipe.gap(plain, m.index);
    if (quoted !== undefined) {
      if (depth < 3 && /[<>]/.test(quoted)) {
        const inner = within(quoted.slice(1, -1));
        swap = quoted[0] + inner.bare + quoted[0];
        if (inner.lost) pipe.hold(m.index, end);
      }
    } else if (!match.startsWith('\\')) {
      let to = wordEnd(text, end, powershell, bashInput && match.includes('<<<'));
      if (to === -1 && !powershell) { powershell = true; to = wordEnd(text, end, true); }
      if (to < 0) {
        lost.found = true;
        break;
      }
      if (to > end) {
        const word = text.slice(end, to);
        if (depth < 3 && /[<>]/.test(word)) {
          const inner = within(word); // a here-string is the command's input; a >( ) target runs its own commands
          if (inner.lost) { if (match.includes('<<<')) pipe.hold(m.index, to); else lost.quoted = true; }
        }
        swap = left(text.slice(m.index, to), m.index, text);
        end = to;
      }
    }
    plain = end;
    if (swap !== match || end !== next.lastIndex) {
      out += text.slice(done, m.index) + swap;
      done = end;
      next.lastIndex = end;
    }
  }
  pipe.gap(plain, text.length);
  pipe.look(text.length);
  return done === 0 ? text : out + text.slice(done);
}
// bash takes a heredoc header before the command word too (<<x cmd), and reads the same with it at the line's end
const HEREDOC_ANY = /(?<!<)<<(?!<)-?[ \t]*(?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s"'\\;&|<>()])+/g;
function headersLast(line) {
  const headers = line.includes('<<') ? line.match(HEREDOC_ANY) : null;
  if (!headers) return line;
  const after = line.slice(line.indexOf(headers[0])).replace(HEREDOC_ANY, ' ');
  return /^[ \t]*[^ \t;&|<>()#]/.test(after) ? `${line.replace(HEREDOC_ANY, ' ')} ${headers.join(' ')}` : line;
}
// a redirect whose target does not end: the command behind it cannot be found. A heredoc body counts only where its
// command line names a shell, and comments never do
function unplacedRedirect(text, shell) {
  if (!/[<>]/.test(text)) return false;
  const lost = {};
  const own = blankComments(replaceHeredocs(stripMessages(text), (all, line, id) => (namesShell(line) ? all : `${line}\n${id}`)));
  shellUnredirected(own, () => ' ', 0, lost, shell === 'bash');
  return lost.found === true || lost.handed === true;
}
// a shell's script by its #! line, or with none by its name: .sh and the like, or no extension at all
const shellScript = (path, text) => (text.startsWith('#!') ? /^#![^\n]*[/ \t](?:ba|da|z|k)?sh(?=\s|$)/.test(text) : /(?:\.(?:sh|bash|zsh|ksh)|(?:^|[\\/])[^\\/.]+)$/i.test(path));
const UNPLACED = 'the guard cannot find where a redirect\'s target ends, so it cannot see the command behind it: split the command, or give the target a plain name';
// cat >file <<WORD at a line's start, with nothing after the header, hides nothing: left as written, so the usual huge
// command, a file written from a heredoc, is judged once. cat <<WORD >file is the same command (#4758). Each test reads
// a bounded piece
const catToFile = (redirect, at, text) => {
  if (!/^>>?[ \t]*[A-Za-z0-9_./-]+$/.test(redirect)) return false;
  const before = text.slice(Math.max(0, at - 80), at), after = text.slice(at + redirect.length, at + redirect.length + 80);
  return (/(?:^|\n)[ \t]*cat[ \t]+$/.test(before) && /^[ \t]*<<-?[ \t]*([\x22\x27]?)\w{1,40}\1[ \t]*(?:\n|$)/.test(after))
    || (/(?:^|\n|&&)[ \t]*cat[ \t]*<<-?[ \t]*([\x22\x27]?)\w{1,40}\1[ \t]+$/.test(before) && /^[ \t]*(?:\r?\n|$)/.test(after));
};
function unredirected(text, left = (redirect, at, all) => (catToFile(redirect, at, all) ? redirect : ' ')) {
  if (!/[<>]/.test(text)) return [text];
  const kept = stripMessages(text), forms = new Set([text]);
  for (const source of new Set([kept, joinLines(kept)])) {
    const lost = {};
    let counted = shellUnredirected(source, left, 0, lost);
    if (lost.found) counted = shellUnredirected(blankComments(source), left); // a comment may be what did not end
    for (const read of [source.replace(REDIRECT, left), counted]) {
      const bare = read.split('\n').map(headersLast).join('\n');
      if (bare !== source) forms.add(bare);
    }
  }
  return [...forms];
}
// for the stdin-session rule only output redirects are left out: an input one is what gives the command its input
const outputOnly = (redirect) => (/^(?:\d+|\*|&|\{\w+\})?>/.test(redirect) ? ' ' : redirect);
// the scripts a text calls, read with and without its redirects; a call both readings show is listed once
function calledIn(text, cwd, deployHost) {
  const calls = scriptCalls(text, cwd, deployHost), [, ...bare] = unredirected(text);
  if (bare.length === 0) return calls;
  const key = (c) => `${c.cwd}\n${c.path}\n${c.deployHost}\n${c.checkOnly === true}`, listed = new Set(calls.map(key));
  for (const call of bare.flatMap((b) => scriptCalls(b, cwd, deployHost))) {
    if (listed.has(key(call))) continue;
    listed.add(key(call));
    calls.push(call);
  }
  return calls;
}

// #4852: the guard reads a script before the command runs, so a file the same command writes is not there to read.
// What it protects (narrowed by the lead): literal text in the command (a heredoc, a here-string, echo, printf, cat, tee)
// written to a file with a literal name that a LATER statement runs by that name: the file is the script of a shell or an
// interpreter (after any wrapper and its option values), is sourced, eval'd, read into a run ($(cat x), <(cat x), < x, iex),
// started, or called as ./x. A redirect on the run's own statement is never the writer. A heredoc body written to a file that
// is run, or piped to a shell, is returned to be judged as the commands it is. Known gaps (card #5348): copies and renames,
// text through another stage, other writers, names the guard cannot read, further run forms. One forward pass: linear
const HEREDOC_HEAD = /<<-?[ \t]*(["']?)([A-Za-z_]\w*)\1/;
const FILE_WORD = (w) => w.replace(/^["']|["']$/g, '').replace(/^\.[\\/]/, '');
// the name a path ends in, which is how a write and a run are matched: a cd before one of them moves only that one's path
const BASE_OF = (w) => {
  // by hand: a /[\\/]+$/ scan is read again from every slash of a long run
  let t = FILE_WORD(w), e = t.length;
  while (e > 0 && (t[e - 1] === '/' || t[e - 1] === '\\')) e--;
  t = t.slice(0, e);
  return t.slice(Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\')) + 1).toLowerCase();
};
const UNREADABLE = /[$`*?]|^~|^\(/;
const NOT_A_FILE = /^(?:&|\d*>|\/dev\/|nul$|\$null$)/i;
const SHELL_WORDS = /^(?:ba|z|da|k|mk|a|c|tc|fi)?sh(?:\.exe)?$/i;
const INTERP_WORDS = /^(?:python[\d.]*|py|node|nodejs|deno|bun|perl|ruby|php|lua|pwsh|powershell|cmd|cscript|wscript)(?:\.exe)?$/i;
const PS_HOSTS = /^(?:pwsh|powershell|cmd)$/i;
const RUN_WORDS = /^(?:source|\.|eval|iex|invoke-expression|&|call|start-process|start|saps|invoke-command|icm)$/i;
const WRAP_WORDS = /^(?:sudo|doas|env|nohup|time|timeout|nice|ionice|stdbuf|xargs|exec|command|setsid|chronic|unbuffer|winpty|then|do|else|builtin|watch|parallel|flock|script|-exec|-execdir|-ok|-okdir)$/i;
const TEXT_WRITERS = /^(?:echo|printf|cat|tee|write-output)$/i;
const PATH_TOKEN = /[^\s"'`$()<>|;&=,{}]+/g;
// the text with the separators and redirect marks inside a closed '...' or "..." blanked, in one pass (a quote never closed
// leaves the rest as it is)
function quotedBlank(t) {
  let out = '', at = 0;
  for (let i = 0; i < t.length; i++) {
    const q = t[i];
    if (q === '\\') { i++; continue; }
    if (q !== "'" && q !== '"') continue;
    let j = i + 1;
    while (j < t.length && t[j] !== q) j += q === '"' && t[j] === '\\' ? 2 : 1;
    if (j >= t.length) break;
    out += t.slice(at, i) + t.slice(i, j + 1).replace(/[;&|\n<>]/g, ' ');
    at = j + 1;
    i = j;
  }
  return out + t.slice(at);
}
// the redirect targets of a segment, with the redirect words taken out of what is left
function redirectsOf(seg) {
  const targets = [];
  const rest = seg.replace(/(?<![\d<>])(?:\d+|&)?(?:>{1,2}\|?|<>)[ \t]*([^\s;&|<>]+)/g, (all, t) => { targets.push(t); return ' '; });
  return { targets, rest };
}
// one statement: the files it writes by a literal name, and the names it runs
function statementOf(seg) {
  const { targets, rest } = redirectsOf(seg);
  const words = rest.trim().split(/[ \t]+/).filter(Boolean);
  const out = { writes: [], runs: [] };
  // command position, past assignments and wrappers with their option values
  let i = 0, wrapped = false;
  for (; i < words.length; i++) {
    const w = words[i].replace(/^["']|["']$/g, '');
    if (/^[A-Za-z_]\w*=/.test(w)) continue;
    if (WRAP_WORDS.test(w.replace(/^.*[\\/]/, ''))) { wrapped = true; continue; }
    if (wrapped) {
      // an option, or the value of one (a path, a number, a size like 10s or oL), is no command
      if (w.startsWith('-') || /^[\d.]+[a-z]*$/i.test(w) || /[\\/.]/.test(w) && !SHELL_WORDS.test(w.replace(/^.*[\\/]/, '')) && !INTERP_WORDS.test(w.replace(/^.*[\\/]/, ''))) continue;
    }
    break;
  }
  const first = (words[i] ?? '').replace(/^["']|["']$/g, '');
  const name = first.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  const lower = name.toLowerCase();
  const isShell = SHELL_WORDS.test(name), isRun = RUN_WORDS.test(first) || RUN_WORDS.test(lower);
  const scriptPath = /\.(?:sh|bash|zsh|ksh|ps1|cmd|bat)$/i.test(first) || /^\.{1,2}[\\/]/.test(first);
  // find ... -exec bash {} runs what it finds: the names in the statement are what it may run
  const findExec = lower === 'find' && /(?:^|[ \t])-(?:exec|execdir|ok|okdir)[ \t]+["']?(?:[\w./\\-]*[\\/])?(?:(?:ba|z|da|k)?sh|pwsh|powershell|source)(?:\.exe)?\b/i.test(seg);
  // A shell or PowerShell runs its script. An interpreter's file is not read by the guard even when it is there (#4669), so
  // writing and running one is not held either
  if (isShell || PS_HOSTS.test(name) || isRun || findExec) {
    if (isShell && words.slice(i + 1).some((a) => /^-[A-Za-z]*n[A-Za-z]*$/.test(a))) return out; // bash -n reads, runs nothing
    // the script is the first operand that looks like a path (an earlier word may be an option's value: -o pipefail), and
    // what follows it is its arguments. find -exec runs what it finds, so each name there counts
    for (const m of words.slice(i + 1).join(' ').matchAll(PATH_TOKEN)) {
      const word = m[0];
      if (word.startsWith('-') || word.length > 400 || word === '/dev/stdin') continue;
      out.runs.push(word);
      if (!findExec && /[.\\/]/.test(word)) break;
    }
    return out; // a redirect on the run's own statement is never the writer
  }
  if (scriptPath) {
    out.runs.push(first);
    return out;
  }
  const add = (t) => { if (t && !NOT_A_FILE.test(t) && !UNREADABLE.test(t)) out.writes.push(t); };
  if (TEXT_WRITERS.test(lower)) targets.forEach(add);
  if (lower === 'tee') words.slice(i + 1).filter((a) => !a.startsWith('-')).forEach(add);
  return out;
}
function writtenAndRun(command) {
  const none = { bodies: [], refuse: null };
  const text = String(command ?? '');
  if (!/>|<<|\btee\b/.test(text)) return none;
  const lines = text.split('\n'), bodies = [], outside = [];
  const scripts = new Set(scriptRuns(text.replace(SH_CHECK_ONLY, ' ')).map(BASE_OF)); // a cd is not followed: names only
  for (let i = 0; i < lines.length; i++) {
    const head = HEREDOC_HEAD.exec(lines[i]);
    if (!head || lines[i].includes('<<<')) { outside.push(lines[i]); continue; }
    let end = i + 1;
    while (end < lines.length && lines[end].replace(/\r$/, '').replace(/^\t+/, '') !== head[2]) end++;
    const body = lines.slice(i + 1, end).join('\n');
    const after = lines[i].slice(head.index + head[0].length), before = lines[i].slice(0, head.index);
    // (from the first pipe on, once: a pattern that starts at each pipe reads a long line again from every one)
    const pipe = after.indexOf('|');
    const piped = pipe >= 0 && /\b(?:ba|z|da|k|mk|a)?sh\b/.test(after.slice(pipe));
    const targets = redirectsOf(`${before} ${after}`).targets.concat([...`${before} ${after}`.matchAll(/\btee(?:[ \t]+-\w+){0,8}[ \t]+([^\s;&|<>]+)/g)].map((m) => m[1]));
    const own = targets.filter((t) => !NOT_A_FILE.test(t) && !UNREADABLE.test(t));
    if (piped || own.some((t) => scripts.has(BASE_OF(t)))) {
      bodies.push(body);
      // the header's own target is the judged body's: only the words around it stay
      outside.push(`${before} ${after}`.replace(/(?<![\d<>])(?:\d+|&)?>{1,2}\|?[ \t]*[^\s;&|<>]+/g, ' ').replace(/\btee(?:[ \t]+-\w+){0,8}[ \t]+[^\s;&|<>]+/g, ' '));
    } else outside.push(lines[i]);
    i = end;
  }
  // in order: only a statement after the write runs what was written (a file the heredoc wrote and >> adds to is no longer
  // the body judged, and counts as written)
  const written = new Set();
  for (const seg of quotedBlank(outside.join('\n')).replace(/>\|/g, '> ').replace(/&>/g, '> ').split(/&&|\|\||\|&|[;&|\n]/)) {
    const st = statementOf(seg);
    const ran = st.runs.find((r) => written.has(BASE_OF(r)));
    if (ran !== undefined) {
      return { bodies, refuse: `${ran.slice(0, 120)} is written and run by the same command: the guard reads a script before the command runs, so it cannot see this one's text. Write the file in one command and run it in the next, or use your file editing tool` };
    }
    for (const w of st.writes) written.add(BASE_OF(w));
  }
  return { bodies, refuse: null };
}

// The lines of a text read out one by one (a reading that cannot pair a quote across lines) and joined back into ONE text, judged
// once: a heredoc stays whole, so a body line is no command of its own. Only a line that can hold a name split by quotes, a backtick,
// a backslash or a substitution is read out; every other line stays as it is. No limit on the lines and no groups: each line is read
// once, so the work is linear
function revealedByLine(text, shell) {
  // #7006: a line of a data heredoc's body stays as written: alone, it would be read as a command line of its own
  const data = shell === 'powershell' ? [] : dataBodyBlanked(text).split('\n');
  return text.split('\n').map((line, k) => (data[k] !== undefined && data[k] !== line ? line
    : /["'`\\]|\$[({]/.test(line) ? revealed(line, shell) : line)).join('\n');
}

// #6628: PowerShell runs a string as code through Invoke-Expression, iex and [scriptblock]::Create. A Create is read as iex (whose quoted
// argument the rules already read as code), and a variable such a carrier runs is replaced by its text when the command sets it to one
// quoted string (single-quoted, a here-string, or double-quoted with no $ or backtick) and nothing else writes it. Any other variable a
// carrier runs (set elsewhere, built up, read in) has text the guard cannot read: PS_UNREAD. Each scan is one pass, so the work is
// linear; the text with the strings put in is capped
// (and $ExecutionContext.InvokeCommand.NewScriptBlock, R2 round 1)
const PS_CREATE = /\[(?:(?:System\.)?Management\.Automation\.)?ScriptBlock\]::Create(?![\w-])|\.NewScriptBlock(?![\w-])/gi;
// #6935: and bash's eval. Not a path segment (src/eval/x)
const TRAP_WORD = /(?<![\w.$/\\-])trap(?![\w./\\-])/g;
const PS_CARRIER = /(?<![\w.$/\\-])(?:iex|invoke-expression|eval)(?![\w./\\-])/gi;
// the call operators: & anywhere outside quotes but in && and a redirect (>&, &>, <&: R2 round 6: return & $args[0], ($x in & ..)); a . only
// where a command starts (also after ) return throw exit in), as jq -s . $HOME/x has a . that is an argument
const PS_CALL_OP = String.raw`(?:(?<![&<>])&(?![&>])|\.(?<=(?:^|[;\r\n({|&=)]|(?<![\w-])(?:return|throw|exit|in))[ \t]*\.))`;
const PS_QUOTED_CALL = new RegExp(String.raw`${PS_CALL_OP}[ \t]*(['"])(?:iex|invoke-expression)\1(?![\w-])`, 'gi');
const PS_MODULE = /(?<![\w.-])microsoft\.powershell\.utility\\(?=iex|invoke-expression)/gi;
// a call by a variable (& $c args): the lead's rule, shared with #6946's bare $s in bash
const PS_CALL_VAR = new RegExp(String.raw`${PS_CALL_OP}[ \t]*(?=\$(?:\{|[\w:]))`, 'g');
const PS_CALL_STR = new RegExp(String.raw`${PS_CALL_OP}[ \t]*(?=")`, 'g');
// a variable set through the engine's API, by a name the guard may not see
const PS_SETS_BY_API = /psvariable|sessionstate|getvariable|setvariable/i;
// automatic variables the engine fills from what the line passes (pipeline items, arguments, matches, events): as a called program, unread
const PS_FILLED_AUTO = new Set(['_', 'psitem', 'args', 'input', 'matches', 'this', 'psboundparameters', 'foreach', 'switch', 'myinvocation',
  'event', 'eventargs', 'eventsubscriber', 'sender', 'psdebugcontext', 'pscmdlet']);
// a call operator whose program is an expression or a lookup (& ('ie'+'x') $s, &(gcm i?x) $s): a carrier the guard cannot name
const PS_CALL_EXPR = new RegExp(String.raw`${PS_CALL_OP}[ \t]*\$?\(`, 'g');
// a statement that is one plain assignment (export, local or readonly may stand before a bash one), and what may stand before a carrier
const PLAIN_ASSIGN = /^[ \t]*(?:(?:export|local|readonly)[ \t]+)?(?:\$(?:\{[^{}\r\n]{1,200}\}|[\w:]{1,200})[ \t]*|[A-Za-z_]\w{0,199})=/;
const CARRIER_HEAD = /^[ \t]*(?:\$[\w:]{1,200}[ \t]*=[ \t]*)?(?:(?:builtin|command)[ \t]+)?[&.]?[ \t]*\(?[ \t]*$/i;
// what a carrier's words may hold outside strings: no write (=), no type or method call but .Invoke()
const CARRIER_WRITES = /=|\[|::|\.(?!invoke(?:returnasis)?\(\))[A-Za-z]/i;
export const PS_CALLED = 'a call operator (& or .) whose program is an expression or a lookup, given arguments, may be iex: the guard cannot tell what it runs: call the command by its name';
const PS_ASSIGNED = /\$(?:\{([^{}\r\n]{1,200})\}|([\w:]{1,200}))[ \t]*([+\-*/]?=)(?!=)/g;
const PS_VAR = /\$(?:\{([^{}\r\n]{1,200})\}|([\w:]{1,200}))/g;
const PS_VAR_AT = /^\$(?:\{([^{}\r\n]{1,200})\}|([\w:]{1,200}))/;
// #6935: bash's s='...' (export, local and the like before it are words of their own), and every bare word, by name: a name that
// stands anywhere else as a word (for s in .., read s, printf -v s, declare s) may be written there
const SH_ASSIGNED = /(?<![\w$.:{\\/-])([A-Za-z_]\w{0,199})(\+?=)(?!=)/g;
const SPELLING = /^[^$]{0,256}\$\{?(\w{1,200})/; // (#7247) the name a reference reads, as typed
const SH_BARE_NAME = /(?<![\w$.:{\\/-])[A-Za-z_]\w{0,199}(?![\w.:\\/-])/g;
// #6946: bash runs a variable's text in command position ($s, after x=1, then, exec ...), through a shell's -c word, a here-string
// or a pipe into a shell, and through a source of a <( ). SH_VAR_HINT is a cheap first look
const SH_VAR_HINT = /\$\{?[A-Za-z_@*?#!$0-9-]|<\(/; // (every carrier above reads a variable, or is a source of a <( ))
const SH_SHELL = /(?<![\w.$\/\\-])(?:ba|z|da|k|mk)?sh(?:\.exe)?(?![\w.\/\\-])|(?<!\|)(\|)(?!\|)/g;
const SH_SOURCE = /(?<![\w.$\/\\-])(?:source|\.)[ \t]+(?=<\()/g;
// #7230: the same for an interpreter's code word (node -e, python3 -c, perl -e, ruby -e, bun --eval), and for a shell or an
// interpreter xargs starts. Every word of the interpreter's statement is looked at
// (an option's value may stand before the code flag), so a flag after a script's name counts too: it can only refuse more
const SH_INTERP = /(?<![\w.$\/\\-])(node(?:js)?|bun|python[\d.]*|py|perl|ruby)(?:\.exe)?(?![\w.\/\\-])/g;
const INTERP_CODE_FLAG = { node: /^(?:-e|-p|-pe|--eval|--print)$/, perl: /^-[A-Za-z]*[eE]$/, ruby: /^-[A-Za-z]*e$/, python: /^-[A-Za-z]*c$/ };
const interpCodeFlag = (name) => INTERP_CODE_FLAG[/^(?:node|bun)/.test(name) ? 'node' : /^py/.test(name) ? 'python' : name];
// xargs, after x=1 words, with its options (and the values of those that take one) before the program it starts
const XARGS_VALUED = new Set(['-a', '-E', '-d', '-I', '-i', '-L', '-l', '-n', '-P', '-s']);
function afterXargs(u, i) {
  let s = i - 1;
  while (s >= 0 && i - s < 512 && !/[;&|(\r\n`]/.test(u[s])) s--;
  const words = u.slice(s + 1, i).trim().split(/[ \t]+/);
  let k = 0;
  while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k])) k++;
  if (words[k++] !== 'xargs') return false;
  for (; k < words.length; k++) {
    if (!words[k].startsWith('-')) return false;
    if (XARGS_VALUED.has(words[k])) k++;
  }
  return k === words.length;
}
// the inside of source <( ) that prints one double-quoted variable and nothing else: echo "$s", printf '%s\n' "$s", printf %s "${s}"
// the inside of source <( ) that prints one single-quoted text: echo 'unset X', printf '%s\n' 'unset X'
const SH_PRINTS_LIT = /^[ \t]*(?:echo|printf[ \t]+(?:'%s(?:\\n)?'|"%s(?:\\n)?"|%s(?:\\n)?))[ \t]+'([^']{0,65536})'[ \t]*$/;
const SH_DEFAULT_SET =/\$\{[A-Za-z_]\w{0,199}:?=/;
const SH_PRINTS_ONE =/^[ \t]*(?:echo|printf[ \t]+(?:'%s(?:\\n)?'|"%s(?:\\n)?"|%s(?:\\n)?))[ \t]+"\$(?:\{([A-Za-z_]\w{0,199})\}|([A-Za-z_]\w{0,199}))"[ \t]*$/;
// what else can bind a name in bash: a declaration, read, printf -v, mapfile, a loop word, getopts, ${s:=}, and a source or . of a file,
// which can set any name (eval is a carrier: what it runs is read as code). With one of these in the line a variable not set there is not the environment's own
const SH_SETS_ANY = /(?<![\w.$\/\\-])(?:source(?![ \t]+<\()|declare|typeset|read|mapfile|readarray|getopts|for|select|let|printf[^;\n|&]{0,256}-v)(?![\w.\/\\-])|(?<![\w.$\/\\-])\.[ \t](?![ \t]*<\()|\$\{[A-Za-z_]\w{0,199}:?=/;
const GREP_ONLY = /[;&|(\n\r`{][ \t]*(?:(?:if|elif|while|until|do|then|else|time|!)[ \t]+)*(?:[A-Za-z_]\w*=\S*[ \t]+)*(?:e|f)?grep(?:\.exe)?(?:[ \t]+-[\w-]*)*[ \t]+$/i;
const CMD_WORDS = new Set(['then', 'do', 'else', 'exec', 'command', 'builtin', 'time', 'nohup', 'nice', 'env', 'sudo', 'doas', 'setsid', '!', '{', '(']);
// is i (in u, the text with its quoted spans blanked) where a command word starts: after an operator or a word that runs the next,
// with only x=... words between. Looks back over at most 16 words
function atCommand(u, i, methodParens, source) {
  let j = i - 1;
  for (let n = 0; n < 16; n++) {
    const before = j;
    while (j >= 0 && (u[j] === ' ' || u[j] === '\t')) j--;
    if (j < 0 || /[;&|\n\r({`]/.test(u[j])) return !methodParens?.has(j);
    if (before === i - 1 && j === before) return false; // glued to what comes before (x$s, a=$s)
    let w = j;
    while (w >= 0 && !/[\s;&|()`]/.test(u[w])) w--;
    const word = u.slice(w + 1, j + 1);
    // #7100: after grep (and only its flags) env is the pattern and the variable a file name: nothing runs. Only the word right before the variable,
    // and only the last 128 characters are read, so the cost stays flat
    if (n === 0 && word === 'env' && GREP_ONLY.test((w < 128 ? ';' : '') + u.slice(Math.max(0, w - 128), w + 1))) return false;
    // Only a short literal prose prefix ("first line, then $name") rules out a command boundary.
    if (word === 'then' && source && w < 512) {
      const prefix = source.slice(0, w + 1);
      if (/^[\w., \t\r\n-]+,[ \t]+$/.test(prefix) && !/\b(?:if|elif|coproc|done|fi|esac)\b/.test(prefix)) return false;
    }
    if (CMD_WORDS.has(word)) return true;
    if (!/^[A-Za-z_]\w*\+?=/.test(word)) return false;
    j = w;
  }
  return true;
}
// what else sets a variable: by its bare name (Set-Variable s, -OutVariable s, variable:s, [ref]) or in a $( ) inside a string
const PS_SETS_NAME = /(?<![\w-])(?:set-variable|sv|new-variable|nv|set-item|si|-outvariable|-ov|-pipelinevariable|-pv|-errorvariable|-ev|-warningvariable|-wv|-informationvariable|-iv)(?![\w-])|variable:|\[ref\]/i;
const PS_CONSTS = new Set(['true', 'false', 'null']);
const PS_TAIL = /^[ \t]*(?:$|[;\r\n})#])/;
const SH_TAIL = /^[ \t]*(?:$|&&|[;\r\n})#])/;
export const PS_UNREAD = 'eval, a trap action, Invoke-Expression, iex or [scriptblock]::Create runs a string as code, and here that string is a variable the command does not set to one quoted string, or the output of a command substitution, so the guard cannot read what it runs: run the command itself, or set the variable to a quoted string in the same command. A trap action goes in single quotes, so the variable is read when the trap fires: trap \'rm -f "$tmp"\' EXIT';
// the quoted spans of t as PowerShell pairs them: [start, end) by start index
function psSpans(t) {
  const at = new Map();
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '`') { i++; continue; }
    if (c === '@' && (t[i + 1] === "'" || t[i + 1] === '"') && /^\r?\n/.test(t.slice(i + 2, i + 4))) {
      const close = t.indexOf(`\n${t[i + 1]}@`, i + 2), end = close < 0 ? t.length : close + 3;
      at.set(i, end); i = end - 1; continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < t.length; j++) {
        if (c === '"' && t[j] === '`') { j++; continue; }
        if (t[j] === c) { if (t[j + 1] === c) { j++; continue; } break; }
      }
      const end = Math.min(j + 1, t.length);
      at.set(i, end); i = end - 1;
    }
  }
  return at;
}
// a variable name as one key: scope prefixes dropped, case folded (env: kept: $env:s is not $s)
const psKey = (name) => name.toLowerCase().replace(/^(?:global|script|local|private|using):/, '');
// the text of a quoted span, or null if it is no plain string (a double-quoted one with $ or a backtick in it)
function psLiteral(t, start, end) {
  const here = t[start] === '@', q = t[here ? start + 1 : start];
  const body = here ? t.slice(start + 2, Math.max(start + 2, end - 3)).replace(/^\r?\n/, '').replace(/\r$/, '') : t.slice(start + 1, end - 1);
  if (!here && t[end - 1] !== q) return null; // never closed
  if (q === '"' && /[$`\\]/.test(body)) return null; // (a backslash is bash's escape: no plain string to either shell)
  return here ? body : body.split(q + q).join(q);
}
const PS_AUTOMATION_METHOD = /\b(?:createobject|get(?:active)?object|bindtomoniker|callbyname|shell)\b/i;
const PS_AUTOMATION_CALL = new RegExp('::\\s*' + PS_AUTOMATION_METHOD.source + '\\s*\\(', 'i');
const REFLECTION_HINT = new RegExp(/invoke|add-type|new-object|createinstance|gettype|\btype\s*\]|compileassemblyfrom|provider|csharpscript/.source + '|' + PS_AUTOMATION_METHOD.source, 'i');
const COMPILER_TYPE = /\b(?:csharpcodeprovider|vbcodeprovider|codedomprovider|csharpscript)\b/i;
const REFLECTION_REASON = 'PowerShell reflection invocation, COM activation, a static Shell launcher, source compilation or a computed type name needs merge rights: use a direct call, a literal managed type name or Add-Type -AssemblyName';
// Keep literal operands distinct from computed ones. Quoted member and command names are names only after their operator.
function psReflection(text) {
  const plain = text.includes('\x60') ? text.replace(PS_ESCAPE, psPlain) : text;
  if (!REFLECTION_HINT.test(plain)) return false;
  return withUncommented(text).some(psReflectionIn);
}
function psReflectionIn(text) {
  const parts = [];
  let end = 0;
  for (const [at, next] of psSpans(text)) {
    parts.push(text.slice(end, at).replace(/[\x01\x02]/g, '?').replace(PS_ESCAPE, psPlain));
    const literal = psLiteral(text, at, next);
    if (literal === null && text.slice(at, next).includes('$(') && REFLECTION_HINT.test(text.slice(at, next).replace(PS_ESCAPE, psPlain))) return true;
    let before = at - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    const named = literal !== null && /^[\w.\\-]+$/.test(literal) && /[.&:]/.test(text[before] ?? '');
    // A compiler type is not an allowed literal type operand, even when its full name is known.
    parts.push(named ? literal : literal === null || COMPILER_TYPE.test(literal) ? '\x02' : '\x01');
    end = next;
  }
  parts.push(text.slice(end).replace(/[\x01\x02]/g, '?').replace(PS_ESCAPE, psPlain));
  const code = parts.join('');
  // The receiver may be a type variable. These methods acquire objects, invoke a named member or launch a command.
  if (PS_AUTOMATION_CALL.test(code)) return true;
  if (/\.\s*(?:invokemember|createinstance)\s*\(|(?:\.|::)\s*compileassemblyfrom\w*\s*\(/i.test(code)) return true;
  if (COMPILER_TYPE.test(code)) {
    for (const type of code.matchAll(/\[\s*([\w.]+)(?=\s*[,\]])/g)) {
      if (COMPILER_TYPE.test(type[1])) return true;
    }
  }
  if (/\.\s*invoke\s*\(/i.test(code) && /\.\s*(?:get(?:declared|runtime)?(?:method|member)s?\s*\(|psobject\s*\.\s*methods\b)/i.test(code)) return true;
  // GetType() without a name inspects an existing object. A literal type token also suffices for Activator.
  if (/(?:\.|::)\s*gettype\s*\((?!\s*(?:\)|\x01\s*[,)]))/i.test(code)) return true;
  if (/::\s*createinstance\s*\((?!\s*(?:\[[\w.]+\]\s*[,)]|\x01\s*,\s*\x01\s*[,)]))/i.test(code)) return true;
  if (/\[\s*(?:system\.)?type\s*\]\s*(?:[$\x02]|\((?!\s*\x01\s*\)))/i.test(code)) return true;
  // Remove only casts whose entire left operand is a quoted literal before looking for a computed cast.
  if (/-as\s*\[\s*(?:system\.)?type\s*\]/i.test(code.replace(/(^|[;=({|\n])[ \t]*\x01\s*-as\s*\[\s*(?:system\.)?type\s*\]/gi, '$1'))) return true;
  // Even a literal source compiles arbitrary code. Only an explicit assembly-name load avoids compiling source.
  const cmdlet = /(?:^|[;&|=({\r\n]|\.\s|\breturn\s)[ \t]*(?:[\w.]+\\)?(add-type|new-object)\b/gi;
  const assembly = /[ \t]+-assemblyname(?:[ \t]+|:)(?:\x01|[\w.-]+)[ \t]*(?=$|[\r\n;|)}])/iy;
  // Brackets belong to a literal generic or array type. A following parenthesis starts constructor arguments.
  const typeName = /[ \t]+(?:-typename(?:[ \t]+|:))?(?:\x01|[\w.]+(?:\[[\w.,[\]]*\])?)(?=$|[\s;|()}])/iy;
  // Both -ComObject and -Strict select the COM parameter set, including after a positional ProgID.
  if (/\bnew-object\b/i.test(code)) {
    for (const statement of code.split(/[;\r\n|]/)) {
      let lastCom = -1;
      for (const option of statement.matchAll(/[ \t][-\u2013-\u2015]([a-z]+)(?=[:\s)}]|$)/gi)) {
        const name = option[1].toLowerCase();
        if ('comobject'.startsWith(name) || 'strict'.startsWith(name)) lastCom = option.index;
      }
      if (lastCom < 0) continue;
      for (const match of statement.matchAll(cmdlet)) {
        if (match.index < lastCom && match[1].toLowerCase() === 'new-object') return true;
      }
    }
  }
  for (const match of code.matchAll(cmdlet)) {
    const operand = match[1].toLowerCase() === 'add-type' ? assembly : typeName;
    operand.lastIndex = match.index + match[0].length;
    const argument = operand.exec(code);
    if (!argument || (operand === typeName && COMPILER_TYPE.test(argument[0]))) return true;
  }
  return false;
}
// a text psCodeStrings returned -> where its Creates stood, so its own reading of that text still knows them (one evaluate)
const createdIn = new Map();
// the text the carriers run, with what the command sets put in (null: no carrier, or nothing to put in), or PS_UNREAD
// #5253 (R3): a -c word that is one substitution of a plain echo or printf whose every word is a literal (quoted, or plain letters, digits and . / : = , @ % + -: no
// expansion, glob, tilde or escape), matched where the word stands (sticky: no slice, so a long literal is no different from a short one). Its output is fixed text, read as on main
const ECHO_LITERAL_C = /"?\$\([ \t]*(?:echo|printf)(?:[ \t]+(?:"[^"$\x60\\]*"|'[^']*'|[\w.\/:=,@%+-]+))+[ \t]*\)"?(?![\w$\x60])/y;
export function psCodeStrings(text, freshShell = false, bash = true, scriptFields = false) {
  if (!/iex|invoke-expression|eval|trap|::create|newscriptblock|[&.][ \t]*[$("]|[ \t]-[A-Za-z]*c[ \t]+"?(?:\$\(|\x60)/i.test(text) && !SH_VAR_HINT.test(text)) return null; // (#5253: a shell -c word that begins with a substitution too)
  // a heredoc body that is message text (cb log 1 <<'EOF') is no carrier: R2 round 1, MEDIUM (quoted text is blanked below)
  const base = text.includes('<<') ? stripMessages(text) : text;
  // a call of iex by its quoted or module-qualified name is iex (& 'iex' $s, Microsoft.PowerShell.Utility\iex $s)
  // (a Create last, padded to its own length, so where each stands is known: a variable set to one holds a script block)
  const created = new Set(createdIn.get(text));
  const t = base.replace(PS_QUOTED_CALL, ' iex ').replace(PS_MODULE, ' ')
    .replace(PS_CREATE, (m, at) => { created.add(at + 1); return ` iex${' '.repeat(m.length - 4)}`; });
  const spans = psSpans(t);
  const quoted = new Uint8Array(t.length + 1);
  let subexpr = false;
  for (const [a, b] of spans) {
    quoted.fill(1, a, b);
    if (t[a] !== "'" && t[a + 1] !== "'" && t.slice(a, b).includes('$(')) subexpr = true; // a $( ) in a string can set anything
  }
  let unmasked = '';
  for (let i = 0; i < t.length; i++) unmasked += quoted[i] ? ' ' : t[i];
  // a computed call given arguments (each group scanned once: a call inside one already read is skipped)
  let calledTo = 0;
  for (const m of unmasked.matchAll(PS_CALL_EXPR)) {
    if (m.index < calledTo) continue;
    let i = m.index + m[0].length, depth = 1;
    for (; i < unmasked.length && depth; i++) if (unmasked[i] === '(') depth++; else if (unmasked[i] === ')') depth--;
    calledTo = i;
    if (depth) return PS_CALLED;
    let e = i;
    while (e < unmasked.length && !/[;\r\n|}&]/.test(unmasked[e])) e++;
    if (t.slice(i, e).trim()) return PS_CALLED;
  }
  // how each variable is set: key -> its text, or null (written some other way, or to two texts)
  const vars = new Map(), assigns = new Map(), seen = new Map(), used = new Map(), blocks = new Map();
  const bump = (m, key) => m.set(key, (m.get(key) ?? 0) + 1);
  for (const m of unmasked.matchAll(PS_ASSIGNED)) {
    const key = psKey(m[1] ?? m[2]);
    let k = m.index + m[0].length;
    while (t[k] === ' ' || t[k] === '\t') k++;
    const end = spans.get(k);
    const value = m[3] === '=' && end !== undefined && PS_TAIL.test(t.slice(end, end + 64)) ? psLiteral(t, k, end) : null;
    vars.set(key, vars.has(key) && vars.get(key) !== value ? null : value);
    bump(assigns, key);
    blocks.set(key, (blocks.get(key) ?? true) && m[3] === '=' && (t[k] === '{' || created.has(k)));
  }
  for (const m of unmasked.matchAll(PS_VAR)) bump(seen, psKey(m[1] ?? m[2]));
  // #7247: bash names are case-sensitive (foo=ls binds no $FOO): the spellings bash assignments give each (folded) name
  const shAssigns = new Map(), bare = new Map(), shSpelled = new Map();
  for (const m of unmasked.matchAll(SH_ASSIGNED)) {
    const key = psKey(m[1]), k = m.index + m[0].length, end = spans.get(k);
    // a quoted string, or a plain unquoted word (x=1, d=feat/x)
    const word = end === undefined ? /^[\w./:@%+,-]+/.exec(t.slice(k, k + 4096))?.[0] : undefined;
    const value = m[2] !== '=' ? null : end !== undefined ? (SH_TAIL.test(t.slice(end, end + 64)) ? psLiteral(t, k, end) : null)
      : word !== undefined && SH_TAIL.test(t.slice(k + word.length, k + word.length + 64)) ? word : null;
    vars.set(key, vars.has(key) && vars.get(key) !== value ? null : value);
    bump(shAssigns, key);
    (shSpelled.get(key) ?? shSpelled.set(key, new Set()).get(key)).add(m[1]);
  }
  for (const m of unmasked.matchAll(SH_BARE_NAME)) bump(bare, m[0].toLowerCase());
  const refs = []; // [start, end, key, kind]: 'bare', 'whole' (a string that is only the variable) or 'inner' (one in a longer string)
  let unread = false, done = 0;
  // a $ at i: a variable (pushed as kind), or a $( ) (left to the rules that read substitutions, as typed), or a special parameter
  // ($@, $*, $?, $1 ...: unread), or a plain $; the index it ends at
  const dollar = (i, kind) => {
    if (t[i + 1] === '(') return i;
    const m = PS_VAR_AT.exec(t.slice(i, i + 204));
    if (m) { refs.push([i, i + m[0].length, psKey(m[1] ?? m[2]), kind]); return i + m[0].length - 1; }
    if (/[@*?#!$0-9-]/.test(t[i + 1] ?? '')) unread = true;
    return i;
  };
  // the variables in t[from, to) that a carrier runs: bare, a string that is only the variable, or one inside a double-quoted string
  const refsIn = (from, to, literal = false) => { // literal: a single-quoted string there is text (a -c word: the new shell reads it)
    for (let i = Math.max(from, done); i < to; i++) {
      const end = spans.get(i);
      if (end !== undefined) {
        if (t[i] === '"' || (t[i] === '@' && t[i + 1] === '"')) {
          const whole = /^"\$(?:\{([^{}"]{1,200})\}|([\w:]{1,200}))"$/.exec(t.slice(i, end));
          if (whole) refs.push([i, end, psKey(whole[1] ?? whole[2]), 'whole']);
          else for (let k = t.indexOf('$', i); k >= 0 && k < end; k = t.indexOf('$', k + 1)) k = dollar(k, 'inner');
        } else if (!literal) {
          // a single-quoted string is code to the carrier, and its variables are read when it runs (eval 'x; $s'): R2 round 1
          for (let k = t.indexOf('$', i); k >= 0 && k < end; k = t.indexOf('$', k + 1)) k = dollar(k, 'sq');
        }
        i = end - 1; continue;
      }
      if (quoted[i] || t[i] !== '$') continue;
      i = dollar(i, 'bare');
    }
    done = Math.max(done, to);
  };
  const carriers = [], piped = new Set(), printed = []; // printed: [start, end, text] a source runs as written
  for (const m of unmasked.matchAll(PS_CARRIER)) {
    carriers.push([m.index, m.index + m[0].length]);
    // piped in: $s | iex runs the stage before the pipe
    let p = m.index - 1;
    while (p >= 0 && (unmasked[p] === ' ' || unmasked[p] === '\t')) p--;
    if (p > 0 && unmasked[p] === '|' && unmasked[p - 1] !== '|') {
      let s = p - 1;
      while (s >= done && !/[;\r\n|{]/.test(unmasked[s])) s--;
      piped.add(s + 1);
      refsIn(s + 1, p);
    }
    // the words it is given: up to the end of its statement or pipeline stage
    let end = m.index + m[0].length;
    if (end <= done) continue; // An earlier carrier in this stage already scanned its arguments through the delimiter.
    while (end < t.length && !(/[;\r\n|}]/.test(unmasked[end]) || (unmasked[end] === '&' && unmasked[end + 1] === '&'))) end++;
    refsIn(m.index + m[0].length, end);
  }
  // #6946: bash runs a variable's text as code through a shell's -c word, a here-string or a pipe into a shell, and a source of a <( )
  const stmtEnd = (from) => {
    let end = from;
    while (end < t.length && !(/[;\r\n|}]/.test(unmasked[end]) || (unmasked[end] === '&' && unmasked[end + 1] === '&'))) end++;
    return end;
  };
  // the word at k: [k, its end) (a quoted span is one word; glued pieces are taken up to a blank or an operator)
  const wordAt = (k) => {
    let e = k;
    while (e < t.length) {
      const q = spans.get(e);
      if (q !== undefined) { e = q; continue; }
      if (/[\s;&|<>()]/.test(t[e])) break;
      e++;
    }
    return e;
  };
  // a heredoc's body is the text it feeds, not the line's commands (python - <<'E' with ${a} in it): the rules for heredocs
  // fed to a shell read it. 1 at each place in a body
  const inBody = new Uint8Array(t.length + 1);
  if (bash && t.includes('<<')) {
    const marked = replaceHeredocs(t, (all, line) => line + all.slice(line.length).replace(/[^\n]/g, '\u0000'));
    if (marked.length === t.length) for (let i = 0; i < t.length; i++) if (marked[i] === '\u0000') inBody[i] = 1;
  }
  // #7250: trap runs its action as shell code. The action a double-quoted or bare word fills in at the trap line is judged like eval's argument: a
  // variable set to one quoted string is that text (judged as the literal action is, #7108), any other (unset, read, built, a $1, a name set later)
  // is unread, in a fresh shell too (it is no program the seat's environment names). A single-quoted action is text read when the trap runs, so it
  // is no reference here. Not PowerShell's trap { }. Options (-p, -l) and a lone - (reset) have no action
  if (bash) {
    for (const m of unmasked.matchAll(TRAP_WORD)) {
      if (inBody[m.index] || !atCommand(unmasked, m.index)) continue;
      let k = m.index + m[0].length;
      for (;;) { // past the options: -p, -l, and the -- that ends them
        while (k < t.length && (t[k] === ' ' || t[k] === '\t')) k++;
        const e = wordAt(k), w = t.slice(k, e);
        if (e === k || w === '-' || !w.startsWith('-')) break;
        k = e;
        if (w === '--') { while (k < t.length && (t[k] === ' ' || t[k] === '\t')) k++; break; }
      }
      const e = wordAt(k);
      // (R2 on PR 728: only a word that is ONE single-quoted string, or one $'..', is text read when the trap fires; a quote glued to anything
      // else ('x;'$M, $'x'"$M", 'a'$(cat b)) is a word the shell fills in, read with its single-quoted pieces as text)
      const word = t.slice(k, e), wholeSingle = /^'[^']*'$/.test(word) || /^\$'(?:[^'\\]|\\[\s\S])*'$/.test(word);
      if (e > k && word !== '-' && !wholeSingle) {
        carriers.push([m.index, m.index + m[0].length]);
        refsIn(k, e, true);
        // a substitution's output is part of the action text, run as code when the trap fires: unread (the body is read as typed)
        // (the word ends at a bare "(", so a $( that opens right after it is the substitution's start)
        if (/\$\(|\x60/.test(unmasked.slice(k, e)) || /\$\(|\x60/.test(t.slice(k, e).replace(/'[^']*'/g, '')) || (t[e - 1] === '$' && t[e] === '(')) unread = true;
      }
    }
  }
  const shellAt = refs.length; // (the refs a shell runs as its code: read by the command-position rule for a variable not set)
  for (const m of unmasked.matchAll(SH_SHELL)) {
    if (inBody[m.index]) continue;
    const remotePipe = m[1] !== undefined;
    if (remotePipe) {
      const start = m.index + 1;
      if (!sshReadsStdin(t.slice(start, stmtEnd(start)))) continue;
    } else if (!atCommand(unmasked, m.index) && !afterXargs(unmasked, m.index)) continue; // (sh as an argument runs nothing)
    let head = m.index;
    if (remotePipe) {
      head++;
      while (t[head] === ' ' || t[head] === '\t') head++;
    }
    carriers.push([head, remotePipe ? head : m.index + m[0].length]);
    let p = remotePipe ? m.index : m.index - 1;
    while (p >= 0 && (unmasked[p] === ' ' || unmasked[p] === '\t')) p--;
    if (p > 0 && unmasked[p] === '|' && unmasked[p - 1] !== '|') { // piped in: echo "$s" | bash runs the stage before the pipe
      let s = p - 1;
      while (s >= done && !/[;\r\n|{]/.test(unmasked[s])) s--;
      piped.add(s + 1);
      refsIn(s + 1, p, true);
    }
    if (remotePipe) continue; // SSH options belong to the client; the remote shell reads the pipe.
    const end = stmtEnd(m.index + m[0].length);
    for (let k = m.index + m[0].length; k < end;) {
      while (k < end && (t[k] === ' ' || t[k] === '\t')) k++;
      if (k >= end) break;
      if (t.startsWith('<<<', k)) { // bash <<< "$s"
        k += 3;
        while (k < end && (t[k] === ' ' || t[k] === '\t')) k++;
        refsIn(k, wordAt(k), true);
        break;
      }
      const e = wordAt(k), w = t.slice(k, e);
      if (!w.startsWith('-')) break; // the script file and its arguments: no code word
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) { // -c, -lc, -ec: the next word is the code
        let c = e;
        while (c < end && (t[c] === ' ' || t[c] === '\t')) c++;
        // (a single-quoted code word is literal: its variables are the new shell's own, and the -c rules read its text)
        if (!(t[c] === '$' && t[c + 1] === "'")) refsIn(c, wordAt(c), true);
        // #5253: a -c word that begins with a command substitution (bash -c "$(curl ...)") runs its output: text the guard cannot read. A
        // substitution later in the string (bash -c "echo $(date)") is an argument of a command it can read
        if (/^"?(?:\$\(|\x60)/.test(t.slice(c, c + 3)) && !((ECHO_LITERAL_C.lastIndex = c), ECHO_LITERAL_C.test(t))) unread = true;
        break;
      }
      k = e;
    }
  }
  for (const m of unmasked.matchAll(SH_INTERP)) { // #7230: node -e "$s", python3 -c $s, xargs perl -e "$s"
    if (inBody[m.index] || (!atCommand(unmasked, m.index) && !afterXargs(unmasked, m.index))) continue;
    const flag = interpCodeFlag(m[1]), end = stmtEnd(m.index + m[0].length);
    let carried = false;
    for (let k = m.index + m[0].length; k < end;) {
      while (k < end && (t[k] === ' ' || t[k] === '\t')) k++;
      if (k >= end) break;
      const e = wordAt(k);
      if (e === k) { k++; continue; } // (a < > ( ) is no word)
      const w = t.slice(k, e);
      k = e;
      if (!flag.test(w)) continue;
      if (!carried) { carriers.push([m.index, m.index + m[0].length]); carried = true; } // (an interpreter with a code word only)
      while (k < end && (t[k] === ' ' || t[k] === '\t')) k++;
      if (!(t[k] === '$' && t[k + 1] === "'")) refsIn(k, wordAt(k), true);
    }
  }
  const shellRefs = new Set(refs.slice(shellAt).map((r) => r[0]));
  for (const m of unmasked.matchAll(SH_SOURCE)) { // source <(echo "$s"), . <(printf ...)
    if (inBody[m.index] || !atCommand(unmasked, m.index)) continue;
    const open = m.index + m[0].length;
    carriers.push([m.index, open]);
    const close = groupEnd(t, open + 2), inner = t.slice(open + 2, close < 0 ? stmtEnd(open) : close - 1);
    // what it prints is run as a script: one variable echoed or printed whole is that variable's text as code; any other
    // variable in there is unread
    const one = close < 0 ? null : SH_PRINTS_ONE.exec(inner);
    const lit = one || close < 0 ? null : SH_PRINTS_LIT.exec(inner);
    if (one) refs.push([m.index, close, psKey(one[1] ?? one[2]), 'src']);
    else if (lit) printed.push([m.index, close, lit[1]]); // #5317: . <(echo 'unset CB_ROLE') runs that text
    else if (inner.includes('$')) unread = true;
  }
  // a variable in command position: bash splits its text into words and runs them ($s, "$s", ${s}, after x=1 or then, do, exec ...)
  // the variables & or . call: their own refs, read as the program they name
  const progs = [];
  for (const m of unmasked.matchAll(PS_CALL_VAR)) {
    const k = m.index + m[0].length, v = PS_VAR_AT.exec(t.slice(k, k + 204));
    if (v) progs.push([k, k + v[0].length, psKey(v[1] ?? v[2]), 'prog']);
  }
  // R2 round 4, MEDIUM: a double-quoted program the shell fills in (& "${g}h"): a $( ) in it is computed; its variables count as
  // called ones (the seat's own, or unread), never put in
  for (const m of t.matchAll(PS_CALL_STR)) {
    if (unmasked[m.index] !== m[0][0]) continue;
    const k = m.index + m[0].length, end = spans.get(k);
    if (end === undefined) continue;
    for (let i = t.indexOf('$', k); i >= 0 && i < end; i = t.indexOf('$', i + 1)) {
      if (t[i + 1] === '(') return PS_CALLED;
      const v = PS_VAR_AT.exec(t.slice(i, i + 204));
      if (v) { progs.push([i, i + v[0].length, psKey(v[1] ?? v[2]), 'progq']); i += v[0].length - 1; }
    }
  }
  let args = 0;
  const carried = new Set([...refs, ...progs].map((r) => r[0])); // (a variable a carrier above runs, or & or . calls, is read there)
  // #7071: the opening parenthesis of an assigned static method introduces arguments.
  const methodParens = bash && unmasked.includes(']::') ? new Set(Array.from(unmasked.matchAll(STATIC_ASSIGN), m => m.index + m[0].length + m[3].length)) : undefined;
  // (export, local and readonly with a value are plain assignments, read as such: PLAIN_ASSIGN; without one the name's other
  // word makes it unread)
  for (let i = 0; bash && i < t.length; i++) { // (PowerShell runs no variable's text in command position, nor splits one)
    const end = spans.get(i);
    let ref = null;
    if (end !== undefined) {
      if (t[i] === '"') {
        const whole = /^"\$(?:\{([A-Za-z_]\w{0,199})\}|([A-Za-z_]\w{0,199}))"$/.exec(t.slice(i, Math.min(end, i + 206)));
        if (whole && i + whole[0].length === end) ref = [i, end, psKey(whole[1] ?? whole[2])];
      }
      if (!ref) { i = end - 1; continue; }
    } else if (t[i] === '$') {
      const v = /^\$(?:\{([A-Za-z_]\w{0,199})\}|([A-Za-z_]\w{0,199}))/.exec(t.slice(i, i + 204));
      if (v) ref = [i, i + v[0].length, psKey(v[1] ?? v[2])];
    }
    if (!ref) continue;
    // ($env:X, $_ and a body's text are PowerShell's scope and pipeline item, and a heredoc's data)
    // ($s.Replace(), $a[0]: PowerShell, unless the line sets the name bash's way)
    if (inBody[i] || ref[2] === '_' || (/[:.[]/.test(t[ref[1]] ?? '') && !shAssigns.get(ref[2]))) { i = ref[1] - 1; continue; }
    // (a name the line sets PowerShell's way ($s = .., & $s) is PowerShell's, read by the carriers above)
    if (carried.has(i) || assigns.get(ref[2])) { i = ref[1] - 1; continue; }
    if (atCommand(unmasked, i, methodParens, t)) { carriers.push([i, ref[1], true]); refs.push([...ref, 'cmd']); }
    // an unquoted argument splits into words too (--title $t with t='x --status completed' adds a flag): a text set in the line goes in
    // (one word without blanks splits into itself: left as typed, as before)
    else if (end === undefined && !carried.has(i) && /[ \t]/.test(vars.get(ref[2]) ?? '')) { args++; refs.push([...ref, 'arg']); }
    i = ref[1] - 1;
  }
  if (!carriers.length && !progs.length && !args) return null;
  carriers.sort((x, y) => x[0] - y[0]); // (in the order plainLine walks)
  const progCount = new Map();
  for (const p of progs) if (p[3] === 'prog') bump(progCount, p[2]);
  if (progs.length) {
    const at = new Set(refs.map((r) => r[0]));
    for (const p of progs) if (!at.has(p[0])) refs.push(p);
    refs.sort((x, y) => x[0] - y[0]);
  }
  const heads = progs.length ? [...carriers, ...progs].sort((x, y) => x[0] - y[0]) : carriers;
  for (const [at, , key, kind] of refs) if (kind === 'bare' || kind === 'prog' || (kind === 'cmd' && !quoted[at]) || kind === 'arg') bump(used, key);
  // R2 round 1, HIGH 1: a variable's text is used only when every statement of the command is one plain assignment, a carrier with
  // nothing but its words (no write, no method but .Invoke()), or a variable piped into one: any other statement may write it
  // (printf -v, declare "s=..", (gv s).Value = .., an API call). One pass over the statements
  const plainLine = () => {
    const cuts = /&&|\|\||(?<![<>])&(?!>)|[;\r\n|]/g;
    let c = 0;
    for (let from = 0; ;) {
      const m = cuts.exec(unmasked), to = m ? m.index : unmasked.length, seg = t.slice(from, to);
      while (c < heads.length && heads[c][0] < from) c++;
      if (seg.trim()) {
        const a = PLAIN_ASSIGN.exec(seg);
        if (c < heads.length && heads[c][0] < to) {
          const [start, end, commandVariable] = heads[c];
          if (!CARRIER_HEAD.test(t.slice(from, start))) return false;
          // A dot inside a literal filename argument is not a member access on the command variable.
          const plainArgs = commandVariable === true && /^(?:[ \t]+[\w./-]+)+[ \t]*$/.test(t.slice(end, to));
          if (!plainArgs && CARRIER_WRITES.test(unmasked.slice(end, to))) return false;
        } else if (a) {
          let k = from + a[0].length;
          while (t[k] === ' ' || t[k] === '\t') k++;
          const end = spans.get(k) ?? k + /^[\w./:@%+,-]*/.exec(t.slice(k, to))[0].length;
          if (t.slice(end, to).trim()) return false;
        } else if (!(piped.has(from) && /^[ \t]*(?:"?\$(?:\{[^{}"]{1,200}\}|[\w:]{1,200})"?[ \t]*)$/.test(seg))) return false;
      }
      if (!m) return true;
      from = to + m[0].length;
    }
  };
  let lineRead = false;
  const edits = [...printed], setsNames = subexpr || PS_SETS_NAME.test(unmasked), byApi = progs.length > 0 && PS_SETS_BY_API.test(t); // (once: not per variable)
  const setsAny = SH_SETS_ANY.test(unmasked) || SH_DEFAULT_SET.test(t); // ("${s:=..}" sets s from inside a double-quoted string)
  const mentionsIFS = /(?<![\w$])IFS(?!\w)/.test(t);
  for (const [a, b, key, kind] of refs) {
    if (PS_CONSTS.has(key)) continue;
    // the text may set the variable itself before it reads it (eval 's=..; eval $s'): never put in, unread
    if (kind === 'sq') return PS_UNREAD;
    // a called variable the line does not set is the seat's own (& $exe args); one set only to a script block ({ .. } or a Create,
    // whose code is read where it is made) runs that block
    // R2 round 4: only when the name stands nowhere else outside strings (no foreach ($g in ..), $g, $h = .., $g ??= ..), no setter by name
    // or API is in the line, and it is no pipeline item ($_, $PSItem)
    if (kind === 'prog' || kind === 'progq') {
      if (PS_FILLED_AUTO.has(key)) return PS_UNREAD;
      const alone = !setsNames && !(shAssigns.get(key) ?? 0) && !(bare.get(key) ?? 0) && !byApi
        && (seen.get(key) ?? 0) === (assigns.get(key) ?? 0) + (progCount.get(key) ?? 0);
      if (alone && (!assigns.get(key) || blocks.get(key))) continue;
      if (kind === 'progq') return PS_UNREAD;
    }
    // #7247: a name only bash assignments set, read in bash under another spelling, is not theirs but what the kept shell holds
    const spelled = bash && !assigns.get(key) && shSpelled.get(key);
    const value = spelled && !spelled.has(SPELLING.exec(t.slice(a, a + 512))?.[1]) ? undefined : vars.get(key);
    // #6946: a command-position variable the line never binds ($EDITOR, $GIT) is the seat's own environment, where every tool
    // call starts a fresh shell (freshShell, from the shim); anything in the line that can bind a name makes it unread
    // (a positional parameter is not the environment's: set -- can fill it in the line, so "$1" stays unread)
    if ((kind === 'cmd' || kind === 'src' || shellRefs.has(a)) && /^[a-z_]/.test(key) && !vars.has(key) && freshShell && !(scriptFields && (scriptFields === 'env' || (key === 'x' && kind !== 'inner'))) && !setsNames && !setsAny && !bare.get(key)) continue; // #7404: only the field a script fills ($X) is not the seat's
    // (an argument's statement runs no text: what may write the variable is any other binding of its name, read below)
    // a command that names IFS anywhere may change how the value splits where it runs (IFS=x; s=gitxpush..; eval $s): R2 round 2
    if (mentionsIFS) return PS_UNREAD;
    if (kind !== 'arg' && !lineRead) { lineRead = true; if (!plainLine()) return PS_UNREAD; }
    // known only if every $name outside a string is an assignment of it or a carrier's use: one used any other way (foreach ($s in ..),
    // $s, $t = .., a call's argument) may be written there
    // (bash's binding forms do not bind PowerShell's names: & or . of one is PowerShell's call, read by its own rule)
    if (setsNames || (setsAny && kind !== 'prog') || typeof value !== 'string' || (seen.get(key) ?? 0) !== (assigns.get(key) ?? 0) + (used.get(key) ?? 0)
      || (bare.get(key) ?? 0) !== (shAssigns.get(key) ?? 0)) return PS_UNREAD;
    // inside a longer double-quoted string the text goes in as it is, when it holds nothing that string would read
    if (kind === 'prog' && /^[\w./\\:-]+$/.test(value)) { edits.push([a, b, value]); continue; }
    if (kind === 'inner') { if (/["$`\\]/.test(value)) return PS_UNREAD; edits.push([a, b, value]); continue; }
    if (kind === 'src') { edits.push([a, b, value]); continue; } // #6946: the whole source <( ) is the text it runs
    if (kind === 'cmd' || kind === 'arg') { // (bash reads no quote, escape or operator in the split text: one there is unread)
      if (/["'`\\$;&|<>()\r\n]/.test(value)) return PS_UNREAD;
      edits.push([a, b, value]); continue;
    } // #6946: split into words and run, as typed
    edits.push([a, b, `'${value.split("'").join("''")}'`]);
  }
  if (unread) return PS_UNREAD;
  if (!edits.length) {
    if (t === base) return null;
    createdIn.set(t, created);
    return t;
  }
  // where the Creates stand in the text with the strings put in (each moved by the edits before it)
  const moved = new Set(), at0 = [...created].sort((x, y) => x - y);
  let out = '', at = 0, ci = 0;
  edits.sort((x, y) => x[0] - y[0]); // (#6946 adds refs after the carriers' own: put in by place)
  for (const [a, b, s] of edits) {
    if (a < at) continue; // (one place read twice)
    for (; ci < at0.length && at0[ci] < a; ci++) moved.add(at0[ci] - at + out.length);
    out += t.slice(at, a) + s; at = b;
    if (out.length > 4 * text.length + 65536) return PS_UNREAD;
  }
  for (; ci < at0.length; ci++) if (at0[ci] >= at) moved.add(at0[ci] - at + out.length);
  out += t.slice(at);
  createdIn.set(out, moved);
  return out;
}

// #6932: bash 5.3 runs ${ cmd; } and ${|cmd;} (an open brace and a space, tab, newline or |) in the current shell, in double quotes too. The rules
// read $( ) for every command and ${ } for some, so a second reading writes each such group as $( ): judged beside the first, it only adds
// refusals. One pass over the text with a stack of what is open (a double quote, a group, a brace, a parenthesis, a $( )): a quote that does
// not close, or a brace that does not match, leaves the rest of that group's openers changed and its closers as they are, which is still read
// #6938: a $( ) or ${ } group in double quotes that holds both a double quote and an apostrophe (echo "$(echo "it's"; gh pr merge 5)") is
// written with the outer word closed round it (""$( ... )""): its inner quotes then pair as they do for the shell, and what it runs stands in
// plain code. The rules that read the segments with the outer word open ended it at the first inner quote and took the apostrophe for an open one
const FUNSUB = /\$\{[ \t\n|]/;
const FUNSUB_OPEN = /\$\{(?=[ \t\n|])/g;
const funsubGate = (text) => FUNSUB.test(text) || (text.includes('$(') && text.includes("'") && text.includes('"'));
const FUNSUB_HEREDOC = /<<(-?)[ \t]*(?:([\x22\x27])([\w.-]+)\2|\\?([\w.-]+))/y;
function funsubRead(text) {
  if (!funsubGate(text)) return text;
  const edits = []; // { at, del, ins }: text[at, at + del) becomes ins
  let lost = false, at = text.length, dq = 0, sq = 0, esc = -1;
  const stack = []; // 'q' double quote, 'f' ${ cmd; } group, 'g' a brace, 'b' a bracket ($[ ], a subscript), 'p' a parenthesis or $( )
  const inQ = []; // by stack index: is the quote context there a double quote (a brace group keeps its parent's: ${x:-$( )} inside "...")
  const marks = []; // by stack index: where a group opened inside double quotes starts, and the quotes seen before it
  // Only a plain $( ) or ( ) group is read for a # comment or a << here-document (and a << there only when a blank leads it). In any other
  // group (${ }, { }, [ ], (( ), $(( ))) a # or << may be no comment or here-document, so the walk is lost there (R2, PR 545; lead's ruling).
  const ar = []; // by stack index: an arithmetic (( )) or $(( ))
  const odd = []; // by stack index: not a plain $( ) or ( ) group, and no quote
  let docs = [], oddN = 0, groupN = 0; // here-documents whose bodies start at the next line end; how many open groups are odd; how many are no quote
  const open = (kind, i, len) => {
    const here = stack.length ? inQ[stack.length - 1] : false;
    ar[stack.length] = kind === 'p' && ((len === 2 && text[i + 2] === '(') || (len === 1 && (text[i + 1] === '(' || (text[i - 1] === '(' && ar[stack.length - 1]))));
    odd[stack.length] = kind !== 'q' && !(kind === 'p' && !ar[stack.length]);
    if (odd[stack.length]) oddN++;
    if (kind !== 'q') groupN++;
    marks[stack.length] = here && kind !== 'g' && kind !== 'b' && kind !== 'k' ? { at: i, dq, sq } : null;
    inQ[stack.length] = kind === 'q' || ((kind === 'g' || kind === 'b' || kind === 'k') && here);
    stack.push(kind);
    if (kind === 'f') edits.push({ at: i, del: len, ins: '$(' });
  };
  const close = (i, last, ins) => {
    const mark = marks[stack.length - 1], kind = stack.pop();
    if (odd[stack.length]) oddN--;
    groupN--;
    if (ins !== null) edits.push({ at: i, del: 1, ins });
    if (mark && kind !== 'g' && dq > mark.dq && sq > mark.sq) { edits.push({ at: mark.at, del: 0, ins: '"' }); edits.push({ at: last, del: 0, ins: '"' }); }
  };
  // the end of the body of a here-document that starts at `from`: the index of the delimiter line's end, or -1 when it has none or the body
  // can run something (an unquoted delimiter and a $ or backtick in it)
  const bodyEnd = (doc, from) => {
    for (let pos = from; pos <= text.length;) {
      const nl = text.indexOf('\n', pos), end = nl < 0 ? text.length : nl;
      let line = text.slice(pos, end);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.word) {
        return !doc.quoted && /[$\x60]/.test(text.slice(from, pos)) ? -1 : end;
      }
      if (nl < 0) return -1;
      pos = nl + 1;
    }
    return -1;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    let top = stack[stack.length - 1];
    // a [ with no ] is a plain word to the shell: the ) or } that closes an outer group ends it
    if ((top === 'b' || top === 'k') && (c === ')' || c === '}')) { while (stack[stack.length - 1] === 'b' || stack[stack.length - 1] === 'k') close(i, i, null); top = stack[stack.length - 1]; }
    if (c === '\\') { i++; esc = i; }
    else if (top === 'q' && c === '"') { dq++; stack.pop(); }
    else if (c === '"') { dq++; open('q', i, 1); }
    else if (top !== 'q' && c === '$' && text[i + 1] === "'") { // $'...': a backslash holds the next character, a quote too
      let j = i + 2;
      for (; j < text.length && text[j] !== "'"; j++) if (text[j] === '\\') j++;
      if (j >= text.length) { lost = true; at = i; break; }
      sq++;
      i = j;
    } else if (top !== 'q' && c === '#' && (i === 0 || (' \t\n;&|('.includes(text[i - 1]) && esc !== i - 1))) {
      const nl = text.indexOf('\n', i);
      if (nl < 0 || oddN) { lost = true; at = i; break; } // no line end, or inside ${ } or (( )): not read as a comment, so the rest is read quote-free
      i = nl - 1;
    } else if (top !== 'q' && c === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') { i += 2; continue; }
      if (oddN || (groupN && i > 0 && !' \t\n'.includes(text[i - 1]))) { lost = true; at = i; break; }
      FUNSUB_HEREDOC.lastIndex = i;
      const h = FUNSUB_HEREDOC.exec(text);
      // the delimiter is the whole word after quote removal: one that goes on past the part read (<<"E"X is EX) or is no plain word is not read
      if (!h || !' \t\r\n;&|()<>'.includes(text[FUNSUB_HEREDOC.lastIndex] ?? ' ')) { lost = true; at = i; break; }
      if (h) { docs.push({ tabs: h[1] === '-', word: h[3] ?? h[4], quoted: Boolean(h[2]) || text[i + 2 + (h[1] ? 1 : 0)] === '\\' }); i = FUNSUB_HEREDOC.lastIndex - 1; } else i++;
    } else if (c === '\n' && docs.length && top !== 'q') {
      let from = i + 1, end = i;
      for (const doc of docs) {
        end = bodyEnd(doc, from);
        if (end < 0) break;
        from = end + 1;
      }
      docs = [];
      if (end < 0) { lost = true; at = i; break; }
      i = end - 1 < i ? i : end - 1;
    } else if (top !== 'q' && c === "'") {
      const e = text.indexOf("'", i + 1);
      if (e < 0) { lost = true; at = i; break; }
      sq++;
      i = e;
    } else if (c === '$' && text[i + 1] === '{') {
      if (' \t\n|'.includes(text[i + 2] ?? 'x')) open('f', i, 2); else open('g', i, 2);
      i++;
    } else if (c === '$' && text[i + 1] === '(') { open('p', i, 2); i++; }
    else if (top === 'q') { if (c === "'") sq++; }
    else if (c === '{') open('g', i, 1);
    else if (c === '[') open('b', i, 1);
    else if (c === '\x60') { if (top === 'k') close(i, i + 1, null); else open('k', i, 1); } // a backtick pair: a # in it ends at the closing backtick
    else if (c === '(') open('p', i, 1);
    else if (c === '}' && top === 'f') close(i, i + 1, ')');
    else if (c === '}' && top === 'g') close(i, i + 1, null);
    else if (c === ']' && top === 'b') close(i, i + 1, null);
    else if (c === ')' && top === 'p') close(i, i + 1, null);
  }
  if (!edits.length && !lost) return text;
  edits.sort((x, y) => x.at - y.at || x.del - y.del);
  let out = '', from = 0;
  for (const e of edits) { out += text.slice(from, e.at) + e.ins; from = e.at + e.del; }
  // where the walk lost step, every later opener is a $( (R2, PR 542): fail closed, as the backtick walk does
  if (!lost) return out + text.slice(from);
  const cut = Math.max(from, at);
  // and its quotes are dropped (R2, PR 545), so what a group there runs stands in plain code whatever the quotes round it pair as
  return out + text.slice(from, cut) + text.slice(cut).replace(FUNSUB_OPEN, '$(').replace(/[\x22\x27]/g, '');
}
// #7240: a launcher that takes its own arguments (timeout 5, stdbuf -oL, nice -n 5, taskset -c 0, flock -n f, parallel -j4, find ... -exec) starts the
// program after it, and the rules that read a command at a command position (an unread variable run as code, the strings of a script's code) did
// not see through it. The command is judged a second time with the launchers and their options taken off each statement, and refused if either
// reading refuses: nothing main refuses can pass, so this only ever adds a refusal. A word that is not an option or a value stops the walk,
// so what follows a launcher that takes a command of its own is never guessed at; a line over 100 KB is read as it stands
const UNWRAP_LAUNCHERS = new Set(['timeout', 'stdbuf', 'nice', 'ionice', 'nohup', 'env', 'setsid', 'taskset', 'chrt', 'flock', 'time', 'unbuffer', 'watch', 'parallel', 'xargs', 'command', 'exec', 'builtin', 'chroot']);
const UNWRAP_VALUE = /^(?:[\d.]+[smhd]?|0x[\da-f]+|[\d,-]+|[A-Z][A-Z\d]{1,9})$/;
const UNWRAP_HINT = /timeout|stdbuf|nice|ionice|nohup|env|setsid|taskset|chrt|flock|time|unbuffer|watch|parallel|xargs|command|exec|builtin|chroot|find|-ok/;
const UNWRAP_START = /(?:^|[;&|(\n{])[ \t]*(?:(?:then|do|else)[ \t]+)?(?:[A-Za-z_]\w*=[^\s"'`$\\]*[ \t]+)*/g;
const UNWRAP_WORD = /[ \t]*([^\s;&|()<>]+)/y;
const UNWRAP_QUOTED = /[ \t]*(?:\x22(?:[^\x22\\\x60\x24])*\x22|\x27[^\x27]*\x27)/y;
// In this literal cleanup, find binds the only operand to an immediate child with the given name prefix.
const FIND_BOUND_CLEANUP = /find[ \t]+\.[ \t]+-maxdepth[ \t]+1[ \t]+-name[ \t]+'[\w-]+\*?'(?:[ \t]+-mmin[ \t]+\+\d+)?[ \t]+-exec[ \t]+rm[ \t]+-rf[ \t]+\{\}[ \t]+(?:\+|\\;)[ \t]*(?=$|[;&|\n])/y;
function unwrapLaunchers(command) {
  if (command.length > 100000 || !UNWRAP_HINT.test(command)) return command;
  let out = '', from = 0;
  for (const m of command.matchAll(UNWRAP_START)) {
    const start = m.index + m[0].length;
    if (start < from) continue;
    let pos = start, seen = false, found = false, needFile = false, prevOpt = false;
    for (let n = 0; n < 40; n++) {
      UNWRAP_WORD.lastIndex = pos;
      const w = UNWRAP_WORD.exec(command);
      if (w === null) break;
      const word = w[1], name = word.replace(/^.*[\/\\]/, '');
      if (n === 0 && name === 'find') { // find ... -exec / -execdir / -ok / -okdir: the program is what follows
        FIND_BOUND_CLEANUP.lastIndex = pos;
        if (FIND_BOUND_CLEANUP.test(command)) break;
        let k = pos + w[0].length;
        for (let hops = 0; hops < 40; hops++) {
          UNWRAP_WORD.lastIndex = k;
          const f = UNWRAP_WORD.exec(command);
          if (f === null) break;
          k += f[0].length;
          if (/^-(?:exec|execdir|ok|okdir)$/.test(f[1])) { pos = k; seen = found = true; break; }
        }
        break;
      }
      if (n === 0 && /^-(?:exec|execdir|ok|okdir)$/.test(word)) { pos += w[0].length; seen = found = true; break; } // after the \; of an earlier -exec
      if (name === 'command' && /^[ \t]+-[pvV]*[vV]/.test(command.slice(pos + w[0].length, pos + w[0].length + 8))) break; // command -v pi prints where a name is: a lookup, no launcher
      if (UNWRAP_LAUNCHERS.has(name)) { seen = found = true; pos += w[0].length; needFile = name === 'flock'; continue; }
      if (!seen) break;
      if (/^[\x22\x27\x60\x24]/.test(word)) { // a plain quoted word right after an option is its value (env -S 'cmd'); any other is not read
        UNWRAP_QUOTED.lastIndex = pos;
        const q = prevOpt ? UNWRAP_QUOTED.exec(command) : null;
        if (q === null) { found = false; break; }
        pos += q[0].length;
        prevOpt = false;
        continue;
      }
      // an option, a number or signal, an x=1 word, or the lock file flock takes first: otherwise this is the program
      if (needFile && !word.startsWith('-')) needFile = false;
      else if (!(word.startsWith('-') || /^[A-Za-z_]\w*=/.test(word) || UNWRAP_VALUE.test(word))) break;
      pos += w[0].length;
      prevOpt = word.startsWith('-');
    }
    if (!found) continue;
    UNWRAP_WORD.lastIndex = pos;
    if (UNWRAP_WORD.exec(command) === null) continue; // nothing is left to run
    out += command.slice(from, start) + ' ';
    from = pos;
  }
  return from === 0 ? command : out + command.slice(from);
}
// #7294: keep the loop assignment visible and judge each literal board read at its normal command position.
const BOARD_READ_LOOP = /^([ \t]*for[ \t]+([a-z][a-z0-9_]*)[ \t]+in((?:[ \t]+(?:brief|mine|sessions|jobs))+)[ \t]*;[ \t]*do[ \t]+)cb[ \t]+\$\2[ \t]+--json([ \t]*;[ \t]*done[ \t]*;?[ \t]*)$/;
// Only a fresh PowerShell process proves a local message variable has no later reader.
const PS_TELL_LITERAL = /^[ \t]*\$(?<name>m|msg|message|note|body)[ \t]*=[ \t]*(?<literal>'[^'\x00-\x1f\u2018-\u201f]*')[ \t]*(?:;|\r?\n)[ \t]*(?<tell>cb[ \t]+tell[ \t]+[A-Za-z0-9_][A-Za-z0-9_.@-]*[ \t]+)\$\k<name>[ \t]*(?![\s\S])/i;
// #6720: the strings of pwsh and powershell -c / -Command / -EncodedCommand are PowerShell code, whatever shell the hook names: each is
// judged again as a command typed in PowerShell, once the command itself is allowed (the state evaluateBase keeps is per call)
// #7345: a command that is one quoted heredoc given to a script interpreter (scriptBody: python, node, deno, bun, ruby, perl on the first line, a closed body) and is refused
// only by the unknown-subcommand rule for gh: a body line that starts with gh and an assignment operator (gh ??= load(), gh = 1, gh += 1) is that program's own variable, not a
// command. It is read again with that one word renamed and every rule on, so a gh in a string the body hands to a shell (os.system("gh mm 5")) is still asked as ever (R1)
const GH_VARIABLE = /^([ \t]*)gh(?=[ \t]*(?:\?\?|\|\||&&|[-+*\/%^|&]|<<|>>)?=(?!=))/gm;
function scriptBodyGh(req, first) {
  if (first.allow || req?.tool !== 'shell' || typeof req.command !== 'string' || req.shell === 'powershell' || !/ is not a gh command /.test(first.reason ?? '')) return first;
  const body = scriptBody(req.command);
  const masked = body?.body.replace(GH_VARIABLE, '$1gh_');
  if (!body || masked === body.body) return first;
  const at = req.command.indexOf('\n') + 1;
  return evaluateBase({ ...req, command: req.command.slice(0, at) + masked + req.command.slice(at + body.body.length) });
}
export function evaluate(req) {
  const first = scriptBodyGh(req, evaluateBase(req));
  if (!first.allow || req?.tool !== 'shell' || typeof req.command !== 'string' || !/pwsh|powershell/i.test(req.command)) return first;
  const nested = nestedPowerShell(req);
  return nested === null || nested === undefined ? first : { allow: false, kind: 'role', reason: nested };
}
function evaluateBase(req) { // F5: the verdict lasts one evaluate
  if (req?.tool === 'shell' && req.shell === 'bash' && req.freshShell === true && typeof req.command === 'string') {
    const loop = BOARD_READ_LOOP.exec(req.command);
    if (loop) {
      const reads = loop[3].trim().split(/[ \t]+/).map(word => `cb ${word} --json`);
      req = { ...req, command: loop[1] + reads.join('; ') + loop[4] };
    }
  }
  if (req?.tool === 'shell' && req.shell === 'powershell' && req.freshShell === true && typeof req.command === 'string') {
    const message = PS_TELL_LITERAL.exec(req.command);
    if (message) req = { ...req, command: message.groups.tell + message.groups.literal };
  }
  // #6375: where the tool itself is PowerShell (psTool: the Claude PowerShell tool, OpenCode's powershell tool; never a shim's
  // guess from the platform, whose command may run under bash), a single-quoted here-string is written as the '...' string it is
  const ps = req?.tool === 'shell' && req.shell === 'powershell' && req.psTool === true && typeof req.command === 'string';
  const once = (r) => {
    bashOnly = r?.shell === 'bash';
    nameCache = new Map();
    unquoteCache = new Map();
    stripLong = new Map();
    scriptWhyMemo = new Map();
    scriptGitSegments = new Map();
    scriptParts = new Map();
    try {
      return evaluateFunsub(ps ? { ...r, command: psHereStrings(r.command) } : r);
    } finally {
      lastSegments = nameCache = unquoteCache = stripLong = scriptWhyMemo = scriptGitSegments = scriptParts = null;
      fedWhole = false; stripLast = null; stripShell = null; hsLast = null; seatCaps = null; bashOnly = false; createdIn.clear();
    }
  };
  const first = once(req);
  const plain = first?.allow && req?.tool === 'shell' && typeof req.command === 'string' ? psBracedPlain(req.command) : null;
  if (plain === null) return first;
  const second = once({ ...req, command: plain });
  return second?.allow ? first : second;
}
// #6675: PowerShell ends a braced variable ${...} at its first } (a backtick escapes one), so a quote inside one opens nothing
// there. The readers paired it with a later quote, as bash would, and the commands between went unread (echo ${@'<LF>}; x;
// echo ${<LF>'@} runs x in pwsh). Where a braced variable holds a quote, the text is judged a second time with each braced
// variable written as a plain $v, and a refusal of either reading stands. null: no braced variable holds a quote. One pass
// (a ${ with no } after it ends the scan: no later one can close either)
function psBracedPlain(text) {
  if (!text.includes('${')) return null;
  let out = '', from = 0, quoted = false;
  const js = jsBody(text); // #7077: there ${...} is a JS template's field, kept for its reading (PowerShell parses no heredoc)
  for (let k = text.indexOf('${'); k >= 0; k = text.indexOf('${', k)) {
    let j = k + 2, q = false;
    for (; j < text.length && text[j] !== '}'; j++) {
      if (text[j] === '`') j++;
      else if (/['"‘-„]/.test(text[j])) q = true;
    }
    if (j >= text.length) break;
    if (js && k >= js[0] && k < js[1]) { k = j + 1; continue; }
    quoted ||= q;
    out += text.slice(from, k) + '$v';
    from = k = j + 1;
  }
  return quoted ? out + text.slice(from) : null;
}
// #6375: PowerShell's @'<line end>...<line end>'@ holds every character as written, a ' too ("it's"), and the readers took its
// first inner ' for the close (cb huddle say 7 @' ... it's a reboot ... '@ was read as a reboot). Each one is rewritten as the same
// string in '...' form, an inner ' doubled (PowerShell's own escape), so every reader sees one literal word. Only where PowerShell
// opens one: outside quotes and comments, @' followed by blanks and a line end, closed by a line that starts with '@. A @"..."@
// here-string expands $( ) and is left as written, only stepped over. One pass.
// Fail closed (review): where PowerShell may read the text another way than this scan, nothing is rewritten and the text is
// judged as written, as on main: a lone carriage return (a line end to PowerShell), a curly quote (‘ ’ ‚ ‛ “ ” „ are quotes to
// PowerShell, and ’@ closes a here-string), a # that may start a comment where the scan cannot tell (after = or , or inside a
// word), a @' that does not start a token, a $( inside "..." (whose own quotes nest), or a braced variable ${...} anywhere (its
// name runs to the first }, so a @' or ' inside one opens nothing: review B2), the stop-parsing token --% (the rest of its line
// is plain arguments, a @' too: B3), a <# that does not start a token (no comment there: B4), or any character outside
// printable ASCII, tab, CR and LF (U+FEFF, U+00A0 are blanks to JS \s but may be word characters to PowerShell: B5)
const HERE_HEAD = /[ \t]*\r?\n/y;
const PS_UNSURE = /\r(?!\n)|\$\{|--%|[^\x20-\x7e\t\r\n]/;
function psHereStrings(text) {
  if (!text.includes("@'") || PS_UNSURE.test(text)) return text;
  let out = '', from = 0;
  const lineEnd = (k) => { const n = text.indexOf('\n', k); return n < 0 ? text.length : n; };
  const closing = (k, q) => { // the index of the \n before a line that starts with q@, at or after k
    for (let n = text.indexOf('\n', k); n >= 0; n = text.indexOf('\n', n + 1)) if (text[n + 1] === q && text[n + 2] === '@') return n;
    return -1;
  };
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (c === '`') { k++; continue; }
    if (c === '#') {
      if (k === 0 || /[\s;|&(){}]/.test(text[k - 1])) { k = lineEnd(k); continue; }
      return text;
    }
    if (c === '<' && text[k + 1] === '#') {
      if (k > 0 && !/[\s;|&(){}]/.test(text[k - 1])) return text;
      const e = text.indexOf('#>', k + 2);
      if (e < 0) break;
      k = e + 1;
      continue;
    }
    if (c === '@' && (text[k + 1] === "'" || text[k + 1] === '"')) {
      const q = text[k + 1];
      if (k > 0 && !/[\s(=,;|&{]/.test(text[k - 1])) return text;
      HERE_HEAD.lastIndex = k + 2;
      if (HERE_HEAD.test(text)) {
        const start = HERE_HEAD.lastIndex;
        const end = closing(start - 1, q);
        if (end < 0) break; // never closed: PowerShell runs none of it, and the text stays as written
        if (q === "'") {
          const body = text.slice(start, end).replace(/\r$/, '');
          out += `${text.slice(from, k)}'${body.replace(/'/g, "''")}'`;
          from = end + 3;
        }
        k = end + 2;
        continue;
      }
    }
    if (c === "'") { const e = text.indexOf("'", k + 1); if (e < 0) break; k = e; continue; } // '' is a close and an open: the same
    if (c === '"') {
      let e = k + 1;
      while (e < text.length && text[e] !== '"') { if (text[e] === '$' && text[e + 1] === '(') return text; e += text[e] === '`' ? 2 : 1; }
      k = e;
      continue;
    }
  }
  return out + text.slice(from);
}
// #6932: bash 5.3's ${ cmd; } group runs cmd: an allowed text holding one is judged again with each read as $( cmd; ), and a
// refusal of either reading stands
function evaluateFunsub(req) {
  // #6914: a python heredoc body that can start no process is read with its backticks as blanks (PowerShell has no heredoc)
  const inert = req?.tool === 'shell' && typeof req.command === 'string' && req.shell !== 'powershell' ? inertScript(req.command) : null;
  if (inert !== null && inert !== req.command) req = { ...req, command: inert };
  const first = evaluateOne(req);
  const command = req?.command;
  // the same command with its launchers taken off (#7240): a refusal of either reading stands
  const unwrapped = (out) => {
    if (!out.allow || req?.tool !== 'shell' || typeof command !== 'string') return out;
    const bare = unwrapLaunchers(command);
    if (bare === command) return out;
    const inner = evaluateOne({ ...req, command: bare });
    return inner.allow ? out : { ...inner, reason: `${inner.reason} (read without the launcher before the program)` };
  };
  if (!first.allow || typeof command !== 'string' || !funsubGate(command)) return unwrapped(first);
  const read = funsubRead(command);
  if (read === command) return unwrapped(first);
  const second = evaluateOne({ ...req, command: read });
  return unwrapped(second.allow ? first : second);
}
function evaluateOne(req) {
  const block = (kind, reason) => ({ allow: false, kind, reason });
  try {
    const { tool, command, role = null, caps, protectedBranches = [], allowAsk = false, agent = null, paths, readScript = null, hosts = [], deployHost, stdin = false, shell, cwd, searched, freshShell = false } = req ?? {};
    seatCaps = null;
    if (role !== null && role !== undefined && role !== '') {
      // #6854: the seat's capabilities from CB_CAPS; without it only a built-in role, by today's table
      const given = parseCaps(caps);
      if (given === null) {
        return block('input', `CB_CAPS ${JSON.stringify(String(caps)).slice(0, 80)} is not a capability list (comma-separated words of ${CAPS.join(', ')}, or none): start the session with cb squad up, which sets it from the board`);
      }
      if (!ROLE_NAME.test(String(role))) {
        return block('input', `unknown CB_ROLE ${JSON.stringify(String(role)).slice(0, 40)}: a role name is lower-case letters, digits and dashes (the board's role library)`);
      }
      if (given === undefined && !ROLES.includes(role)) {
        return block('input', `unknown CB_ROLE ${JSON.stringify(role)}: not a built-in role, and this seat has no CB_CAPS, so no capability is known: start the session with cb squad up, which sets both from the board's role library`);
      }
      if (given !== undefined) seatCaps = given;
    }
    // #4002 install gate: a pane with CB_AGENT is a board seat (cb squad up sets CB_AGENT and CB_ROLE together), so no
    // role there means a broken launch, never a hand-started session: block rather than skip every role rule.
    if (!role && typeof agent === 'string' && agent.trim()) {
      return block('input', `CB_ROLE is not set in this board seat (CB_AGENT=${JSON.stringify(agent.trim()).slice(0, 40)} is), so no role rule could apply: start the session with cb squad up, which sets both`);
    }
    if (tool === 'shell') {
      if (typeof command !== 'string') return block('input', 'guard could not read hook input (the command is not a string)');
      const typedShell = shell === 'bash' ? null : shell === 'powershell' ? 'powershell' : 'unknown';
      stripLast = null; fedWhole = false; stripShell = typedShell; fedWhole = fedOf(command); // F5
      // #4849: the shell rules a typed command gets (danger, protected push, role rules, an unplaceable redirect). A command
      // fed to a shell on its stdin (printf '...' | bash, bash <<< '...') is judged by all of them as the text it hands over,
      // as if typed; a payload the guard cannot read refuses. Each payload goes through this again, a few levels down and a
      // fixed number in all, which keeps the work linear
      const budget = { left: 32 };
      let unreadVar = false; const psJudged = new Set(); // #6628 (each text with its strings put in judged once)
      let inScript = 0; // #7101: judging a string a script hands to a shell (every reading below it too)
      let scriptEnv = false; // #7404: ... of a script that sets its own environment
      const parameterCommands = new Set();
      const judge = (command, depth, fromScript = false) => {
      const psForeachValue = depth === 0 && shell === 'powershell' && PS_FOREACH_VALUE.test(command);
      if (PARAM_HINT.test(command)) parameterCommands.add(command);
      stripShell = depth ? null : typedShell; // #6919: a payload goes to a shell this hook does not name
      // #6920: a line whose shell the hook does not name may be PowerShell too: only a bash line keeps the bash reading alone
      const spellings = readings(command, shell, shell !== 'bash').flatMap((r) => unredirected(r)); // #4776, #4803
      for (const written of spellings) {
        // #4737: judged as written, then with split and built names read out (only when that changes something)
        const shown = revealed(written, shell);
        // A quote inside a heredoc body or a comment is no quote of the command (it's, # it's), and pairs with a later one, so the
        // lines between are read as quoted text and a split name on them is missed. Each uncommented variant is read out too, and
        // each line on its own, joined back and judged as one text: a reading that can only add a block
        const readOut = [shown];
        // #5165: the text with the words of a set -- put where "$@", $@ and $N name them is one more reading beside the revealed one, never in
        // place of it (a quote in the set's words can change how the rest pairs)
        const spliced = spliceSet(written);
        let splicedShown = null;
        if (spliced !== written) readOut.push((splicedShown = revealed(spliced, shell)));
        for (const v of withUncommented(written)) {
          if (v !== written) readOut.push(revealed(v, shell));
          if (v.includes('\n')) readOut.push(revealedByLine(v, shell));
        }
        // the strings of the line as written too: reading names out can change how its quotes pair
        // each distinct text once: a reading that changed nothing is the text again, and its strings need no second walk
        const inner = [...new Set([...new Set([written, ...readOut])].flatMap((r) => innerCommands(stripMessages(r), shell)))];
        if (inner.length > MAX_SPLIT_STRINGS) return block('input', TOO_MANY_STRINGS);
        // #4777: and each again without the comments that hold a quote. #5114: and with split command words read bare
        for (const text of [...new Set([written, ...readOut, bareCommands(shown), ...(splicedShown === null ? [] : [bareCommands(splicedShown)]), ...inner])].flatMap(withUncommented)) {
          const danger = check(sparePatterns(text, shell, false, true)); // #4923, #7372
          if (danger) return block('dangerous', danger);
          const branch = protectedPush(text, Array.isArray(protectedBranches) ? protectedBranches : []);
          if (branch) return block('dangerous', pushReason(branch));
          const byRole = checkRole(text, role, { readScript, hosts, deployHost, shell, cwd, protectedBranches: Array.isArray(protectedBranches) ? protectedBranches : [], fromScript, freshShell: freshShell === true, psForeachValue });
          if (byRole) return block('role', byRole);
        }
        // #6628, #6935: the strings eval, a scriptblock or iex runs, judged as typed. A variable whose text is not in the command is
        // refused last, so a rule with more to say about the command (an interactive session, #4626) says it first
        if (role) {
          const ps = psCodeStrings(written, freshShell === true, shell !== 'powershell', inScript > 0 && (scriptEnv ? 'env' : 'fields'));
          if (ps === PS_UNREAD || ps === PS_CALLED) unreadVar = ps;
          else if (ps !== null && !psJudged.has(ps)) {
            psJudged.add(ps);
            if (depth >= 3 || --budget.left < 0) return block('input', FED_TOO_DEEP);
            const why = judge(ps, depth + 1);
            if (why) return why;
          }
        }
      }
      if (shell !== 'bash' && psLaunchUnread(command)) return block('input', PS_LAUNCH_UNREAD); // #7170
      if (readings(command, shell).some((r) => unplacedRedirect(r, shell))) return block('input', UNPLACED); // #7046: same as a script, bash does not also drop \"
      // #4852: a body the command writes to a file it runs, or pipes to a shell, is judged as the commands it is
      const wrote = writtenAndRun(command);
      // the role rules bind a seat only: a hand-started session (no role) keeps the dangerous-command rules alone
      if (wrote.refuse && role) return block('role', wrote.refuse);
      for (const body of wrote.bodies) {
        const why = scriptTextWhy(body, role, Array.isArray(hosts) ? hosts : [], deployHost, Array.isArray(protectedBranches) ? protectedBranches : [], shell);
        if (why) return block(role ? 'role' : 'dangerous', `a heredoc body the command then runs is ${why}`);
      }
      const fed = fedPayloads(command, Boolean(role)); // #5253: no role, the dangerous-command rules only
      if (fed === null) return block('input', FED_UNREADABLE);
      const filters = filterPayloads(command);
      if (filters === null) return block('input', FILTER_UNREAD);
      for (const payload of filters) fed.push(payload);
      if (fed.length && depth >= 3) return block('input', FED_TOO_DEEP);
      for (const payload of fed) {
        if (--budget.left < 0) return block('input', FED_TOO_DEEP);
        const why = judge(payload, depth + 1);
        if (why) return why;
      }
      // #6629: the strings a script that can start a process may hand to a shell. They are read a few levels down already, so a
      // string is judged without reading its own strings again
      if (shell !== 'bash' && role && !can(role, 'merge') && psReflection(stripMessages(command))) return block('role', REFLECTION_REASON);
      if (fromScript) return null;
      const scripted = scriptPayloads(command, shell);
      if (scripted === EXE_UNREAD) return block('input', EXE_UNREAD);
      if (scripted === null) return block('input', SCRIPT_UNREADABLE);
      // #7077: a JS template's field that is the program word of the string (it starts it) is the script's own program, as
      // g + " push" is: such a string is judged twice, with that field as a filled word, $X, by every rule but the unread-variable
      // one (its verdict is dropped), and with it as a plain word by every rule. Any other field (given to a shell, eval, source,
      // env, a pipe; R1 on PR 648) is $X in both, by every rule
      const lead = (s, field) => s.replace(LEAD_FIELD, (_m, gap) => gap + field).replaceAll(JS_FIELD, '$X');
      const led = scripted.filter((s) => LEAD_FIELD.test(s));
      // #7101: the script fills its fields and may set its own environment, so what it hands a shell is never read as a fresh
      // shell's (where a variable the line does not set is the seat's own)
      inScript++;
      const envWas = scriptEnv;
      scriptEnv ||= SETS_ENV.test(command);
      try {
      for (const [list, unread] of [[scripted.map((s) => lead(s, 'x')), true], [led.map((s) => lead(s, '$X')), false]]) {
        if (!list.length) continue;
        const alone = list.filter((s) => !STANDS_ALONE(s));
        if (alone.length > SCRIPT_ALONE_MAX) return block('input', SCRIPT_UNREADABLE);
        const lines = list.filter(STANDS_ALONE);
        for (const payload of lines.length ? [...alone, lines.join('\n')] : alone) {
          const was = unreadVar;
          const why = judge(payload, depth + 1, true);
          if (!unread) unreadVar = was;
          if (!why) continue;
          // the string itself, or the one line of the joined text that is refused alone (only on the way to a refusal)
          const named = alone.includes(payload) ? payload : lines.find((l) => judge(l, depth + 1, true)) ?? payload;
          return { ...why, reason: `${why.reason} (a string the script here may hand to a shell: ${JSON.stringify(named.slice(0, 80))})` };
        }
      }
      } finally { inScript--; scriptEnv = envWas; }
      return null;
      };
      const verdict = judge(command, 0);
      if (verdict) return verdict;
      stripShell = typedShell;
      // #4626: only where the tool keeps a stdin open (Codex's exec_command) and only in a role seat
      const typed = stdin === true && role ? readings(command).flatMap((r) => unredirected(r, outputOnly)) : [];
      const session = typed.map((text) => stdinSession(text, shell)).find(Boolean) ?? null;
      if (session) return block('role', SESSION(session));
      if (unreadVar) return block('role', unreadVar);
      // Judge the typed source after existing verdicts, using the named shell's expansion rules.
      for (const text of parameterCommands) {
        const ps = shell === 'powershell', joined = text.replace(ps ? /`\r?\n/g : /\\\r?\n/g, '');
        if (parameterBuildsCommand(text, ps) || (joined !== text && parameterBuildsCommand(joined, ps))) return block('role', GLUE_NAME_BUILT);
      }
      return { allow: true };
    }
    // a plan update (Codex update_plan) changes nothing outside the session, like Claude's own plan tool
    if (tool === 'plan') return { allow: true };
    if (tool === 'edit') {
      if (readOnlySeat(role)) return block('role', `editing files: ${readsOnly(role)}`);
      // A shim that passes paths (an adapter's native edit tool, #4002) gets the fence and the secret rule on each, as a
      // shell command does; no target it could read blocks. Like the shell fence, only for a role seat.
      if (role && paths !== undefined) {
        if (!Array.isArray(paths) || paths.length === 0) return block('input', 'guard could not read the edit\'s target path: an edit whose target the guard cannot see is blocked');
        for (const p of paths) {
          const why = editFence(p);
          if (why) return block('role', why);
        }
      }
      return { allow: true };
    }
    // an adapter's native read tool (OpenCode read, grep, glob, list): no secret file into the context (#4347), like a
    // shell read; reading is otherwise open to every role
    if (tool === 'read') {
      // listing (#4964): the call shows names only (Pi's ls and find), so a folder whose files are private may be named
      if (role && Array.isArray(paths) && paths.some((p) => secretPath(p, req.listing === true))) return block('role', SECRET);
      // searched: the folders a content search reads downwards (#5012)
      if (role && Array.isArray(searched) && searched.some(aboveProtected)) return block('role', ABOVE_REASON);
      return { allow: true };
    }
    if (tool === 'ask') return allowAsk === true ? { allow: true } : block('ask', ASK);
    return block('input', `unrecognized tool (${JSON.stringify(tool) ?? 'none'})`);
  } catch (e) {
    // a refusal a reading raised on purpose (a name built from a substitution it cannot read): the block, not a guard error
    if (e instanceof Refusal) return block('input', e.message);
    return block('input', `guard error (${String(e?.message ?? e).slice(0, 200)})`);
  }
}

// #5208: a shim must answer inside its hook's timeout and without dying. An out-of-memory abort (exit 134) or a hook
// timeout prints nothing, and the agent runs the command as if the hook had not existed, so a shim never judges in its
// own process: it runs the judgement in a child process (the shim file itself, started with --cb-guard-child, the hook
// input on stdin, its answer as JSON on stdout) and blocks on any non-zero exit, signal, unreadable answer, or a child
// still running at the bound, which it kills. A process, not a thread: a worker's heap limits miss some growth (a Map, a
// Set, one huge split) and abort the whole process. The child gets this process's real environment (a copy made here
// would be case-sensitive on Windows: cb_role is CB_ROLE there). `file` is the shim's path; makeBlock(reason) shapes the
// block in the shim's own CLI format. CB_GUARD_BOUND_MS may only make the bound shorter.
const GUARD_BOUND_MS = 8000;
// #6412 (Q4158): the bound above counts the judging only, from the child's "loaded" (one blank it writes before it reads its input;
// JSON.parse skips it). Starting it (node and the guard's modules: 5-33 s on a loaded PC, against 2-5 ms of judging) has a bound of
// its own, counted from this hook process's own start, so the whole answer stays under the agent's hook timeout, past which the
// hook is skipped (allowed): Claude's default 60 s (checkWiring refuses an explicit one under 35 s), Codex and Cursor 30 s, agy and
// the OpenCode and Pi plugins 15 s. A child that never says it loaded (an older shim) is held to this bound alone. Both refuse.
const START_BOUND_MS = { 'shim-claude.mjs': 30_000, 'shim-codex.mjs': 25_000, 'shim-cursor.mjs': 25_000 };
export const startBound = (file) => START_BOUND_MS[String(file).split(/[\\/]/).pop()] ?? 12_000;
const shorter = (value, most) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.min(n, most) : most; };
export async function runGuarded(file, raw, makeBlock, env = process.env) {
  const { spawn } = await import('node:child_process');
  const { setPriority, constants } = await import('node:os');
  const bound = shorter(env.CB_GUARD_BOUND_MS, GUARD_BOUND_MS);
  const start = shorter(env.CB_GUARD_START_MS, startBound(file));
  return new Promise((done) => {
    let child = null, over = false, timer = null, out = '', loaded = false;
    const finish = (answer) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* already gone */ }
      done(answer);
    };
    const fail = (why) => finish(makeBlock(`Blocked: guard ${why}`));
    const left = () => Math.max(0, start - performance.now()); // performance.now(): ms since this process started
    timer = setTimeout(() => fail(`did not start its judge within ${start} ms, so the command is refused (the machine is too busy; a hook that overruns would be skipped)`), left());
    try {
      child = spawn(process.execPath, ['--max-old-space-size=512', file, '--cb-guard-child'], { env: process.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      // #6412: on a busy PC the bound is spent starting this process, not judging (2-5 ms): above normal priority, a CPU
      // spike delays it less. Windows needs no privilege for it; elsewhere it is refused and the judge keeps its priority
      try { setPriority(child.pid, constants.priority.PRIORITY_ABOVE_NORMAL); } catch { /* not allowed here */ }
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        out += d;
        if (out.length > 1_000_000) return fail('gave an answer too long to be one');
        if (loaded || over) return;
        loaded = true; // the judging bound from here, never past the start-up bound's end
        clearTimeout(timer);
        timer = left() < bound
          ? setTimeout(() => fail(`did not answer within ${start} ms of the hook starting, so the command is refused (the machine is too busy; a hook that overruns would be skipped)`), left())
          : setTimeout(() => fail(`did not answer within ${bound} ms, so the command is refused (a hook that overruns would be skipped)`), bound);
      });
      child.stdin.on('error', () => {}); // a child that died first: its exit says so
      child.on('error', (e) => fail(`could not start its judge (${String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 120)})`));
      child.on('close', (code, signal) => {
        if (code !== 0) return fail(code === null ? `judge was stopped by ${signal}` : `judge stopped with exit ${code} (out of memory or a crash)`);
        let m;
        try { m = JSON.parse(out); } catch { return fail('gave an unreadable answer'); }
        if (m === null || typeof m !== 'object' || Array.isArray(m)) return fail('gave an unreadable answer');
        finish(m);
      });
      child.stdin.end(raw);
    } catch (e) {
      fail(`could not start its judge (${String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 120)})`);
    }
  });
}
