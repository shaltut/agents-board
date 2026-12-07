import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { FileText } from 'lucide-react'
import { toast } from 'sonner'
import { rpc, usePageAt, usePageList, type DesignPage, type PageRef, type PageRow, type PageState } from '@/lib/api'
import { lineDiff } from '@/lib/diff'
import { questionNumber } from '@/lib/pages'
import { ago } from '@/lib/format'
import { go, isOwner, type Route } from '@/lib/route'
import { cn } from '@/lib/utils'
import { useWho } from '@/components/Account'
import { ActorChip, ProjectChip, TaskId } from '@/components/Chips'
import { Md } from '@/components/Md'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

const STATES: { key: PageState | ''; label: string }[] = [
  { key: '', label: 'All' }, { key: 'draft', label: 'Draft' }, { key: 'waiting', label: 'Waiting approval' },
  { key: 'approved', label: 'Approved' }, { key: 'changed', label: 'Changed since approval' },
]
const STATE_STYLE: Record<PageState, string> = {
  draft: 'text-muted-foreground', waiting: 'bg-lamp-soft text-lamp-ink', approved: 'text-st-done', changed: 'text-lamp-ink',
}
const KINDS = [{ key: '', label: 'All' }, { key: 'cards', label: 'Cards' }, { key: 'areas', label: 'Areas' }] as const

/** The address of a page in the route: a card id, or area:<project>:<name>. */
const keyOf = (r: Pick<PageRow, 'task_id' | 'area' | 'project'>) => r.task_id != null ? String(r.task_id) : `area:${r.project}:${r.area}`
function refOf(key?: string): PageRef | null {
  if (!key) return null
  const m = /^area:([^:]+):(.+)$/.exec(key)
  if (m) return { project: m[1], area: m[2] }
  return Number(key) > 0 ? { task: Number(key) } : null
}

function StatePill({ state }: { state: PageState }) {
  return <span className={cn('rounded px-1.5 py-0.5 text-xs whitespace-nowrap', STATE_STYLE[state])}>{STATES.find((s) => s.key === state)!.label}</span>
}

/** Pages (#6858): every card design page and area page, with its versions, what changed since approval, edit, and
 *  Ahmed's approval of a version (it marks the version; a card waiting at approval is approved by answering its Q). */
