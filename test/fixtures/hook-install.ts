// #4925: a copy of the code a hook (or cb) runs, in a temp folder with a .env of its own. A test of API mode must give
// it no CB_DATABASE_URL, and code that then used the database would take .env's address, or the default one: a real
// board. In the copy that address is a trap on this machine, which only counts who connects.
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '..', '..');
/** The shape of a board key; the board it opens exists in this test only. */
export const SYNTHETIC_KEY = `cbk1_0123456789_${'S'.repeat(43)}`;

export async function hookInstall(after: (fn: () => unknown) => void) {
  let connected = 0;
  const trap = net.createServer((sock) => { connected++; sock.destroy(); });
  await new Promise<void>((ok) => trap.listen(0, '127.0.0.1', ok));
  const root = mkdtempSync(join(tmpdir(), 'cb-hookapi-')), keys = join(root, 'keys');
  for (const d of ['hooks', 'cli', 'server', 'kit', 'db']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'), 'junction');
  const trapLine = `DATABASE_URL=postgres://cb@127.0.0.1:${(trap.address() as net.AddressInfo).port}/claude_board_test_trap\n`;
  writeFileSync(join(root, '.env'), trapLine);
  mkdirSync(keys);
  after(() => {
    trap.close();
    rmSync(join(root, 'node_modules'), { force: true }); // the link first: never a walk through it
    rmSync(root, { recursive: true, force: true });
  });

  // never this run's own seat, board or key
  const base: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(base)) if (/^(CB_|PGAPPNAME$|HERDR_|CLAUDE_CODE_MESSAGING)/i.test(k)) delete base[k];

  const envFor = (env: Record<string, string>) =>
    ({ ...base, CB_KEY_DIR: keys, CB_USAGE_STATE_DIR: root, CLAUDE_CONFIG_DIR: root, CB_ROLE: '', ...env });

  /** A script of the copy as its own process, without blocking this one: the board and relay served from here answer. */
  const exec = (argv: string[], stdin: string, env: Record<string, string>) =>
    new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
      const c = spawn(process.execPath, argv, { cwd: root, env: envFor(env) });
      let out = '', err = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { err += d; });
      c.on('close', (status) => resolve({ status, out, err }));
      c.stdin.end(stdin);
    });

  return {
    root, keys, envFor,
    /** The settings line that leads this copy to the trap, for another copy a test makes itself. */
    trapLine,
    /** How many times anything connected to the database a hook would fall back to. */
    fallbacks: () => connected,
    /** The key file as cb key install writes it for the board at this address. */
    writeKey: (board: string, text = SYNTHETIC_KEY) => writeFileSync(join(keys, 'machine.key'), `${text}\n${new URL(board).origin}\n`),
    /** Runs a hook of the copy as Claude does. */
    run: (hook: string, stdin: unknown, env: Record<string, string>) => exec([join(root, 'hooks', hook)], JSON.stringify(stdin), env),
    /** Starts a long-running script of the copy, such as a relay. Stop it by the handle returned. */
    start: (script: string, argv: string[], env: Record<string, string>) =>
      spawn(process.execPath, [join(root, script), ...argv], { cwd: root, env: envFor(env), stdio: 'ignore' }),
    /** Runs cb of the copy. */
    cb: (args: string[], env: Record<string, string>) => exec([join(root, 'cli', 'cb.ts'), ...args], '', env),
    /** Runs cb of the copy and waits for it, this thread stopped: the board it calls must answer from another one. */
    cbSync: (args: string[], env: Record<string, string>, input: string | undefined, timeout: number) =>
      spawnSync(process.execPath, [join(root, 'cli', 'cb.ts'), ...args], { cwd: root, env: envFor(env), input, timeout, encoding: 'utf8' }),
  };
}
