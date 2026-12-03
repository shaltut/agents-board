// #5612: herdr pane move gives a seat's pane a new id. A relay that reaches its agent by herdr name follows it there:
// the board row moves with it and lines still arrive. A relay whose pane is gone with no agent to find says so on the
// board (cb sessions shows the relay's exit line) and in its log. Fake herdr (test/fixtures/move-herdr.mjs); no live herdr.
import { freshDb, TEST_URL } from './helpers.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFiles, seatKey, seatLockHolder } from '../cli/bridge.ts';
import { readWhere, whereFile } from '../cli/pane-follow.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await check()) return true;
  return false;
}
const relays: ReturnType<typeof spawn>[] = [];
const files: string[] = [];
let sql: Awaited<ReturnType<typeof freshDb>> | undefined;
after(async () => {
  for (const r of relays) if (r.exitCode === null) r.kill();
  // the relay a follow started is detached: stop it by the pid in its lock
  for (const f of files) if (f.endsWith('.pid')) { const pid = seatLockHolder(f); if (pid) try { process.kill(pid); } catch {} }
  await wait(500);
  for (const f of files) rmSync(f, { force: true, recursive: true });
  await sql?.end();
});
const seatFiles = (pane: string) => {
  const key = seatKey('testbox', pane);
  const fs = [...['pid', 'log', 'held', 'refused', 'receipt', 'restart'].map((e) => join(tmpdir(), `cb-relay-${key}.${e}`)), whereFile('testbox', pane), bridgeFiles(key).info];
  files.push(...fs);
  return { key, lock: fs[0]!, log: fs[1]! };
};
function envFor(dir: string, paneFile: string, calls: string) {
  const formerFile = join(dir, 'former'), restartedFile = join(dir, 'restarted');
  return { ...process.env, CB_DATABASE_URL: TEST_URL, CB_BOARD_URL: '', CB_MACHINE: 'testbox', CB_AGENT: 'pi', CB_ACTOR: '',
    CLAUDE_CODE_MESSAGING_SOCKET: '', CLAUDE_CODE_MESSAGING_TOKEN: '', CB_FAULTS_HOME: join(dir, 'faults'),
    CB_RELAY_START_GRACE_MS: '4000', CB_RELAY_SETTLE_MS: '0', CB_TEST_PANE_FILE: paneFile, CB_TEST_CALLS: calls,
    CB_TEST_FORMER_FILE: formerFile, CB_TEST_RESTARTED_FILE: restartedFile,
    NODE_OPTIONS: `--import ${pathToFileURL(resolve('test/fixtures/move-herdr.mjs')).href}` };
}

test('#5612: a pi relay follows its moved pane: the row moves, the old pane points on, and a line still arrives', { timeout: 120_000 }, async () => {
  sql = await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-pane-move-')); files.push(dir);
  const from = `mv-a-${process.pid}`, to = `mv-b-${process.pid}`;
  const a = seatFiles(from), b = seatFiles(to);
  const paneFile = join(dir, 'pane'), calls = join(dir, 'calls');
  writeFileSync(paneFile, from);
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${from}, 'W1@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  const relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--pane', from, '--agent', 'pi'], { env: envFor(dir, paneFile, calls), stdio: 'ignore' });
  relays.push(relay);
  const logOf = (f: string) => existsSync(f) ? readFileSync(f, 'utf8') : '';
  assert.ok(await until(() => existsSync(bridgeFiles(a.key).info)), logOf(a.log));
  assert.ok(await until(() => readWhere('testbox', from).name === 'synthetic-mv'), `the relay keeps the seat's herdr name: ${logOf(a.log)}`);

  writeFileSync(paneFile, to); writeFileSync(join(dir, 'former'), from); // herdr pane move: the old id still answers
  assert.ok(await until(async () => (await sql!`select actor from cb.sessions where machine = 'testbox' and pane = ${to}`)[0]?.actor === 'W1@testbox'),
    `the row moved: ${logOf(a.log)}`);
  assert.equal((await sql`select 1 from cb.sessions where machine = 'testbox' and pane = ${from}`).length, 0);
  assert.ok(await until(() => seatLockHolder(b.lock) > 0), `a relay holds the new pane: ${logOf(b.log)}`);
  assert.ok(await until(() => relay.exitCode !== null), 'the old relay left');
  assert.equal(readWhere('testbox', from).moved, to);
  assert.deepEqual(readWhere('testbox', to).from, [from]);
  assert.match(logOf(a.log), new RegExp(`moved.*${to}`));

  const [{ id }] = await sql`select cb.tell('W1@testbox', 'Synthetic line after the move', 'W2@testbox') as id`;
  const seen = async () => Number((await sql!`select broadcast_seen from cb.sessions where pane = ${to}`)[0]?.broadcast_seen ?? 0);
  assert.ok(await until(async () => await seen() >= id), logOf(b.log));
  const prompts = readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(prompts.some((p) => /Synthetic line after the move/.test(p[3])), 'delivered by name after the move');
});

