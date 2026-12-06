// #6867: one host reading (memory, CPU busy, disk, top processes by name, test clusters) and its parsers. Pure: no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { busyPct, diskOf, linuxLaunch, parsePs, parseTasklist, takeReading, topProcesses } from '../cli/host.ts';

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

test('Linux launch line: nice 5 and a higher OOM score, the same pid (exec), the line itself kept', () => {
  assert.equal(linuxLaunch("claude --name 'a b'", 'darwin'), "claude --name 'a b'");
  assert.equal(linuxLaunch("claude --name 'a b'", 'win32'), "claude --name 'a b'");
  const l = linuxLaunch("claude --name 'a b'", 'linux');
  assert.equal(l, "echo 500 > /proc/self/oom_score_adj 2>/dev/null; exec nice -n 5 claude --name 'a b'");
});
