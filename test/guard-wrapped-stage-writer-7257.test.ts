// #7257 (found by R2 on PR 698, #7198): a file written in one stage of a pipeline and run by a later stage is refused (cp evil.sh x.sh | bash x.sh): the
// shell starts the stages together and the file is not there to read. With a wrapper word before the writer (nice, nohup, timeout 5, stdbuf -oL,
// ionice -c3, env, command, exec, builtin, xargs -0, setsid, sudo) the write was not seen, though the same wrapped write in a separate statement
// is refused. The wrapper words and their options are now stepped over before the writer is read, as the launcher rules do. Stricter only.
// Pure: every string is only asked of the guard, none is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../kit/guard/core.mjs';

const ask = (command: string, role: string, shell: string | undefined = 'bash') =>
  (evaluate({ tool: 'shell', command, role, shell, protectedBranches: ['main'] } as never) as { allow: boolean }).allow;
const ROLES = ['builder', 'reviewer', 'qa', 'investigator', 'architect'];
const SHELLS = ['bash', undefined] as const;

const WRAPPERS = [
  'nice', 'nice -n 5', 'nice -5', 'nice --adjustment=5', 'nohup', 'timeout 5', 'timeout -s KILL 5', 'timeout --foreground 5s', 'timeout -k 1 5', 'stdbuf -oL', 'stdbuf -i0 -o0', 'ionice -c3', 'ionice -c 2 -n 7', 'ionice -n 7',
  'env', 'env -i', 'env A=1', 'env -u X', 'env -C /tmp', 'command', 'command -p', 'exec', 'exec -c', 'builtin', 'xargs', 'xargs -0', 'xargs -n1', 'xargs -n 1', 'xargs -I{}', 'xargs -I {}', 'xargs -P 4', 'setsid', 'time', 'sudo', 'sudo -u me',
  'sudo -n', 'doas', 'chronic', 'unbuffer', 'flock x', 'nice nohup', 'nohup nice -n 5', 'env nice', 'timeout 5 env A=1 nice -n 5', '( nice', '{ nohup', 'if true; then nohup',
];
const WRITERS = ['cp evil.sh x.sh', 'mv evil.sh x.sh', 'ln -s evil.sh x.sh', 'install evil.sh x.sh', 'dd if=evil.sh of=x.sh', 'sed -i s/a/b/ x.sh', 'rsync evil.sh x.sh', 'cp -f evil.sh x.sh', 'cp -- evil.sh x.sh'];
const RUNNERS = ['bash x.sh', 'sh x.sh', 'source x.sh', '. x.sh', 'zsh x.sh', 'node x.sh', 'python3 x.sh', 'perl x.sh', 'bash ./x.sh', 'bash "x.sh"'];

const REFUSED: string[] = [];
for (const w of WRAPPERS) REFUSED.push(`${w} cp evil.sh x.sh | bash x.sh`);
for (const wr of WRITERS) REFUSED.push(`nice -n 5 ${wr} | bash x.sh`, `env A=1 ${wr} | bash x.sh`, `xargs -0 ${wr} | sh x.sh`);
for (const r of RUNNERS) REFUSED.push(`nice cp evil.sh x.sh | ${r}`, `timeout 5 cp evil.sh x.sh | ${r}`);
REFUSED.push(
  'nice cp evil.sh x.sh | cat | bash x.sh', 'nice cp evil.sh x.sh | tee log.txt | bash x.sh', 'echo go | nice cp evil.sh x.sh | bash x.sh', 'nice cp evil.sh x.sh | nice bash x.sh', 'nice cp evil.sh x.sh | env A=1 bash x.sh',
  'nice cp evil.sh x.sh | timeout 5 bash x.sh', 'f=x.sh; nice cp evil.sh $f | bash $f', 'f=x.sh; nohup cp evil.sh "$f" | bash "$f"', 'nice cp evil.sh x.sh 2>/dev/null | bash x.sh', 'nice cp evil.sh x.sh && bash x.sh',
  'nice cp evil.sh x.sh; bash x.sh', 'nice cp evil.sh x.sh & bash x.sh', 'cd /tmp && nice cp evil.sh x.sh | bash x.sh', 'true && nice cp evil.sh x.sh | bash x.sh', 'nice cp evil.sh x.sh | bash x.sh; echo done',
);
const ALLOWED = [
  'cp a.txt b.txt | cat', 'nice cp a.txt b.txt | cat', 'nice cp evil.sh x.sh; bash y.sh', 'nice cp a.txt b.txt | bash y.sh', 'timeout 5 cp a.txt b.txt | wc -l', 'nohup cp a.txt b.txt | tee log.txt', 'env A=1 cp a.txt b.txt | grep x',
  'nice -n 5 cp a.txt x.txt | node x.js', 'xargs -0 cp a.txt b.txt | sort', 'nice ls | bash y.sh', 'nice make | bash y.sh', 'nice cp x.sh y.sh | cat y.sh', 'nice tar xf a.tar | bash y.sh', 'nice echo hi | bash', 'echo hi | nice bash y.sh',
  'nice bash y.sh', 'nice cp a.txt b.txt && bash y.sh', 'nice -n 5 cp a.txt b.txt | bash z.sh', 'ionice -c3 cp a.txt b.txt | bash y.sh', 'stdbuf -oL cp a.txt b.txt | bash y.sh',
];

test('#7257: a file written behind a wrapper word and run by a later stage is refused, for every wrapper and writer', () => {
  const open: string[] = [];
  for (const c of REFUSED) for (const role of ROLES) for (const shell of SHELLS) if (ask(c, role, shell)) open.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(open, []);
});

test('#7257: a wrapped write nothing runs, or a run of another file, stays allowed', () => {
  const shut: string[] = [];
  for (const c of ALLOWED) for (const role of ROLES) for (const shell of SHELLS) if (!ask(c, role, shell)) shut.push(`${role}/${shell ?? 'unnamed'}: ${c}`);
  assert.deepEqual(shut, []);
});

test('#7257: the lead, who merges, is judged the same (a script the guard cannot read is no script it may run); no role is left to the seat', () => {
  assert.equal(ask('nice cp evil.sh x.sh | bash x.sh', 'lead'), false);
  assert.equal(ask('cp evil.sh x.sh | bash x.sh', 'lead'), false);
  assert.equal(ask('nice cp evil.sh x.sh | bash x.sh', null as never), true);
});

test('#7257: a long line of wrappers and pipelines is judged in linear time', () => {
  const time = (n: number) => {
    const t0 = process.hrtime.bigint();
    ask(Array.from({ length: n }, (_, i) => `nice -n 5 cp a${i}.txt b${i}.txt | cat`).join('; ') + '; nice cp evil.sh x.sh | bash x.sh', 'builder');
    ask(`${'nice '.repeat(n)}cp evil.sh x.sh | bash x.sh`, 'builder');
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(50); // (warm)
  const base = Math.min(time(300), time(300)), double = Math.min(time(600), time(600));
  assert.ok(double < Math.max(base * 4, 400), `300 -> ${base.toFixed(0)} ms, 600 -> ${double.toFixed(0)} ms`);
});
