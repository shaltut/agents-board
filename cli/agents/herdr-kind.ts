/** Cursor seats launch the Grok build, which herdr also reports as grok in its agent list. */
export const herdrKind = (agent: string) => agent === 'cursor' ? 'grok' : agent;
