// #6673: the runner starts a DB-lane job only while the machine has enough free memory (runner.json minFreeMb). On the PC
// 8 itest stacks (24 containers) beside a QA seat's 3 local stacks took free RAM under 10 GB. How free memory is read on
// each OS, the runner's note, the default and the config key. Pure: no database, Docker or spawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freeMemoryMb, gb, linuxAvailableMb, macAvailableMb, memoryHeld, minFreeMbFor, needMb } from '../cli/free-memory.ts';
import { fillSlots } from '../cli/runner-claim.ts';
import { loadConfig } from '../cli/recipes.ts';
import { help } from '../cli/help.ts';

const GiB = 1024 ** 3;
const MEMINFO = 'MemTotal:       65843236 kB\nMemFree:         1048576 kB\nMemAvailable:   20971520 kB\nBuffers:          123456 kB\n';

test('Linux: MemAvailable, not MemFree (the page cache the kernel gives back at once counts as free)', () => {
  assert.equal(linuxAvailableMb(MEMINFO), 20480);
  assert.equal(linuxAvailableMb('MemTotal: 1 kB\nMemFree: 2048 kB\n'), null, 'a kernel before 3.14 has no MemAvailable');
});

// 16 KB pages. App memory is anonymous less purgeable; with wired and compressed it is what Activity Monitor calls used
const VMSTAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            300000.
Pages inactive:                          290000.
Pages speculative:                         2000.
Pages throttled:                              0.
Pages wired down:                        150000.
Pages purgeable:                          20000.
"Translation faults":                 123456789.
File-backed pages:                       250000.
Anonymous pages:                         340000.
Pages stored in compressor:              400000.
Pages occupied by compressor:            100000.
`;

test('macOS: total less app memory, wired and compressed pages, not the free pages alone', () => {
  // 32 GB = 2097152 pages; used = 340000 - 20000 + 150000 + 100000 = 570000 pages; (2097152 - 570000) * 16 KB = 23861.75 MB
  assert.equal(macAvailableMb(VMSTAT, 32 * GiB), 23861);
  const old = VMSTAT.split('\n').filter((l) => !l.startsWith('Anonymous')).join('\n');
  assert.equal(macAvailableMb(old, 32 * GiB), 4718, 'no anonymous pages line: free + inactive + speculative');
  assert.equal(macAvailableMb('not vm_stat', 32 * GiB), null);
});

test('freeMemoryMb: per OS, and os.freemem when the OS source cannot be read', () => {
  const fail = () => { throw new Error('no such file'); };
  const base = { meminfo: fail, vmStat: fail, free: () => 8 * GiB, total: () => 32 * GiB };
  assert.equal(freeMemoryMb({ ...base, platform: 'win32' }), 8192, 'Windows: os.freemem is the available physical memory');
  assert.equal(freeMemoryMb({ ...base, platform: 'linux', meminfo: () => MEMINFO }), 20480);
  assert.equal(freeMemoryMb({ ...base, platform: 'linux' }), 8192);
  assert.equal(freeMemoryMb({ ...base, platform: 'linux', meminfo: () => 'MemFree: 1 kB\n' }), 8192);
  assert.equal(freeMemoryMb({ ...base, platform: 'darwin', vmStat: () => VMSTAT }), 23861);
  assert.equal(freeMemoryMb({ ...base, platform: 'darwin' }), 8192);
});

test('memoryHeld: a note only while free memory is under the minimum; 0 turns the check off', () => {
  assert.equal(memoryHeld(9830, 16384), 'free memory 9.6 GB is under the 16 GB this runner keeps free (runner.json minFreeMb)');
  assert.equal(memoryHeld(16384, 16384), null);
  assert.equal(memoryHeld(100, 0), null);
  assert.equal(gb(16384), '16');
  assert.equal(gb(9830), '9.6');
});

test('minFreeMbFor: runner.json wins; else 16 GB, or a quarter of the machine\'s memory when that is less', () => {
  assert.equal(minFreeMbFor(8192, 64 * GiB), 8192);
  assert.equal(minFreeMbFor(0, 64 * GiB), 0);
  assert.equal(minFreeMbFor(undefined, 64 * GiB), 16384);
  assert.equal(minFreeMbFor(undefined, 32 * GiB), 8192, 'a 32 GB Mac would otherwise never start a DB job');
});

test('runner.json minFreeMb: optional, a whole number of MB 0-1048576', () => {
  const cfg = (extra: object) => loadConfig(JSON.stringify({ ...extra, log: { host: '127.0.0.1', port: 1, peers: [] },
    projects: { demo: { git: 'x', base: 'b', lockfile: 'l', install: ['i'], installTimeout: 60, recipes: { t: { steps: [['t']], timeout: 60 } } } } }));
  assert.equal(cfg({}).minFreeMb, undefined);
  assert.equal(cfg({ minFreeMb: 12288 }).minFreeMb, 12288);
  assert.equal(cfg({ minFreeMb: 0 }).minFreeMb, 0);
  assert.throws(() => cfg({ minFreeMb: '16G' }), /minFreeMb: must be an integer 0-1048576/);
  assert.throws(() => cfg({ minFreeMb: -1 }), /minFreeMb: must be an integer 0-1048576/);
});

test('cb jobs help says a runner line names a memory hold', () => {
  assert.match(help('jobs')!, /why it starts no DB job when its free memory is under its minimum/);
});
// #6673 review (rv455): with no margin, memory sitting at the minimum started a job and handed it back every round
test('once DB jobs are held, they start again only 1 GB over the minimum', () => {
  assert.equal(memoryHeld(16500, 16384), null);
  assert.equal(memoryHeld(16500, 16384, true), 'free memory 16.1 GB is under the 17 GB this runner waits for before it starts DB jobs again (runner.json minFreeMb, plus 1 GB once it held them)');
  assert.equal(memoryHeld(9830, 16384, true), 'free memory 9.6 GB is under the 16 GB this runner keeps free (runner.json minFreeMb)');
  assert.equal(memoryHeld(17408, 16384, true), null);
  assert.deepEqual([needMb(16384, false), needMb(16384, true), needMb(0, true)], [16384, 17408, 0]);
});

// #6673 review (rv455): with N free lanes one round took N DB jobs on one memory reading, and their stacks then pushed memory under
// the minimum. While the memory check is on, a round takes one DB job; the next round reads memory again
test('a claim round takes at most one DB job while the memory check is on; plain jobs still fill the slots', async () => {
  const run = async (o: { onePerRound: boolean; dbOk?: boolean; round?: { db: boolean } }) => {
    const queue = [{ id: 1, db: true }, { id: 2, db: true }, { id: 3, db: true }, { id: 4, db: false }];
    const asked: boolean[] = [], started: [number, number, number | undefined][] = [];
    const slots = new Set<number>(), lanes = new Set<number>();
    await fillSlots({
      freeSlot: () => [1, 2, 3].find((s) => !slots.has(s)),
      freeLane: () => [1, 2, 3].find((l) => !lanes.has(l)),
      dbOk: o.dbOk ?? true, onePerRound: o.onePerRound, stopping: () => false,
      claim: async (allowDb) => { asked.push(allowDb); const i = queue.findIndex((j) => allowDb || !j.db); return i < 0 ? null : queue.splice(i, 1)[0]; },
      start: (slot, j, lane) => { slots.add(slot); if (lane !== undefined) lanes.add(lane); started.push([slot, j.id, lane]); },
    }, o.round ?? { db: false });
    return { asked, started };
  };
  assert.deepEqual(await run({ onePerRound: true }), { asked: [true, false, false], started: [[1, 1, 1], [2, 4, undefined]] });
  assert.deepEqual(await run({ onePerRound: false }), { asked: [true, true, true], started: [[1, 1, 1], [2, 2, 2], [3, 3, 3]] }, 'check off: as before');
  assert.deepEqual((await run({ onePerRound: true, dbOk: false })).asked, [false, false]);
  assert.deepEqual((await run({ onePerRound: true, round: { db: true } })).asked, [false, false], 'the round already took one');
});