export function Pages({ route }: { route: Route }) {
  const [state, setState] = useState<PageState | ''>('')
  const [kind, setKind] = useState<(typeof KINDS)[number]['key']>('')
  const [q, setQ] = useState('')
  const [term, setTerm] = useState('')
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t) }, [q])
  const { data = [], isLoading, isError } = usePageList(route.project, term, state || undefined)
  const rows = data.filter((r) => !kind || (kind === 'cards') === (r.task_id != null))
  const open = refOf(route.page)
  const openRow = data.find((r) => keyOf(r) === route.page)

  return (
    <div className="mx-auto max-w-6xl">
      <header className="mb-6">
        <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.015em]">Pages</h1>
        <p className="mt-1 max-w-[72ch] text-sm text-muted-foreground text-pretty">
          Every card's design page and every area page{route.project ? ` in ${route.project}` : ''}: each save is a version.
          Builders work from the version you approved.
        </p>
      </header>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Segmented label="Filter by state" items={STATES} value={state} onChange={setState} />
        <Segmented label="Filter by kind" items={KINDS} value={kind} onChange={setKind} />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search: #id, title, area or words" aria-label="Search pages" className="ml-auto h-8 w-64" />
      </div>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <section aria-label="Pages list">
          {isLoading ? <p className="text-sm text-muted-foreground">Loading pages…</p>
            : isError ? <p className="text-sm text-muted-foreground">The pages could not be read just now. Reload to try again.</p>
            : rows.length === 0 ? (
              <div className="rounded-lg border border-dashed px-6 py-10 text-center">
                <FileText className="mx-auto mb-3 size-5 text-muted-foreground" />
                <p className="font-medium">No pages here.</p>
                <p className="mt-1 text-sm text-muted-foreground">Sessions write them with <code className="font-mono text-xs">cb page set</code>.</p>
              </div>
            ) : (
              <ul className="overflow-hidden rounded-lg border bg-card">
                {rows.map((r) => {
                  const k = keyOf(r)
                  return (
                    <li key={k} className="border-b last:border-b-0">
                      <button onClick={() => go({ page: k })} aria-current={k === route.page}
                        className={cn('w-full px-3 py-2 text-left hover:bg-raised', k === route.page && 'bg-raised')}>
                        <div className="flex items-baseline gap-2">
                          {r.task_id != null ? <TaskId id={r.task_id} /> : <span className="callsign text-[13px] text-muted-foreground">area</span>}
                          <span className="min-w-0 flex-1 truncate text-sm">{r.title ?? r.area}</span>
                          <StatePill state={r.state} />
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                          {!route.project && <ProjectChip slug={r.project} />}
                          <span className="callsign">v{r.version}{r.approved_version != null && r.approved_version !== r.version ? ` · approved v${r.approved_version}` : ''}</span>
                          <ActorChip actor={r.updated_by} /> <span>{ago(r.updated_at)}</span>
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
        </section>
        <section aria-label="Page">
          {open ? <Reader key={route.page} at={open} row={openRow} />
            : <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">Pick a page to read it.</p>}
        </section>
      </div>
    </div>
  )
}

function Segmented<K extends string>({ label, items, value, onChange }: { label: string; items: readonly { key: K; label: string }[]; value: K; onChange: (k: K) => void }) {
  return (
    <div className="flex rounded-md border bg-card p-0.5" role="group" aria-label={label}>
      {items.map((f) => (
        <button key={f.key} onClick={() => onChange(f.key)} aria-pressed={value === f.key}
          className={cn('rounded px-2.5 py-1 text-sm transition-colors', value === f.key ? 'bg-foreground text-background' : 'text-muted-foreground hover:text-foreground')}>
          {f.label}
        </button>
      ))}
    </div>
  )
}

/** One page: read any version, compare two, edit, approve. */
function Reader({ at, row }: { at: PageRef; row?: PageRow }) {
  const qc = useQueryClient()
  const { data: whoami } = useWho()
  const owner = isOwner(whoami)
  const { data: page, isLoading, isError } = usePageAt(at)
  const [shown, setShown] = useState<number | undefined>() // an older version being read; undefined: the current one
  const { data: old } = usePageAt(shown != null && page && shown !== page.version ? at : null, shown)
  const [mode, setMode] = useState<'read' | 'compare' | 'edit' | 'approve'>('read')
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading the page…</p>
  if (isError || !page) return <p className="text-sm text-muted-foreground">{isError ? 'The page could not be loaded. Reload to try again.' : 'This page does not exist.'}</p>
  // the state comes from the list row; a page outside the current filter has none, so Edit and Approve wait for it
  const waiting = row?.state === 'waiting'
  const locked = !row || waiting
  const view: DesignPage = shown != null && shown !== page.version && old ? old : page
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['page'] }), qc.invalidateQueries({ queryKey: ['pages'] })])
  const target = 'task' in at ? { task: String(at.task) } : at

  return (
    <article className="rounded-lg border bg-card p-5">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="min-w-0 text-base font-semibold">
          {page.task_id != null
            ? <button onClick={() => go({ task: page.task_id! })} className="hover:underline"><TaskId id={page.task_id} /> {row?.title ?? 'design page'}</button>
            : <>{page.area} <span className="font-normal text-muted-foreground">area page</span></>}
        </h2>
        {row && <StatePill state={row.state} />}
        <ProjectChip slug={page.project} />
      </div>
      <p className="mb-3 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <span className="callsign">v{view.version}{view.version !== page.version ? ` of ${page.version}` : ''}</span>
        <span>by <ActorChip actor={view.updated_by} /> {ago(view.updated_at)}</span>
        {page.approved_version != null && (
          <span>· approved v{page.approved_version}{page.approval ? <> by <ActorChip actor={page.approval.by} /> {ago(page.approval.at)}{page.approval.q ? ` in Q${page.approval.q}` : ''}</> : ''}</span>
        )}
      </p>
      {waiting && row?.question && <p className="mb-3 text-sm text-lamp-ink">Waits for your approval: answer Q{row.question} on Today, which also sends the card to build.</p>}

      {mode === 'read' && (
        <div className="mb-4 flex flex-wrap gap-2">
          {!locked && view.version === page.version && <Button size="sm" variant="outline" onClick={() => setMode('edit')}>Edit</Button>}
          {page.versions.length > 1 && <Button size="sm" variant="outline" onClick={() => setMode('compare')}>Compare versions</Button>}
          {owner && !locked && page.approved_version !== view.version && <Button size="sm" onClick={() => setMode('approve')}>Approve v{view.version}</Button>}
        </div>
      )}
      {mode === 'approve' && <Approve target={target} version={view.version} done={async () => { setMode('read'); await refresh() }} />}
      {mode === 'edit' ? <Edit target={target} page={page} done={async (saved) => { setMode('read'); setShown(undefined); if (saved) await refresh() }} />
        : mode === 'compare' ? <Compare at={at} page={page} close={() => setMode('read')} />
        : <Md>{view.body}</Md>}

      <section aria-label="Versions" className="mt-6 border-t pt-3">
        <h3 className="mb-1 text-xs font-semibold text-muted-foreground">Versions</h3>
        <ul className="text-xs">
          {page.versions.map((v) => (
            <li key={v.version}>
              <button onClick={() => { setMode('read'); setShown(v.version) }} aria-current={v.version === view.version}
                className={cn('flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-raised', v.version === view.version && 'bg-raised')}>
                <span className="callsign w-8">v{v.version}</span>
                <ActorChip actor={v.updated_by} /> <span className="text-muted-foreground">{ago(v.updated_at)}</span>
                {v.version === page.approved_version && <span className="ml-auto text-st-done">approved{v.approved_q ? ` · Q${v.approved_q}` : ''}</span>}
              </button>
            </li>
          ))}
        </ul>
      </section>
    </article>
  )
}

function Approve({ target, version, done }: { target: Record<string, string>; version: number; done: () => void }) {
  const [q, setQ] = useState('')
  const [err, setErr] = useState('')
  async function approve() {
    const question = questionNumber(q)
    if (question === undefined) { setErr('Write the question number, e.g. Q4125, or leave the box empty.'); return }
    try {
      await rpc('page_approve', { ...target, version, question: question ?? undefined })
      toast(`v${version} approved`); done()
    } catch (e: any) { setErr(e.message) }
  }
  return (
    <div className="mb-4 space-y-2 rounded-md border p-3">
      <p className="text-sm">Approve v{version}. Builders work from this version. The card's stage does not change.</p>
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Q number you approved it in (optional)" aria-label="Approving question" className="h-8 w-72" />
      {err && <p role="alert" className="text-sm text-st-blocked">{err}</p>}
      <div className="flex gap-2">
        <Button size="sm" onClick={approve}>Approve</Button>
        <Button size="sm" variant="ghost" onClick={done}>Cancel</Button>
      </div>
    </div>
  )
}

function Edit({ target, page, done }: { target: Record<string, string>; page: DesignPage; done: (saved: boolean) => void }) {
  const [text, setText] = useState(page.body)
  const [base] = useState(page.version) // the version Edit started from: a newer save is never silently replaced
  const [err, setErr] = useState('')
  async function save() {
    try { await rpc('page_set', { ...target, body: text, base_version: base }); done(true) }
    catch (e: any) { setErr(e.message) }
  }
  return (
    <div className="space-y-2">
      {page.version !== base && <p role="status" className="text-sm text-lamp-ink">The page changed to v{page.version} while you were editing.</p>}
      <Textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} rows={18} className="font-mono text-xs" aria-label="Page (markdown)" />
      {err && <p role="alert" className="text-sm text-st-blocked">{err}</p>}
      <div className="flex gap-2">
        <Button size="sm" onClick={save}>Save</Button>
        <Button size="sm" variant="ghost" onClick={() => done(false)}>Cancel</Button>
      </div>
    </div>
  )
}

