// #6867: one host reading (memory, CPU busy, disk, top processes by name, test clusters) and its parsers. Pure: no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { busyPct, diskOf, parsePs, parseTasklist, takeReading, topProcesses } from '../cli/host.ts';

test('busy share is the change in CPU times since the previous reading; no previous or no change is null', () => {
  assert.equal(busyPct(null, { idle: 100, all: 200 }), null);
  assert.equal(busyPct({ idle: 100, all: 200 }, { idle: 100, all: 200 }), null);
  assert.equal(busyPct({ idle: 100, all: 200 }, { idle: 125, all: 300 }), 75);
  assert.equal(busyPct({ idle: 100, all: 200 }, { idle: 50, all: 100 }), null, 'counters went back (a reboot): no reading');
});

test('tasklist memory column: any thousands separator, names lower-case without .exe', () => {
  const csv = [
    '"System Idle Process","0","Services","0","8 K"',
    '"node.exe","10","Console","1","123,456 K"',
    '"node.exe","11","Console","1","1.000 K"',
    '"Postgres.EXE","12","Console","1","2 048 K"',
    '"odd, name.exe","13","Console","1","4 K"',
    '',
  ].join('\r\n');
  assert.deepEqual(parseTasklist(csv), [
    { name: 'system idle process', kb: 8 }, { name: 'node', kb: 123456 }, { name: 'node', kb: 1000 },
    { name: 'postgres', kb: 2048 }, { name: 'odd, name', kb: 4 },
  ]);
});

test('ps rows: the base name only, never a path (a path can name a person)', () => {
  const out = '/Users/someone/.local/bin/claude 204800\n  postgres  1024\n/usr/sbin/sshd 2048\nbroken\n';
  assert.deepEqual(parsePs(out), [{ name: 'claude', kb: 204800 }, { name: 'postgres', kb: 1024 }, { name: 'sshd', kb: 2048 }]);
});

test('top processes are grouped by name, largest memory first, at most n', () => {
  const rows = [{ name: 'node', kb: 1024 * 100 }, { name: 'node', kb: 1024 * 100 }, { name: 'pg', kb: 1024 * 150 }, { name: 'x', kb: 1024 }];
  assert.deepEqual(topProcesses(rows, 2), [{ name: 'node', count: 2, mb: 200 }, { name: 'pg', count: 1, mb: 150 }]);
});

test('a disk is labelled, never named by its full path', () => {
  const d = diskOf('home', tmpdir());
  assert.equal(d.label, 'home');
  assert.ok(d.total_gb! > 0 && d.free_gb! >= 0 && d.free_pct! >= 0 && d.free_pct! <= 100);
  assert.ok(!JSON.stringify(d).includes(tmpdir().replace(/\\/g, '\\\\')), 'no path in the reading');
  assert.deepEqual(diskOf('gone', join(tmpdir(), 'no-such-dir-6867')), { label: 'gone', error: 'ENOENT' });
});

test('a reading has the documented shape, counts live test clusters only, and keeps paths out', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cb-host-'));
  try {
    mkdirSync(join(root, 'a', '.pgdata'), { recursive: true });
    mkdirSync(join(root, 'b', '.pgdata'), { recursive: true });
    writeFileSync(join(root, 'a', '.pgdata', 'postmaster.pid'), `${process.pid}\n`); // alive
    writeFileSync(join(root, 'b', '.pgdata', 'postmaster.pid'), '999999999\n'); // stale after a crash
    const r = await takeReading({
      prev: { idle: 0, all: 0 }, disks: { home: root }, worktrees: async () => [join(root, 'a'), join(root, 'b'), join(root, 'c')],
      processes: async () => [{ name: 'node', kb: 2048 }],
    });
    assert.equal(r.reading.test_clusters, 1);
    assert.ok(r.reading.mem_total_gb > 0 && r.reading.mem_free_pct >= 0);
    assert.equal(r.reading.platform, process.platform);
    assert.deepEqual(r.reading.top, [{ name: 'node', count: 1, mb: 2 }]);
    assert.equal(r.reading.disks[0].label, 'home');
    assert.ok(typeof r.cpu.all === 'number');
    assert.ok(!JSON.stringify(r.reading).includes('cb-host-'), 'no path in the reading');
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
});

test('a process list that fails is an empty top, never a failed reading', async () => {
  const r = await takeReading({ prev: null, disks: {}, worktrees: async () => [], processes: async () => { throw new Error('tasklist timed out'); } });
  assert.deepEqual(r.reading.top, []);
  assert.equal(r.reading.cpu_busy_pct, null);
});

