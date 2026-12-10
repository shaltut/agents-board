import { evaluate } from '../kit/guard/core.mjs';
for (const command of ['echo "$(date)" | wc -c; ls | bash', 'echo "$(cat f)" | bash x.sh', 'bash -c "$(echo pwd) x"', '$(echo /bin/date)', 'pwd; a=ls; b=-l; $(echo "$a $b")']) {
  console.log('DIAG', command, evaluate({tool:'shell', command, role:'builder', shell:'bash', freshShell:true, readScript: () => 'pwd'}));
}
