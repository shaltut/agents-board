// #6654: a stand-in for `claude -p` in a review job. It never calls a model. The runner gives it no env of the test, so it
// reads its mode from mode.txt beside itself and writes what it saw to seen.json there: its arguments, its folder, the files
// in it, the diff file, the agents file and its env names.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const here = import.meta.dirname, args = process.argv.slice(2);
const mode = readFileSync(join(here, 'mode.txt'), 'utf8').trim();
const files = [];
const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else files.push(relative(process.cwd(), p).replaceAll('\\', '/')); } };
walk(process.cwd());
const at = (flag) => args[args.indexOf(flag) + 1];
let diff = null, agents = null;
try { diff = readFileSync('.cb-review.diff', 'utf8'); } catch {}
try { agents = readFileSync(at('--agents'), 'utf8'); } catch {}
writeFileSync(join(here, 'seen.json'), JSON.stringify({ args, cwd: process.cwd(), files, diff, agents, env: Object.keys(process.env) }));
const out = (o) => process.stdout.write(JSON.stringify({ type: 'result', ...o }));
if (mode === 'ok') out({ subtype: 'success', is_error: false, result: 'FINDINGS: claim line 3 pays the wrong tier.', total_cost_usd: 0.42 });
else if (mode === 'long') out({ subtype: 'success', is_error: false, result: 'token ghp_' + 'A'.repeat(36) + ' ' + 'x'.repeat(9000), total_cost_usd: 1 });
else if (mode === 'budget') out({ subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 2 });
else { process.stdout.write('not json'); process.exit(3); }