test('reportHost: one reading per machine every 5 minutes whichever relay asks, CPU since the last one, never throws', async () => {
  const { reportHost } = await import('../cli/host.ts');
  const stateDir = mkdtempSync(join(tmpdir(), 'cb-host-state-'));
  try {
    const sent: any[] = [];
    const o = { machine: 'Box', cwd: tmpdir(), stateDir, send: async (r: any) => { sent.push(r); }, processes: async () => [], worktrees: async () => [] };
    assert.equal(await reportHost({ ...o, now: 1_000_000 }), 'sent');
    assert.equal(sent[0].cpu_busy_pct, null, 'the first reading on a machine has no CPU share yet');
    assert.equal(await reportHost({ ...o, machine: 'box', now: 1_000_000 + 60_000 }), 'too soon', 'another relay, same machine');
    assert.equal(sent.length, 1);
    assert.equal(await reportHost({ ...o, now: 1_000_000 + 5 * 60_000 }), 'sent');
    assert.equal(typeof sent[1].cpu_busy_pct, 'number', 'the second has the change since the first');
    assert.ok(sent[1].disks.length >= 1 && sent[1].disks.every((d: any) => d.label && !/[\\/]/.test(d.label)), 'a label, never a path');
    assert.equal(await reportHost({ ...o, now: 1_000_000 + 10 * 60_000, send: async () => { throw new Error('board down'); } }), 'not sent: board down');
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test('host lines: one short line per machine, its state in capitals when not ok, stale said; details for cb hosts', async () => {
  const { hostLine, hostDetail } = await import('../cli/host.ts');
  const h = { machine: 'box', state: 'warn', stale: false, at: new Date().toISOString(),
    reading: { mem_free_pct: 41, cpu_busy_pct: 95, disks: [{ label: 'C:', free_pct: 3, free_gb: 29 }, { label: 'D:', free_pct: 60, free_gb: 900 }],
      top: [{ name: 'node', count: 215, mb: 24314 }], test_clusters: 12 } };
  assert.equal(hostLine(h), 'box  mem 41% free · disk 3% free (C:) · cpu 95% busy · WARN');
  assert.equal(hostLine({ ...h, state: 'ok', reading: { mem_free_pct: 50, cpu_busy_pct: null, disks: [] } }), 'box  mem 50% free · ok');
  assert.match(hostLine({ ...h, state: 'ok', stale: true, at: new Date(Date.now() - 30 * 60_000).toISOString() }), / · ok · no reading for 30 min$/);
  const d = hostDetail(h);
  assert.match(d, /^box {2}mem 41% free/);
  assert.match(d, /\n {2}disks: C: 3% free \(29 GB\), D: 60% free \(900 GB\)/);
  assert.match(d, /\n {2}largest: node ×215 24314 MB/);
  assert.match(d, /\n {2}test clusters running: 12/);
});

test('review: host lines print numbers only where numbers belong, and no control characters', async () => {
  const { hostLine, hostDetail } = await import('../cli/host.ts');
  const h = { machine: 'box', state: 'ok', stale: false, at: null, reading: { mem_free_pct: 'x', disks: { not: 'a list' },
    top: [{ name: 'a\n\u001b[31mb', count: 'lots', mb: 1 }], test_clusters: 'many' } };
  assert.equal(hostLine(h), 'box  ok');
  const d = hostDetail(h);
  assert.doesNotMatch(d, /\u001b|lots|many/);
  assert.match(d, /largest: a\[31mb ×\? 1 MB/);
});

test('review: the 5-minute turn is per machine AND board: a test relay on another database never takes the live board\'s reading', async () => {
  const { reportHost } = await import('../cli/host.ts');
  const stateDir = mkdtempSync(join(tmpdir(), 'cb-host-state-'));
  try {
    const sent: string[] = [];
    const o = (board: string) => ({ machine: 'box', board, cwd: tmpdir(), stateDir, now: 2_000_000, send: async () => { sent.push(board); }, processes: async () => [], worktrees: async () => [] });
    assert.equal(await reportHost(o('postgres://127.0.0.1:5434/claude_board_test_x')), 'sent');
    assert.equal(await reportHost(o('https://board.example')), 'sent', 'another board: its own turn');
    assert.equal(await reportHost(o('https://board.example')), 'too soon');
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
