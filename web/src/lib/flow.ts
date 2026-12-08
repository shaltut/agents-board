/** The flow stores an override; the database resolves the default when the step fails. */
export function failureOverride(step: { kind: string; on_fail?: unknown }): string {
  if (step.on_fail != null) return typeof step.on_fail === 'string' ? step.on_fail : JSON.stringify(step.on_fail)
  return ['approve', 'verdict', 'check'].includes(step.kind) ? 'Flow default' : '—'
}
