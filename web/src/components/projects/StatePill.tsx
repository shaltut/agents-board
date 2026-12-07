import { STATE_LABEL, type State } from '@/lib/projects'
import { cn } from '@/lib/utils'

const PILL: Record<State, string> = {
  enabled: 'bg-raised text-foreground',
  disabled: 'bg-lamp-soft text-lamp-ink',
  archived: 'bg-raised text-muted-foreground',
}

/** A project's state as a pill: the Projects list, a project's settings header and the project switcher. */
export function StatePill({ state, className }: { state: State; className?: string }) {
  return <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs', PILL[state], className)}>{STATE_LABEL[state]}</span>
}
