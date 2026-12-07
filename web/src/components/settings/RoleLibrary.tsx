import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { rpc } from '@/lib/api'
import { saveError } from '@/lib/squad'
import { fieldClass, NativeSelect } from './bits'

/** #6854: one role of the board-wide library (cb.role_library), as squads pick from it. */
export type LibRole = { name: string; caps: string[]; scope: Scope; letter: string | null; model: string | null; builtin: boolean
  squads?: string[] } // the projects whose squad lists it (absent from a board before slice 4)
type Scope = 'single' | 'project' | 'repo' | 'area'

// what each capability lets a seat do, in the words of the design page (v6)
export const CAPS: [string, string][] = [
  ['lead', 'runs the project: triage, asks Ahmed, starts the squad'], ['steer', 'moves queued jobs, reached across projects'],
  ['merge', 'merges pull requests'], ['design', 'writes and passes designs'], ['build', 'builds cards and opens pull requests'],
  ['review', 'reviews pull requests (GO, NO-GO)'], ['qa', 'checks a merged change (PASS, FAIL)'], ['research', 'takes research cards'],
  ['write', 'edits files, commits and pushes a feature branch'],
]
const SCOPES: [Scope, string][] = [['single', 'one seat'], ['project', 'a count per project'], ['repo', 'a count per repo'], ['area', 'one per area']]

export const useRoleLibrary = () => useQuery({ queryKey: ['role-library'], queryFn: () => rpc<LibRole[]>('role_library', {}) })

const blank: LibRole = { name: '', caps: [], scope: 'project', letter: '', model: null, builtin: false, squads: [] }

/** One role's editor: its capabilities (none: a seat that reads and reports, Q4107), scope, seat letter and default model.
 *  The board refuses what does not hold (a taken letter, a lead role not single, a scope change while a squad lists it). */
function RoleForm({ role, isNew, onDone }: { role: LibRole; isNew: boolean; onDone: () => void }) {
  const qc = useQueryClient()
  const [r, setR] = useState<LibRole>(role)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const toggle = (c: string) => setR({ ...r, caps: r.caps.includes(c) ? r.caps.filter((x) => x !== c) : [...r.caps, c] })
  async function act(fn: 'role_set' | 'role_drop') {
    setBusy(true); setFailed(null)
    try {
      await rpc(fn, fn === 'role_set'
        ? { name: r.name, caps: r.caps, scope: r.scope, letter: r.letter || null, model: r.model || null }
        : { name: r.name })
      await qc.invalidateQueries({ queryKey: ['role-library'] })
      toast.success(fn === 'role_set' ? `Saved ${r.name}` : `Dropped ${r.name}`, { description: 'Running seats keep their old capabilities until they restart.' })
      onDone()
    } catch (e) {
      console.error(`${fn} ${r.name} failed`, e)
      setFailed(saveError(e, e instanceof Error ? e.message : 'Nothing was saved; try again.').text)
    } finally { setBusy(false) }
  }
  return (
    <div className="space-y-3 border-t p-3">
      {isNew && (
        <label className="flex items-center gap-2 text-sm">Name
          <input className={fieldClass} value={r.name} placeholder="tester" onChange={(e) => setR({ ...r, name: e.target.value.toLowerCase() })} />
        </label>
      )}
      <fieldset>
        <legend className="mb-1 text-sm font-medium">Capabilities {r.caps.length === 0 && <span className="font-normal text-muted-foreground">(none: reads and reports)</span>}</legend>
        <div className="grid gap-1 sm:grid-cols-2">
          {CAPS.map(([c, what]) => (
            <label key={c} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={r.caps.includes(c)} onChange={() => toggle(c)} />
              <span><span className="font-medium">{c}</span> <span className="text-muted-foreground">{what}</span></span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="flex items-center gap-2">Scope
          <NativeSelect label="Scope" value={r.scope} onChange={(v) => setR({ ...r, scope: v as Scope })}>
            {SCOPES.map(([s, what]) => <option key={s} value={s}>{s}: {what}</option>)}
          </NativeSelect>
        </span>
        <label className="flex items-center gap-2">Seat letter
          <input className={`${fieldClass} w-12 uppercase`} maxLength={1} value={r.letter ?? ''} onChange={(e) => setR({ ...r, letter: e.target.value.toUpperCase() })} />
        </label>
        <label className="flex items-center gap-2">Default model
          <input className={`${fieldClass} w-28`} value={r.model ?? ''} placeholder="opus" onChange={(e) => setR({ ...r, model: e.target.value })} />
        </label>
      </div>
      {failed && <p className="text-sm text-destructive" role="alert">{failed}</p>}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || !r.name} onClick={() => act('role_set')}>{busy ? 'Saving…' : 'Save'}</Button>
        <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
        {!isNew && !r.builtin && <Button size="sm" variant="ghost" className="ml-auto text-destructive" disabled={busy} onClick={() => act('role_drop')}>Drop role</Button>}
      </div>
    </div>
  )
}

/** #6854: the role library on the Projects list, Board-wide: Ahmed adds a role or edits one (built-ins too, Q4105).
 *  Squads pick their roles from it; a seat starts with its role's capabilities and keeps them until it restarts. */
export function RoleLibrary() {
  const { data, isLoading, isError, error } = useRoleLibrary()
  const [open, setOpen] = useState<string | null>(null)
  if (isError) console.error('role library did not load', error)
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>
  if (isError || !data) return <p className="text-sm text-destructive">The role library did not load. Reload the page.</p>
  return (
    <div>
      <ul className="divide-y rounded-md border">
        {data.map((r) => (
          <li key={r.name}>
            <button type="button" className="flex w-full flex-wrap items-baseline gap-x-3 px-3 py-2 text-left text-sm hover:bg-muted/50"
              aria-expanded={open === r.name} onClick={() => setOpen(open === r.name ? null : r.name)}>
              <span className="font-medium">{r.name}</span>
              {!r.builtin && <span className="text-xs text-muted-foreground">added</span>}
              <span className="text-muted-foreground">{r.caps.length ? r.caps.join(', ') : 'reads and reports'}</span>
              <span className="text-muted-foreground">{r.scope}{r.letter ? ` · ${r.letter}` : ''} · {r.model ?? 'opus'}</span>
              {!!r.squads?.length && <span className="text-xs text-muted-foreground">in {r.squads.join(', ')}</span>}
            </button>
            {open === r.name && <RoleForm role={r} isNew={false} onDone={() => setOpen(null)} />}
          </li>
        ))}
        {open === '' && <li><RoleForm role={blank} isNew onDone={() => setOpen(null)} /></li>}
      </ul>
      {open !== '' && <Button size="sm" variant="outline" className="mt-2" onClick={() => setOpen('')}>Add a role</Button>}
    </div>
  )
}
