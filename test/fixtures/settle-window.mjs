// #5168: change only the dependency's constant in this child. The help must follow it without editing its wording.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith('/notice-hold.ts')) return result;
    const source = String(result.source);
    const changed = source.replace(/(export const SETTLE_WINDOW_MS\s*=\s*)120_000/, (_match, prefix) => `${prefix}300_000`);
    if (changed === source) throw new Error('settle-window fixture could not find the constant');
    return { ...result, source: changed };
  },
});
