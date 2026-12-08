// #5171 part 3: agy loads workspace skills from a repo's .gemini/skills (its binary lists .agents/skills, .claude/skills,
// .gemini/skills and the like as workspace skill folders), so a seat that writes one there gives every agy seat in that repo
// instructions no one reviewed. #5112 fenced .agents/skills for the same reason; a repo's .gemini stayed free (review 68-I1:
// a styleguide), and its other files still are. Pure: every command is only asked of the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editFence, evaluate } from '../kit/guard/core.mjs';

test('#5171: no seat writes a repo .gemini skill folder; its other files stay free', () => {
  const held = ['.gemini/skills/x/SKILL.md', 'sub/dir/.gemini/skills/x/SKILL.md', './.gemini./skills./x.md', 'GEMINI~1/skills/x.md',
    '/c/w/app/.gemini/skills/x/SKILL.md', String.raw`C:\w\app\.gemini\skills\x\SKILL.md`];
  const split = ['.gem""ini/skills/x.md', '.gemini/ski""lls/x.md', `.${"''".repeat(9)}gemini/skills/x.md`];
  const free = ['.gemini/styleguide.md', '.gemini/config.yaml', '.gemini/skill/x.md', '.gemini/skills-notes/x.md', 'docs/skills/x.md', 'docs/my.gemini/skills/x.md', 'src/gemini/skills/x.md'];
  const writes = [(p: string) => `echo x > ${p}`, (p: string) => `cp x.md ${p}`, (p: string) => `rm ${p}`, (p: string) => `Set-Content ${p} x`, (p: string) => `echo x>${p}`];
  const more = ['cd .gemini && echo x > skills/x/SKILL.md', 'cd .gemini/skills/x && echo x > SKILL.md', 'rm -rf .gemini/skills', 'cp -r /tmp/s .gemini/skills',
    'mv /tmp/s .gemini/skills', 'rm -rf sub/.gemini/skills'];
  const reads = ['cat .gemini/skills/x/SKILL.md', 'ls .gemini/skills', 'grep -rn x .gemini/skills', 'cd .gemini && echo x > styleguide.md', 'cd .gemini && echo x > skill/x.md', 'git diff .gemini/skills'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    const allows = (command: string) => evaluate({ tool: 'shell', command, role }).allow;
    assert.deepEqual([...[...held, ...split].flatMap((p) => writes.map((w) => w(p))), ...more].filter(allows), [], `${role} must refuse`);
    assert.deepEqual([...free.flatMap((p) => writes.map((w) => w(p))), ...reads].filter((c) => !allows(c)), [], `${role} must allow`);
  }
  assert.deepEqual(held.filter((p) => !editFence(p)), [], 'editFence must hold');
  assert.deepEqual(free.filter((p) => editFence(p)), [], 'editFence must leave');
});

// agy's list names _agents/skills too (plural only, as it names every folder: R3): held as .agents is (#5112), with the folder itself; its other folders are free
test('#5171: no seat writes an _agents skill folder, or the _agents folder itself', () => {
  const held = ['_agents/skills/x/SKILL.md', 'sub/dir/_agents/skills/x/SKILL.md', '_agents./skills./x.md', '~/_agents/skills/x/SKILL.md',
    String.raw`C:\w\app\_agents\skills\x\SKILL.md`];
  const split = ['_ag""ents/skills/x.md', '_agents/ski""lls/x.md'];
  const free = ['_agents/rules/x.md', '_agents/skill/x.md', '_agents/skills-notes/x.md', 'src/my_agents/skills/x.md', 'docs/skills/x.md'];
  const writes = [(p: string) => `echo x > ${p}`, (p: string) => `cp x.md ${p}`, (p: string) => `rm ${p}`, (p: string) => `Set-Content ${p} x`];
  const more = ['cd _agents && echo x > skills/x/SKILL.md', 'cd _agents/skills/x && echo x > SKILL.md', 'rm -rf _agents', 'rm -rf _agents/skills', 'cp -r /tmp/s _agents',
    'mv /tmp/s _agents'];
  const reads = ['cat _agents/skills/x/SKILL.md', 'ls _agents/skills', 'cd _agents/rules && echo x > y.md'];
  for (const role of ['builder', 'reviewer', 'lead']) {
    const allows = (command: string) => evaluate({ tool: 'shell', command, role }).allow;
    assert.deepEqual([...[...held, ...split].flatMap((p) => writes.map((w) => w(p))), ...more].filter(allows), [], `${role} must refuse`);
    assert.deepEqual([...free.flatMap((p) => writes.map((w) => w(p))), ...reads].filter((c) => !allows(c)), [], `${role} must allow`);
  }
  assert.deepEqual(held.filter((p) => !editFence(p)), [], 'editFence must hold');
  assert.deepEqual(free.filter((p) => editFence(p)), [], 'editFence must leave');
});
