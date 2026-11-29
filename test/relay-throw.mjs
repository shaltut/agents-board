// #4942: preloaded into a relay under test (NODE_OPTIONS=--import). Once the file CB_TEST_THROW_FLAG names exists, it
// raises one error nothing catches, as a bug or a dropped socket would: {"how": "throw" | "reject", "code": "..."}.
import { readFileSync, rmSync } from 'node:fs';

const flag = process.env.CB_TEST_THROW_FLAG;
const watch = setInterval(() => {
  let want;
  try { want = JSON.parse(readFileSync(flag, 'utf8')); } catch { return; }
  rmSync(flag, { force: true });
  const e = Object.assign(new TypeError('words that stay on this machine'), want.code ? { code: want.code } : {});
  if (want.how === 'reject') Promise.reject(e);
  else throw e;
}, 100);
watch.unref();
