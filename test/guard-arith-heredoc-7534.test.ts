import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate } from '../kit/guard/core.mjs';

test('#7534: arithmetic examples written to a note are literal data', () => {
  const body = 'L=$(cat sample.txt)\necho $((L))\nEOF';
  const allowed = (header: string, tail = '') => evaluate({
    tool: 'shell', shell: 'bash', role: 'builder', freshShell: true,
    command: header + '\n' + body + tail,
  } as never).allow;
  assert.equal(allowed("cat > note.md <<'EOF'"), true);
  assert.equal(allowed("tee note.txt <<'EOF'"), true);
  assert.equal(allowed("tee note.txt script.sh <<'EOF'"), false);
  assert.equal(allowed("sh <<'EOF'"), false);
  assert.equal(allowed("cat > note.md <<'EOF'", '\nsh note.md'), false);
  assert.equal(allowed("cat > note.md <<EOF"), false);
});
