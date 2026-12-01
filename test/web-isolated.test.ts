// Docker's UI stage copies only web/. Keep its build independent of worker source folders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

test('#5212 review: the UI builds from a folder containing only web', { timeout: 180_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cb-web-isolated-'));
  const web = join(root, 'web');
  try {
    cpSync(resolve('web'), web, { recursive: true,
      filter: (source) => !['node_modules', 'dist', '.git'].includes(basename(source)) });
    for (const args of [['install', '--frozen-lockfile'], ['build']]) {
      const r = spawnSync('pnpm', args, { cwd: web, encoding: 'utf8', windowsHide: true,
        shell: process.platform === 'win32', timeout: 150_000, env: { ...process.env, CI: 'true' } });
      const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      assert.equal(r.status, 0, `isolated web: pnpm ${args.join(' ')}\n${output}\n${r.error ?? ''}`);
      process.stdout.write(`isolated web: pnpm ${args.join(' ')}\n${output}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