test('#5612: a relay started under the old id after a move, with no name kept, finds the seat by herdr pane get and moves the row (review of PR 398, blocker 1)', { timeout: 120_000 }, async () => {
  sql ??= await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-pane-stale-')); files.push(dir);
  const from = `mv-c-${process.pid}`, to = `mv-d-${process.pid}`;
  const a = seatFiles(from), b = seatFiles(to);
  const paneFile = join(dir, 'pane'), calls = join(dir, 'calls');
  writeFileSync(paneFile, to); writeFileSync(join(dir, 'former'), from); // moved before this relay ever ran: no .where file
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${from}, 'W5@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  const relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--pane', from, '--agent', 'pi'], { env: envFor(dir, paneFile, calls), stdio: 'ignore' });
  relays.push(relay);
  const logOf = (f: string) => existsSync(f) ? readFileSync(f, 'utf8') : '';
  assert.ok(await until(async () => (await sql!`select actor from cb.sessions where machine = 'testbox' and pane = ${to}`)[0]?.actor === 'W5@testbox'),
    `the row moved: ${logOf(a.log)}`);
  assert.ok(await until(() => seatLockHolder(b.lock) > 0), `a relay holds the new pane: ${logOf(b.log)}`);
  assert.equal((await sql`select 1 from cb.sessions where machine = 'testbox' and pane = ${from}`).length, 0);
});

test('#5612: a relay whose pane is gone (after a herdr restart) and whose agent it cannot find says so on its row and in its log, then leaves', { timeout: 90_000 }, async () => {
  sql ??= await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-pane-gone-')); files.push(dir);
  const gone = `mv-gone-${process.pid}`;
  const g = seatFiles(gone);
  const paneFile = join(dir, 'pane'), calls = join(dir, 'calls');
  writeFileSync(paneFile, ''); // herdr lists no agent of this seat, and pane get does not know the pane
  await sql`select cb.ensure_project('demo')`;
  await sql`select cb.iam('testbox', ${gone}, 'W3@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  const relay = spawn(process.execPath, ['cli/relay.ts', '--child', '--pane', gone, '--agent', 'pi'], { env: envFor(dir, paneFile, calls), stdio: 'ignore' });
  relays.push(relay);
  assert.ok(await until(() => relay.exitCode !== null, 60_000), 'the relay leaves');
  const [row] = await sql`select relay_exit from cb.sessions where machine = 'testbox' and pane = ${gone}`;
  assert.match(row?.relay_exit ?? '', new RegExp(`${gone}.*gone.*HERDR_PANE_ID`));
  assert.match(readFileSync(g.log, 'utf8'), new RegExp(`${gone}.*gone`));
});

// review of PR 398: cb iam in a shell whose HERDR_PANE_ID herdr moved binds the pane as it is now and takes its row there;
// another seat already bound at that pane is refused, never taken over
test('#5612: cb iam under a moved pane id binds the new pane with the seat\'s row; another seat\'s pane there is refused', { timeout: 120_000 }, async () => {
  sql ??= await freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'cb-iam-move-')); files.push(dir);
  const paneFile = join(dir, 'pane'), env = envFor(dir, paneFile, join(dir, 'calls'));
  const iam = (pane: string, name: string) => spawnSync(process.execPath, ['cli/cb.ts', 'iam', name, 'demo', '--agent', 'pi'],
    { encoding: 'utf8', timeout: 60_000, env: { ...env, HERDR_PANE_ID: pane } });
  const actorAt = async (pane: string) => (await sql!`select actor from cb.sessions where machine = 'testbox' and pane = ${pane}`)[0]?.actor;
  await sql`select cb.ensure_project('demo')`;
  const [e, f, g, h] = ['e', 'f', 'g', 'h'].map((x) => `mv-${x}-${process.pid}`) as [string, string, string, string];
  for (const p of [e, f, g, h]) seatFiles(p);

  await sql`select cb.iam('testbox', ${g}, 'W8@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  writeFileSync(paneFile, h); writeFileSync(join(dir, 'former'), g);
  const ok = iam(g, 'W8@testbox');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`${g} is now ${h}`));
  assert.equal(await actorAt(h), 'W8@testbox');
  assert.equal(await actorAt(g), undefined, 'the row moved, no second row for the seat');
  assert.equal((await sql`select role from cb.sessions where machine = 'testbox' and pane = ${h}`)[0].role, 'builder', 'what the seat said moved with it');

  await sql`select cb.iam('testbox', ${e}, 'W6@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  await sql`select cb.iam('testbox', ${f}, 'W7@testbox', 'demo', 'builder', null, null, null, 'pi')`;
  writeFileSync(paneFile, f); writeFileSync(join(dir, 'former'), e);
  const no = iam(e, 'W6@testbox');
  assert.equal(no.status, 1, no.stdout);
  assert.match(no.stderr, /another seat there/);
  assert.equal(await actorAt(f), 'W7@testbox', 'the other seat keeps its pane');
  assert.equal(await actorAt(e), 'W6@testbox');
});
