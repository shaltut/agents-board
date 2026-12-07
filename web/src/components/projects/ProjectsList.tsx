import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { rpc, useProjects, type Project } from '@/lib/api'
import { href } from '@/lib/route'
import { saveError } from '@/lib/squad'
import { MoreHorizontal, Settings as Gear } from 'lucide-react'
import { actions, confirmText, countsLine, doneText, groups, stateLine, type Action, type Preview, type State } from '@/lib/projects'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ProjectDot } from '@/components/Chips'
import { RoleTexts } from '@/components/settings/RoleTexts'
import { RoleLibrary } from '@/components/settings/RoleLibrary'
import { MutedLogins } from '@/components/settings/GitHub'
import { StatePill } from './StatePill'

/** The Projects page (#4559 slice 2; laid out as a table in #6853, Q4100): every project with its numbers read down
 *  columns, and Ahmed's Enable, Disable, Archive and Unarchive. Under it, folded, what every project shares (role texts,
 *  muted GitHub logins): a change there reaches every project, so it lives here, not on one project's settings. Disable and Archive ask first, with the counts cb.project_state_preview
 *  reads. Owner only: App.tsx keeps other admins off the page, and the server refuses their change (OWNER_ONLY). */
export function ProjectsList() {
  const { data: projects = [], isLoading } = useProjects()
  const [asking, setAsking] = useState<{ p: Project; to: 'disabled' | 'archived'; pv: Preview } | null>(null)
  const [busy, setBusy] = useState<string | null>(null) // the slug being changed
  const qc = useQueryClient()
  const { shown, archived } = groups(projects)

  async function change(p: Project, to: State) {
    setBusy(p.slug)
    try {
      await rpc('project_state', { project: p.slug, state: to })
      setAsking(null)
      toast.success(doneText(p.name, p.state, to))
      await qc.invalidateQueries() // the pickers, the lamp, the All projects views and the banner all read the state
    } catch (e) {
      console.error('project_state failed', e)
      toast.error(saveError(e, `${p.name} did not change. Reload the page and try again.`).text)
    } finally { setBusy(null) }
  }

  async function act(p: Project, a: Action) {
    if (!a.confirm) return change(p, a.to)
    setBusy(p.slug)
    try {
      const pv = await rpc<Preview>('project_state_preview', { project: p.slug })
      setAsking({ p, to: a.to as 'disabled' | 'archived', pv })
    } catch (e) {
      console.error('project_state_preview failed', e)
      toast.error(`Could not read what this touches in ${p.name}. Reload the page and try again.`)
    } finally { setBusy(null) }
  }

  const ask = asking && confirmText(asking.to, asking.pv)
  return (
    <div>
      <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.015em]">Projects</h1>
      <p className="mt-1 mb-5 max-w-[80ch] text-sm text-muted-foreground text-pretty">
        Only enabled projects show in the header and get work. Disable one to stop new work there; nothing is deleted, and
        Enable brings it all back. Archive a disabled one to put it away.
      </p>
      {isLoading ? <p className="text-sm text-muted-foreground">Loading projects…</p> : (
        <>
          <div className="rounded-lg border bg-card">
            <div aria-hidden className={cn(GRID, 'hidden border-b px-3 py-2 text-xs text-muted-foreground sm:grid')}>
              <span>Project</span>{COLS.map((c) => <span key={c} className="text-right">{c}</span>)}<span />
            </div>
            <ul className="divide-y">
              {shown.map((p) => <Row key={p.slug} p={p} busy={busy === p.slug} onAct={(a) => act(p, a)} />)}
              {shown.length === 0 && <li className="px-3 py-3 text-sm text-muted-foreground">No project is enabled or disabled.</li>}
            </ul>
          </div>
          {archived.length > 0 && (
            <details className="mt-4 rounded-lg border bg-card">
              <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium">Archived ({archived.length})</summary>
              <ul className="divide-y border-t">
                {archived.map((p) => <Row key={p.slug} p={p} busy={busy === p.slug} onAct={(a) => act(p, a)} />)}
              </ul>
            </details>
          )}
        </>
      )}
      <h2 className="mt-8 mb-1 text-lg font-semibold tracking-[-0.01em]">Board-wide</h2>
      <p className="mb-3 max-w-[80ch] text-sm text-muted-foreground text-pretty">What every project shares: a change here reaches all of them.</p>
      <details className="rounded-lg border bg-card">
        <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium">Role library: the roles squads pick from</summary>
        <div className="border-t p-3"><RoleLibrary /></div>
      </details>
      <details className="mt-3 rounded-lg border bg-card">
        <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium">Role texts every project shares</summary>
        <div className="border-t p-3"><RoleTexts /></div>
      </details>
      <details className="mt-3 rounded-lg border bg-card">
        <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium">Muted GitHub logins</summary>
        <div className="border-t p-3"><MutedLogins /></div>
      </details>
      <Dialog open={!!asking} onOpenChange={(o) => { if (!o) setAsking(null) }}>
        {asking && ask && (
          <DialogContent className="max-w-[calc(100%-2rem)] sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{ask.title}</DialogTitle>
              <DialogDescription>{ask.lead}</DialogDescription>
            </DialogHeader>
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-pretty">{ask.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setAsking(null)}>Cancel</Button>
              <Button type="button" variant={asking.to === 'disabled' ? 'destructive' : 'default'} disabled={busy === asking.p.slug}
                onClick={() => change(asking.p, asking.to)}>{busy === asking.p.slug ? 'Changing…' : ask.button}</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}

/** A project's board, fresh: no card, session, huddle, epic or goal carried over. */
const boardHref = (slug: string) => href({ view: 'board', project: slug })

const COLS = ['For you', 'In progress', 'Open', 'Seats live', 'Pipeline', 'Supervisor'] as const
const GRID = 'sm:grid sm:grid-cols-[minmax(10rem,1fr)_repeat(6,5.5rem)_7.5rem] sm:items-center sm:gap-3'

/** One number column; on a phone the cells wrap under the name with their label. Zero reads as a dash. */
function Cell({ label, children, warn }: { label: string; children: ReactNode; warn?: boolean }) {
  return (
    <span className={cn('inline-flex gap-1 text-sm tabular-nums sm:justify-end', warn && 'font-medium text-lamp-ink dark:text-lamp')}>
      <span className="text-muted-foreground sm:hidden">{label}</span>{children}
    </span>
  )
}
const n = (v: number) => v || '–'
const onOff = (b: boolean) => (b ? 'On' : 'Off')

/** One project: name and state, its numbers (an enabled one) or its state line (disabled, archived), then Settings, the
 *  everyday state button (Enable, Unarchive) and a menu with the ones that ask first (Disable, Archive). */
function Row({ p, busy, onAct }: { p: Project; busy: boolean; onAct: (a: Action) => void }) {
  const all = actions(p.state)
  const now = all.filter((a) => !a.confirm), asking = all.filter((a) => a.confirm)
  return (
    <li className={cn(GRID, 'flex flex-col gap-2 px-3 py-2.5')}>
      <div className="flex min-w-0 items-center gap-2">
        <ProjectDot slug={p.slug} />
        {/* every state opens its board: a disabled or archived project's cards stay readable (design §3, §6) */}
        <a href={boardHref(p.slug)} className="truncate font-medium underline-offset-4 hover:underline">{p.name}</a>
        {p.state !== 'enabled' && <StatePill state={p.state} />}
      </div>
      {p.state === 'enabled' ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 sm:contents">
          <Cell label="For you" warn={p.question_count > 0}>{n(p.question_count)}</Cell>
          <Cell label="In progress">{n(p.in_progress_count)}</Cell>
          <Cell label="Open">{n(p.open_count)}</Cell>
          <Cell label="Seats live">{n(p.seats_live)}</Cell>
          <Cell label="Pipeline">{onOff(p.pipeline)}</Cell>
          <Cell label="Supervisor">{onOff(p.supervised)}</Cell>
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground text-pretty sm:col-span-6">{stateLine(p)} · {countsLine(p)}</p>
      )}
      <div className="flex items-center gap-1 sm:justify-end">
        {now.map((a) => <Button key={a.to} variant="outline" size="sm" disabled={busy} onClick={() => onAct(a)}>{a.label}</Button>)}
        {p.state !== 'archived' && (
          <Button variant="ghost" size="icon-sm" asChild title="Settings">
            <a href={href({ view: 'settings', project: p.slug })} aria-label={`Settings of ${p.name}`}><Gear /></a>
          </Button>
        )}
        {asking.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={`More for ${p.name}`}><MoreHorizontal /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {asking.map((a) => <DropdownMenuItem key={a.to} onSelect={() => onAct(a)}>{a.label}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </li>
  )
}