/** Two versions line by line; by default the approved one (or the one before) against the current one. */
function Compare({ at, page, close }: { at: PageRef; page: DesignPage; close: () => void }) {
  const [from, setFrom] = useState(page.approved_version != null && page.approved_version !== page.version ? page.approved_version : page.version - 1)
  const [to, setTo] = useState(page.version)
  const a = usePageAt(at, from), b = usePageAt(at, to)
  const pick = (v: number, set: (n: number) => void, label: string) => (
    <select value={v} onChange={(e) => set(Number(e.target.value))} aria-label={label} className="h-8 rounded-md border bg-card px-2 text-sm">
      {page.versions.map((x) => <option key={x.version} value={x.version}>v{x.version}{x.version === page.approved_version ? ' (approved)' : ''}</option>)}
    </select>
  )
  const lines = a.data && b.data ? lineDiff(a.data.body, b.data.body) : null
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        {pick(from, setFrom, 'Compare from')} <span className="text-muted-foreground">to</span> {pick(to, setTo, 'Compare to')}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={close}>Close</Button>
      </div>
      {!lines ? <p className="text-sm text-muted-foreground">Loading both versions…</p>
        : lines.every((l) => l.op === ' ') ? <p className="text-sm text-muted-foreground">The two versions are the same.</p>
        : (
          <pre className="overflow-x-auto rounded-md border font-mono text-xs leading-5" aria-label={`Changes from v${from} to v${to}`}>
            {lines.map((l, i) => (
              <div key={i} className={cn('px-2 whitespace-pre-wrap', l.op === '+' && 'bg-st-done/10 text-st-done', l.op === '-' && 'bg-st-blocked/10 text-st-blocked line-through decoration-st-blocked/40')}>
                <span aria-hidden className="mr-2 select-none text-muted-foreground">{l.op}</span>{l.text || ' '}
              </div>
            ))}
          </pre>
        )}
    </div>
  )
}
