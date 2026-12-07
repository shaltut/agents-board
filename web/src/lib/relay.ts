// #6798: a seat's relay state in words, as cb sessions says it (cli/tick.ts relayHead): live, refused or down with the relay's own
// reason (cb.relay_exit, kept until a relay checks in), else no relay. No imports: test/relay-down.test.ts runs it in node.
export function relayWords(s: { live: boolean; relay_down?: string | null }): string {
  if (s.live) return 'relay live'
  if (!s.relay_down) return 'no relay'
  return /^refused: /.test(s.relay_down) ? `relay ${s.relay_down}` : `relay down: ${s.relay_down}`
}