import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { rpc } from '@/lib/api'
import { ago } from '@/lib/format'
import { agentLabel, saveError, setRoleLibrary, type LibRole, type SquadOptions } from '@/lib/squad'
import { fieldClass, NativeSelect } from './bits'
import { Edits, RoleText, useRoleTexts } from './RoleTexts'

export type { LibRole }
type Scope = LibRole['scope']

/** The squad options, the role library in them (#6922): every page that reads them sets the squad editor's library here,
 *  so whichever page fetched first, the editor lists the library's roles. */
export const useSquadOptions = () => useQuery({ queryKey: ['squad-options'], queryFn: async () => {
  const o = await rpc<SquadOptions>('squad_options', {})
  setRoleLibrary(o.library)
  return o
} })

// what each capability lets a seat do, in the words of the design page (v6)
export const CAPS: [string, string][] = [
  ['lead', 'runs the project: triage, asks Ahmed, starts the squad'], ['steer', 'moves queued jobs, reached across projects'],
  ['merge', 'merges pull requests'], ['design', 'writes and passes designs'], ['build', 'builds cards and opens pull requests'],
  ['review', 'reviews pull requests (GO, NO-GO)'], ['qa', 'checks a merged change (PASS, FAIL)'], ['research', 'takes research cards'],
  ['write', 'edits files, commits and pushes a feature branch'],
  ['move', 'changes card status or stage'], ['ask', 'posts questions to the owner'],
]
const SCOPES: [Scope, string][] = [['single', 'one seat'], ['project', 'a count per project'], ['repo', 'a count per repo'], ['area', 'one per area']]

export const useRoleLibrary = () => useQuery({ queryKey: ['role-library'], queryFn: () => rpc<LibRole[]>('role_library', {}) })

const blank: LibRole = { name: '', caps: [], scope: 'project', letter: '', model: null, builtin: false, agent: null, squads: [] }

type HistoryRow = { id: number; at: string; actor: string; summary: string; before: Partial<LibRole> | null; after: Partial<LibRole> & { text?: string } }
const FIELDS = ['caps', 'scope', 'letter', 'agent', 'model'] as const
const shown = (k: string, v: unknown) => (Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : v ?? (k === 'agent' ? 'claude' : '–'))
/** One event in words: what each field was and became (a drop: the row it removed). */
const changeLine = (h: HistoryRow) => h.summary.endsWith(' dropped') ? 'dropped (its row and text are kept in this event)'
  : !h.before ? 'added'
  : FIELDS.filter((k) => JSON.stringify(h.before?.[k] ?? null) !== JSON.stringify(h.after?.[k] ?? null))
      .map((k) => `${k} ${shown(k, h.before?.[k])} → ${shown(k, h.after?.[k])}`).join('; ') || 'saved unchanged'

/** #6854 (page v7): a role's changes from the board's events, newest first. */
function RoleHistory({ name }: { name: string }) {
  const { data = [] } = useQuery({ queryKey: ['role-history', name], queryFn: () => rpc<HistoryRow[]>('role_history', { name }) })
  if (!data.length) return <p className="text-xs text-muted-foreground">No change yet: as first installed.</p>
  return (
    <ul className="space-y-0.5 text-xs text-muted-foreground">
      {data.map((h) => <li key={h.id}>{ago(h.at)} · {h.actor}: {changeLine(h)}</li>)}
    </ul>
  )
}

/** The role's prompt text and its edits, as on the role texts list (#6854 page v7: "prompt text with its history"). */
function RolePrompt({ name }: { name: string }) {
  const { data } = useRoleTexts()
  const row = data?.roles.find((t) => t.role === name)
  if (!data) return null
  return (
    <div className="space-y-2">
      {row ? <ul><RoleText row={row} /></ul> : <p className="text-xs text-muted-foreground">No text for this role yet.</p>}
      <Edits edits={data.edits.filter((e) => e.role === name)} />
    </div>
  )
}

/** One role's editor: its capabilities (none: a seat that reads and reports, Q4107), scope, seat letter and default model.
 *  The board refuses what does not hold (a taken letter, a lead role not single, a scope change while a squad lists it). */
function RoleForm({ role, isNew, onDone }: { role: LibRole; isNew: boolean; onDone: () => void }) {
  const qc = useQueryClient()
  const [r, setR] = useState<LibRole>(role)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [dropping, setDropping] = useState(false) // Drop asks first
  const { data: opts } = useSquadOptions()
  const agents = opts?.agents.filter((a) => a.main).map((a) => a.agent) ?? ['claude']
  const toggle = (c: string) => setR({ ...r, caps: r.caps.includes(c) ? r.caps.filter((x) => x !== c) : [...r.caps, c] })
  async function act(fn: 'role_set' | 'role_drop') {
    setBusy(true); setFailed(null)
    try {
      await rpc(fn, fn === 'role_set'
        ? { name: r.name, caps: r.caps, scope: r.scope, letter: r.letter || null, model: r.model || null, agent: r.agent || null }
        : { name: r.name })
      await qc.invalidateQueries({ queryKey: ['role-library'] })
      await qc.invalidateQueries({ queryKey: ['role-history', r.name] })
      await qc.invalidateQueries({ queryKey: ['squad-options'] }) // the squad editor lists the library from them
      toast.success(fn === 'role_set' ? `Saved ${r.name}` : `Dropped ${r.name}`, { description: fn === 'role_set'
        ? 'Running seats keep their old capabilities until they restart; a saved squad takes a new agent or model when it is next saved.'
        : 'Its row and text are kept in its history.' })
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
        <span className="flex items-center gap-2">Default agent
          <NativeSelect label="Default agent" value={r.agent ?? 'claude'} onChange={(v) => setR({ ...r, agent: v === 'claude' ? null : v })}>
            {agents.map((a) => <option key={a} value={a}>{agentLabel(a)}</option>)}
          </NativeSelect>
        </span>
        <label className="flex items-center gap-2">Default model
          <input className={`${fieldClass} w-28`} value={r.model ?? ''} placeholder={r.agent ? 'its model' : 'opus'} onChange={(e) => setR({ ...r, model: e.target.value })} />
        </label>
      </div>
      {failed && <p className="text-sm text-destructive" role="alert">{failed}</p>}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || !r.name} onClick={() => act('role_set')}>{busy ? 'Saving…' : 'Save'}</Button>
        <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
        {!isNew && !r.builtin && !dropping && <Button size="sm" variant="ghost" className="ml-auto text-destructive" disabled={busy} onClick={() => setDropping(true)}>Drop role</Button>}
      </div>
      {dropping && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 p-2 text-sm" role="alert">
          <span>Drop {r.name}? Its role text goes too; both stay in its history.</span>
          <Button size="sm" variant="destructive" disabled={busy} onClick={() => act('role_drop')}>{busy ? 'Dropping…' : `Drop ${r.name}`}</Button>
          <Button size="sm" variant="ghost" onClick={() => setDropping(false)}>Keep it</Button>
        </div>
      )}
      {!isNew && (
        <>
          <h4 className="pt-2 text-sm font-medium">Prompt text</h4>
          <RolePrompt name={r.name} />
          <h4 className="pt-2 text-sm font-medium">History</h4>
          <RoleHistory name={r.name} />
        </>
      )}
    </div>
  )
}

/** #6854: the role library on the Roles page: Ahmed adds a role or edits one (built-ins too, Q4105).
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
              <span className="text-muted-foreground">{r.scope}{r.letter ? ` · ${r.letter}` : ''} · {r.agent ? `${agentLabel(r.agent)} ` : ''}{r.model ?? 'opus'}</span>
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
