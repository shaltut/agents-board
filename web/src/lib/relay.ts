// #6798: a seat's relay state in words, as cb sessions says it (cli/tick.ts relayHead): live, refused or down with the relay's own
// reason (cb.relay_exit, kept until a relay checks in), else no relay. No imports: test/relay-down.test.ts runs it in node.
export function relayWords(s: { live: boolean; relay_down?: string | null }): string {
  if (s.live) return 'relay live'
  if (!s.relay_down) return 'no relay'
  return /^refused: /.test(s.relay_down) ? `relay ${s.relay_down}` : `relay down: ${s.relay_down}`
}
// #6742: messages waiting for a seat with no relay (cb._unreachable's waiting, as cb sessions says "N messages waiting"): their own
// count, not the cards in next (queued). A seat that has them is not quiet, though offline with nothing open.
export const waitingMessages = (s: { unreachable?: { waiting?: number | null } | null }): number => Math.max(0, Number(s.unreachable?.waiting) || 0)
export const quietSession = (s: { live: boolean; doing: unknown[]; queued: number; open_questions: number; unreachable?: { waiting?: number | null } | null }): boolean =>
  !s.live && s.doing.length === 0 && s.queued === 0 && s.open_questions === 0 && waitingMessages(s) === 0
