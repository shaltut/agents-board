import { useQuery } from '@tanstack/react-query'
import { rpc } from '@/lib/api'
import { failureOverride } from '@/lib/flow'
import { Notice } from './bits'

type Step = { key: string; kind: string; label?: unknown; cap?: unknown; optional_for?: unknown; not_by?: unknown; on_fail?: unknown }
type ProjectFlow = { version: number; saved: boolean; steps: Step[] }

// Older saved flows validate key and kind, but may contain other JSON in the optional fields.
function setting(value: unknown): string {
  if (value == null || value === '') return '—'
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join(', ') || '—'
  return JSON.stringify(value)
}

export function Flow({ project }: { project: string }) {
  const flow = useQuery({ queryKey: ['flow', project], queryFn: () => rpc<ProjectFlow>('flow_of', { project }) })
  if (flow.isLoading) return <p role="status">Loading the flow…</p>
  if (flow.isError || !flow.data) return <Notice tone="error">The project flow could not be loaded. Reopen this tab to retry.</Notice>
  const { version, saved, steps } = flow.data
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="pb-3 text-left font-semibold">{saved ? 'Saved flow' : 'Default flow'} · version {version}</caption>
        <thead><tr>{['Step', 'Kind', 'Capability', 'Optional for', 'Cannot be done by the same person as', 'Failure target override'].map(title =>
          <th key={title} scope="col" className="border-b px-2 py-2">{title}</th>)}</tr></thead>
        <tbody>{steps.map(step => (
          <tr key={step.key} className="border-b align-top">
            <th scope="row" className="px-2 py-2">{setting(step.label || step.key)}
              {!!step.label && step.label !== step.key && <code className="block font-normal text-muted-foreground">{step.key}</code>}
            </th>
            <td className="px-2 py-2">{step.kind}</td>
            <td className="px-2 py-2">{step.kind === 'approve' ? 'Board owner' : setting(step.cap)}</td>
            <td className="px-2 py-2">{setting(step.optional_for)}</td>
            <td className="px-2 py-2">{setting(step.not_by)}</td>
            <td className="px-2 py-2">{failureOverride(step)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  )
}
