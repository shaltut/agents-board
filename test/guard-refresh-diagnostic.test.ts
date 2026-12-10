import { evaluate } from '../kit/guard/core.mjs';
import { test } from 'node:test';
for (const command of ['echo "$(date)" | wc -c; ls | bash', 'echo "$(cat f)" | bash x.sh', 'bash -c "$(echo pwd) x"', '$(echo /bin/date)', 'pwd; a=ls; b=-l; $(echo "$a $b")']) {
  const reason = evaluate({tool:'shell', command, role:'builder', shell:'bash', freshShell:true, readScript: () => 'pwd'}).reason;
  test(command + ' ' + String(reason).slice(0, 60), () => { if (reason) throw Error(reason); });
}
