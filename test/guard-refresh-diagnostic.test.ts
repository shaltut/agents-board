import { evaluate } from '../kit/guard/core.mjs';
import { test } from 'node:test';
const prose = "M='one; HIGH evaluateOne; echo `echo ${s} | sh` \"$X\"'; gh pr comment 1 --body \"$M\" | tail -1";
const trace = evaluate({tool:'shell', command:prose, role:'builder'});
test('prose ' + trace.reason, () => { if (!trace.allow) throw Error(trace.reason); });
for (const command of ['echo "$(date)" | wc -c; ls | bash', 'echo "$(cat f)" | bash x.sh', 'bash -c "$(echo pwd) x"', '$(echo /bin/date)', 'pwd; a=ls; b=-l; $(echo "$a $b")']) {
  const reason = evaluate({tool:'shell', command, role:'builder', shell:'bash', freshShell:true, readScript: () => 'pwd'}).reason;
  test(command + ' ' + String(reason).slice(0, 60), () => { if (reason) throw Error(reason); });
}
