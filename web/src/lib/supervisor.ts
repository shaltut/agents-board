// #6857: the Supervisor section of the project settings page: its rules (cb.supervisor_rules_of) and its live view of
// the last tick (cb.supervisor_view_of). Pure parts here; test/supervisor-web.test.ts checks them against the schema.

export type Rule = { value: boolean | number; default: boolean | number; set: boolean; by?: string | null; at?: string | null; min?: number; max?: number }
export type Rules = Record<string, Rule>
export type Why = { what: 'start' | 'close' | 'restore' | 'restart'; seat?: string; group?: string; why: string }
export type Group = { role: string; area?: string; repo: string; waiting: number; live: number; idle: number; seats: number }
export type View = { paused: boolean; planned: string[]; groups: Group[]; why: Why[]; leaving: { session: string; why: string }[]; capacity: string | null }
export type ViewPage = { view: View | null; at: string | null; stale: boolean; supervisor: boolean }

/** Every rule, in the order the page shows them; who applies it: the supervisor on the PC, or the board itself. */
export const RULES: { key: string; label: string; help: string; by: 'supervisor' | 'board' }[] = [
  { key: 'paused', label: 'Paused', by: 'supervisor', help: 'Plans and shows what it would do below, and does none of it. Use it to see a rule change before it acts.' },
  { key: 'start', label: 'Start seats for waiting work', by: 'supervisor', help: 'A card nobody holds brings up a seat of the role that takes it, up to the squad count.' },
  { key: 'close', label: 'Close idle seats', by: 'supervisor', help: 'A seat with no card, question, job or ask, and no work waiting for its role, closes after the time below.' },
  { key: 'restore', label: 'Restore down seats that hold cards', by: 'supervisor', help: 'A seat that went down holding cards starts again under its name and resumes them.' },
  { key: 'restart', label: 'Restart seats on a changed setting', by: 'supervisor', help: 'An idle seat on another agent, model or effort than its squad seat says closes and starts on the new one.' },
  { key: 'close_after_min', label: 'Close a seat idle for', by: 'supervisor', help: 'Counted from its last event.' },
  { key: 'restore_every_min', label: 'Restore one seat at most every', by: 'supervisor', help: 'Down again sooner: it is left for a person.' },
  { key: 'restart_after_min', label: 'Restart a seat quiet for', by: 'supervisor', help: 'So a seat that just passed a card can take the next one first.' },
  { key: 'wind_down_after_min', label: 'Close a disabled project\'s seats quiet for', by: 'supervisor', help: 'After you disable or archive the project.' },
  { key: 'nudge_after_min', label: 'Nudge the holder of a quiet card after', by: 'board', help: 'Pipeline cards: no update on the card and nothing from its holder anywhere.' },
  { key: 'release_after_min', label: 'Free a quiet card after', by: 'board', help: 'With the nudge unanswered, the card goes back to the head of its queue.' },
  { key: 'pr_grace_min', label: 'Grace for a build with a PR linked', by: 'board', help: 'A milder nudge, and no freeing, while the PR waits.' },
  { key: 'architect_after_min', label: 'An architect takes a design card with no free owner after', by: 'board', help: 'Owners of the card\'s area go first.' },
]

/** Why a typed number of minutes would be refused, as cb.supervisor_rule_set refuses it; null when it is fine. */
export function minutesProblem(rule: Pick<Rule, 'min' | 'max'>, text: string): string | null {
  const n = Number(text.trim())
  const ok = text.trim() !== '' && Number.isInteger(n) && n >= (rule.min ?? 0) && n <= (rule.max ?? Infinity)
  return ok ? null : `A whole number of minutes from ${rule.min} to ${rule.max}.`
}

const HELD = { start: 'Not started', close: 'Not closed', restore: 'Not restored', restart: 'Not restarted' } as const

/** What the last tick held back, grouped by what, each line "seat or group: why". */
export function whyLines(view: View): { what: string; lines: string[] }[] {
  return (Object.keys(HELD) as (keyof typeof HELD)[])
    .map((k) => ({ what: HELD[k], lines: view.why.filter((w) => w.what === k).map((w) => `${w.seat ?? w.group}: ${w.why}`) }))
    .filter((g) => g.lines.length > 0)
}

/** One planned action as the page says it; paused, as what it would do. */
export function plannedLine(p: string, paused: boolean): string {
  return paused ? `Would ${p} (paused)` : p.charAt(0).toUpperCase() + p.slice(1)
}

export function ageWords(at: string | null, now = Date.now()): string {
  if (!at) return 'never'
  const s = Math.max(0, Math.floor((now - Date.parse(at)) / 1000))
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`
}
