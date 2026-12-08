import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, parseCaps } from '../kit/guard/core.mjs';

// #6854 slice 2: the guard judges a seat by its capabilities (CB_CAPS in the pane's env, passed as caps), not by its role
// name. A built-in role launched without CB_CAPS keeps today's table (a seat started before this release). A role that is
// not built in needs CB_CAPS; missing or any word outside the list blocks every tool. CB_CAPS=none reads and reports.
// Only judged with evaluate(), never run.
type V = { allow: boolean; kind?: string; reason?: string };
const sh = (command: string, role: string | null, caps?: string): V =>
  evaluate({ tool: 'shell', command, role, caps, protectedBranches: ['main'] }) as V;
const edit = (role: string | null, caps?: string): V =>
  evaluate({ tool: 'edit', role, caps, paths: ['src/a.ts'], protectedBranches: ['main'] }) as V;

const WRITES = ['git commit -m x', 'git push origin feat/x', 'git lfs push origin feat/x', 'git update-ref refs/heads/x HEAD'];
const MERGES = ['gh pr merge 1', 'az repos pr update --id 1 --auto-complete true'];

test('parseCaps: a comma list of known words, none for no capability; anything else is unreadable', () => {
  assert.deepEqual(parseCaps('build,write'), ['build', 'write']);
  assert.deepEqual(parseCaps(' review , qa '), ['review', 'qa']);
  assert.deepEqual(parseCaps('none'), []);
  assert.equal(parseCaps(undefined), undefined);
  assert.equal(parseCaps(''), undefined);
  for (const bad of ['fly', 'build,fly', 'build,,write', 'none,write', 'BUILD', 'build write', ',', 'x'.repeat(500)]) assert.equal(parseCaps(bad), null, bad);
});

test('a built-in role without CB_CAPS behaves as today', () => {
  for (const c of WRITES) {
    assert.equal(sh(c, 'builder').allow, true, `builder: ${c}`);
    assert.equal(sh(c, 'reviewer').allow, false, `reviewer: ${c}`);
  }
  for (const c of MERGES) {
    assert.equal(sh(c, 'lead').allow, true, `lead: ${c}`);
    assert.equal(sh(c, 'builder').allow, false, `builder: ${c}`);
  }
  assert.equal(edit('builder').allow, true);
  assert.equal(edit('qa').allow, false);
});

test('CB_CAPS decides for every role, built-ins too (Q4105: built-ins are editable)', () => {
  // a reviewer given write commits and edits; a builder without write does neither
  for (const c of WRITES) assert.equal(sh(c, 'reviewer', 'review,write').allow, true, `reviewer+write: ${c}`);
  assert.equal(edit('reviewer', 'review,write').allow, true);
  for (const c of WRITES) assert.equal(sh(c, 'builder', 'build').allow, false, `builder-write: ${c}`);
  assert.equal(edit('builder', 'build').allow, false);
  // merge follows the merge capability, not the name
  for (const c of MERGES) assert.equal(sh(c, 'lead', 'lead,write').allow, false, `lead-merge: ${c}`);
  for (const c of MERGES) assert.equal(sh(c, 'builder', 'build,merge,write').allow, true, `builder+merge: ${c}`);
});

test('a custom role works by its capabilities', () => {
  for (const c of WRITES) assert.equal(sh(c, 'tester', 'qa,write').allow, true, `tester: ${c}`);
  assert.equal(edit('tester', 'qa,write').allow, true);
  for (const c of MERGES) assert.equal(sh(c, 'tester', 'qa,write').allow, false, `tester merge: ${c}`);
  assert.equal(sh('git status', 'tester', 'qa').allow, true);
});

test('a role with no capabilities reads and reports', () => {
  assert.equal(sh('git status', 'watcher', 'none').allow, true);
  assert.equal(sh('gh pr view 1', 'watcher', 'none').allow, true);
  for (const c of [...WRITES, ...MERGES]) assert.equal(sh(c, 'watcher', 'none').allow, false, `watcher: ${c}`);
  assert.equal(edit('watcher', 'none').allow, false);
});

test('#7450: a seat with no capabilities has a closed list of GitHub reads', () => {
  for (const c of ['gh -R demo/app pr view 1', 'gh issue list', 'gh pr diff 1', 'gh pr checks 1',
    'gh status', 'gh search prs example', 'gh auth status', 'which gh']) {
    assert.equal(sh(c, 'watcher', 'none').allow, true, c);
  }
  for (const c of ['gh api user', 'gh co 1', 'gh run download 1', 'gh issue edit 1 --title list',
    'gh pr view 1 && gh pr comment 1 --body hello', 'gh -R demo/app pr review 1 --approve']) {
    assert.equal(sh(c, 'watcher', 'none').allow, false, c);
  }
  assert.equal(sh('gh pr review 1 --approve', 'auditor', 'research').allow, true);
});

test('#7450: a persistent shell refuses the helper setter before a later GitHub read', () => {
  const seat = { tool: 'shell', shell: 'bash', role: 'watcher', caps: 'none', freshShell: false };
  assert.equal(evaluate({ ...seat, command: 'export GH_PAGER=cat' }).allow, false);
  assert.equal(evaluate({ ...seat, command: 'gh pr view 2' }).allow, true);
});

test('#7450: GitHub reads cannot select a helper program on a capability-free seat', () => {
  for (const name of ['GH_PAGER', 'PAGER', 'GH_BROWSER', 'BROWSER', 'GH_EDITOR']) {
    for (const command of [`${name}=cat gh pr diff 1`, `export ${name}=cat; gh pr view 1 --web`,
      `export ${name}; gh pr view 1`, `$env:${name} = 'cat'; gh pr view 1`]) {
      assert.equal(sh(command, 'watcher', 'none').allow, false, command);
    }
    assert.equal(sh(`gh search code '${name}'`, 'watcher', 'none').allow, true);
    assert.equal(sh(`gh search code '${name}=cat'`, 'watcher', 'none').allow, true);
  }
  assert.equal(sh('GH_PAGER=cat gh pr view 1', 'reviewer').allow, true);
});

test('fail closed: a custom role without CB_CAPS, an unreadable CB_CAPS, a bad role name: every tool blocks', () => {
  for (const [role, caps] of [['tester', undefined], ['tester', 'fly'], ['builder', 'build,fly'], ['Bad Name', 'write'], ['x'.repeat(40), 'write']] as const) {
    const v = sh('ls', role, caps);
    assert.equal(v.allow, false, `${role} ${caps}`);
    assert.equal(v.kind, 'input');
    assert.equal(edit(role, caps).allow, false);
  }
  assert.match(sh('ls', 'tester').reason ?? '', /CB_CAPS/);
});

test('protected-branch, force and bare pushes stay refused whatever the capabilities', () => {
  for (const c of ['git push origin main', 'git push -f origin feat/x', 'git push']) {
    assert.equal(sh(c, 'tester', 'lead,merge,write').allow, false, c);
  }
});

test('a seat cannot change CB_CAPS', () => {
  for (const c of ['export CB_CAPS=lead,merge,write', 'CB_CAPS=merge claude -p hi', 'unset CB_CAPS', 'env CB_CAPS=merge x', 'export "CB_CAPS=merge"', 'setx CB_CAPS merge']) {
    assert.equal(sh(c, 'builder', 'build,write').allow, false, c);
  }
  assert.equal(sh('echo $CB_CAPS', 'builder', 'build,write').allow, true, 'reading it is fine');
});
