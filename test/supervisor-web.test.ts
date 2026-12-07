// #6857 slice 3: the settings page's Supervisor section, its pure parts and how they line up with db/schema.sql and the
// server. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RULES, minutesProblem, whyLines, plannedLine, ageWords, type View } from '../web/src/lib/supervisor.ts';
import { NO_ACTOR } from '../web/src/lib/api.ts';

const root = join(import.meta.dirname, '..');
const schema = readFileSync(join(root, 'db', 'schema.sql'), 'utf8');

test('the page names every rule the schema defines, and no other', () => {
  const body = schema.match(/create function cb\._supervisor_rule_defs\(\)[\s\S]*?\$\$;/)![0];
  const inSchema = [...body.matchAll(/'([a-z_]+)', jsonb_build_object\('default'/g)].map((m) => m[1]!).sort();
  assert.ok(inSchema.length >= 13, inSchema.join(','));
  assert.deepEqual(RULES.map((r) => r.key).sort(), inSchema);
  for (const r of RULES) assert.ok(r.label && r.help, r.key);
});

test('minutes are checked as the server checks them: a whole number within the bounds', () => {
  const rule = { value: 20, default: 20, set: false, min: 5, max: 240 };
  assert.equal(minutesProblem(rule, '30'), null);
  assert.equal(minutesProblem(rule, '5'), null);
  assert.equal(minutesProblem(rule, '240'), null);
  for (const bad of ['4', '241', '7.5', '', 'x', '-1']) assert.equal(minutesProblem(rule, bad), 'A whole number of minutes from 5 to 240.', bad);
});

test('the view reads as sentences, grouped by what was held back', () => {
  const view: View = { paused: false, planned: ['start sv-B1@m'], groups: [], leaving: [], capacity: null, why: [
    { what: 'close', seat: 'sv-B2@m', why: 'idle 14 of 20 min' },
    { what: 'start', group: 'builder/main', why: '2 cards wait beyond the 2 seats the squad allows' },
    { what: 'close', seat: 'sv-R1@m', why: 'work for its role waits' },
  ] };
  assert.deepEqual(whyLines(view), [
    { what: 'Not started', lines: ['builder/main: 2 cards wait beyond the 2 seats the squad allows'] },
    { what: 'Not closed', lines: ['sv-B2@m: idle 14 of 20 min', 'sv-R1@m: work for its role waits'] },
  ]);
  assert.equal(plannedLine('start sv-B1@m', false), 'Start sv-B1@m');
  assert.equal(plannedLine('close sv-B1@m', true), 'Would close sv-B1@m (paused)');
});

test('the age of a view', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  assert.equal(ageWords('2026-12-07T09:59:40Z', now), 'just now');
  assert.equal(ageWords('2026-12-07T09:58:00Z', now), '2 min ago');
  assert.equal(ageWords('2026-12-07T07:00:00Z', now), '3 h ago');
  assert.equal(ageWords(null, now), 'never');
});

test('the server lets the page read the view and the rules, and only Ahmed set a rule', () => {
  const rpc = readFileSync(join(root, 'server', 'rpc.ts'), 'utf8');
  for (const fn of ['supervisor_rules_of', 'supervisor_view_of', 'supervisor_rule_set']) assert.ok(rpc.includes(`'${fn}'`), fn);
  const main = readFileSync(join(root, 'server', 'main.ts'), 'utf8');
  assert.match(main.match(/const OWNER_ONLY = new Set\(\[[^\]]*\]\)/)![0], /'supervisor_rule_set'/);
  assert.ok(NO_ACTOR.has('supervisor_rules_of') && NO_ACTOR.has('supervisor_view_of') && !NO_ACTOR.has('supervisor_rule_set'));
});
