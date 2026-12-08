// Public screen text from #7186; the two links are placeholders.
export const refusalNotice = [
  'ⓘ This content can’t be shown',
  '  We take extra caution when content could enable capability or technique development for bypassing security controls. You can ask Codex for an overview of safe assessment and remediation. If you’re doing authorized security',
  '  work, apply for Daybreak to get broader access.',
  '  Learn more: <OpenAI help link>',
  '  Apply for Daybreak: <ChatGPT admin link>',
].join('\n');
export const rewriteMenu = [
  refusalNotice, '',
  '  You can choose a rewrite to start a new chat with your earlier context:', '',
  '› 1. Summarize the #7145 regression test result',
  '  2. List the #7145 test-status facts',
  '  3. Draft a #7145 test-status update',
  '  4. Give feedback', '',
  '  enter select · esc back',
].join('\n');
export const dismissedMenu = refusalNotice + '\n› Ask Codex to do anything';
