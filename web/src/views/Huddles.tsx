import { Fragment, useEffect, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowDown, ArrowLeft, CornerDownLeft, ListPlus, Plus, RotateCw } from 'lucide-react'
import { get, qs, rpc, useLiveProjects } from '@/lib/api'
import { ago, clock, day, lineAuthor, splitActor } from '@/lib/format'
import { after, joinPages, mentionAt, newDay, unread, type Seen } from '@/lib/chat'
import { useWho } from '@/components/Account'
import { defaultRecipient } from '@/lib/asks'
import { go, type Route } from '@/lib/route'
import { cn } from '@/lib/utils'
import { ActorChip, projectHue, ProjectChip, TaskId } from '@/components/Chips'
import { NewTask } from '@/components/NewTask'
import { LiveDot, type SessionRow } from '@/views/Sessions'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Md } from '@/components/Md'

interface HuddleRow {
  id: number; project: string; topic: string; task_id: number | null; opened_by: string; status: 'open' | 'closed'
  summary: string | null; opened_at: string; closed_at: string | null; members: string[]; messages: number
  last: { actor: string; summary: string; at: string } | null
}
interface Line { id: number; at: string; actor: string; summary: string; action: 'open' | 'add' | 'say' | 'close'; mentions?: string[] }
/** One page of a thread (#6851): the huddle and up to 20 of its lines, oldest to newest; `more` = older lines remain. */
type Page = Omit<HuddleRow, 'messages' | 'last'> & { lines: Line[]; more: boolean }

// What this browser last saw of each huddle (#6851): its line count and newest line id, for the list's "N new" and the
// thread's New divider. Per browser, not per account: no schema for a read mark.
const MARKS = 'cb-huddle-seen', SINCE = 'cb-huddle-seen-since'
function useMarks() {
  const [marks, setMarks] = useState<Record<number, Seen>>(() => { try { return JSON.parse(localStorage.getItem(MARKS) ?? '{}') } catch { return {} } })
  const [since] = useState(() => localStorage.getItem(SINCE) ?? (localStorage.setItem(SINCE, new Date().toISOString()), localStorage.getItem(SINCE)!))
  const mark = (id: number, s: Seen) => setMarks((m) => {
    if (m[id]?.count === s.count && m[id]?.lastId === s.lastId) return m
    const n = { ...m, [id]: s }
    localStorage.setItem(MARKS, JSON.stringify(n))
    return n
  })
  return { marks, since, mark }
}

const name = (actor: string) => (actor === 'ahmed' ? 'Ahmed' : splitActor(actor).who)
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

export function Huddles({ route }: { route: Route }) {
  const [starting, setStarting] = useState(false)
  const { marks, since, mark } = useMarks()
  const { data = [], isLoading } = useQuery({
    queryKey: ['huddles', route.project], queryFn: () => get<HuddleRow[]>(`/api/huddles${qs({ project: route.project })}`),
  })
  const selected = route.huddle ?? data[0]?.id // the list is newest activity first (#6851)
  const open = data.filter((h) => h.status === 'open').length

  return (
    <div>
      <header className={cn('mb-6 flex flex-wrap items-end gap-x-6 gap-y-3', route.huddle && 'max-lg:hidden')}>
        <div className="min-w-0">
          <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.015em]">Huddles</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Talk a problem through with your sessions, then turn what's said into tasks.
            {data.length > 0 && ` ${open} open, ${data.length - open} closed this week.`}
          </p>
        </div>
        <Button className="ml-auto" onClick={() => setStarting(true)}><Plus /> New huddle</Button>
      </header>
      <NewHuddle key={route.project ?? ''} open={starting} onOpenChange={setStarting} project={route.project} />
      {isLoading ? <p className="text-sm text-muted-foreground">Loading huddles…</p>
        : data.length === 0 ? (
          <div className="rounded-lg border border-dashed px-6 py-10 text-center">
            <p className="font-medium">No huddles yet.</p>
            <p className="mx-auto mt-1 max-w-[60ch] text-sm text-muted-foreground text-pretty">
              Start one with <strong className="font-medium text-foreground">New huddle</strong>: pick the orchestrator or any sessions, talk it through, and turn the outcome into tasks.
              Sessions also open them among themselves (<code className="font-mono text-xs">cb huddle open</code>); you see every line here as it's said.
            </p>
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]">
            {/* Below lg the page shows the list or, once a huddle is picked, its thread: never both stacked. */}
            <ul className={cn('space-y-1.5', route.huddle && 'max-lg:hidden')} aria-label="Huddles">
              {data.map((h) => {
                const on = h.id === selected
                const fresh = on ? 0 : unread(marks[h.id], h.messages, h.opened_at, since)
                return (
                  <li key={h.id}>
                    <a href={`#/huddles?h=${h.id}`} onClick={(e) => { e.preventDefault(); go({ huddle: h.id }) }} aria-current={on ? 'true' : undefined}
                      className={cn('block rounded-lg border p-3 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring',
                        on ? 'border-input bg-card shadow-[inset_3px_0_0_var(--foreground)]' : 'border-transparent hover:bg-card/70')}>
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className={cn('size-2 rounded-full', h.status === 'open' ? 'bg-clear shadow-[0_0_8px_var(--clear)]' : 'border border-muted-foreground/60')} />
                        <span>{h.status === 'open' ? 'Open' : 'Closed'}</span>
                        {!route.project && <ProjectChip slug={h.project} />}
                        {fresh > 0 && <span className="ml-auto rounded bg-lamp/15 px-1.5 text-[11px] font-semibold text-lamp tabular-nums">{fresh} new</span>}
                        <span className={cn('tabular-nums', !fresh && 'ml-auto')}>{ago(h.last?.at ?? h.opened_at)}</span>
                      </div>
                      <p className={cn('mt-1.5 font-medium text-pretty', h.status === 'closed' && 'text-muted-foreground', fresh > 0 && 'font-semibold')}>{h.topic}</p>
                      <p className="mt-1 line-clamp-2 text-[13px] text-muted-foreground">
                        {h.summary ? `Outcome: ${h.summary}` : h.last ? `${name(h.last.actor)}: ${h.last.summary}` : ''}
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        <Faces members={h.members} />
                        <span className="text-xs text-muted-foreground tabular-nums">{h.messages} lines</span>
                      </div>
                    </a>
                  </li>
                )
              })}
            </ul>
            {selected != null && (
              <div className={cn(!route.huddle && 'max-lg:hidden')}>
                <a href="#/huddles" onClick={(e) => { e.preventDefault(); go({ huddle: undefined }) }}
                  className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground lg:hidden">
                  <ArrowLeft className="size-3.5" /> Huddles
                </a>
                <ThreadView key={selected} id={selected} count={data.find((h) => h.id === selected)?.messages}
                  seen={marks[selected]} onRead={(s) => mark(selected, s)} />
              </div>
            )}
          </div>
        )}
    </div>
  )
}

/** A callsign tile: the session's short name on a tint of its own hue. Ahmed's is the lamp: his voice in the room. */
function Tile({ actor, className }: { actor: string; className?: string }) {
  if (actor === 'ahmed') return (
    <span aria-hidden className={cn('callsign grid size-7 shrink-0 place-items-center rounded-md bg-(--lamp-glow) text-[12px] text-[#14201f]',
      'shadow-[inset_0_0_0_1px_rgb(0_0_0/0.12),0_0_12px_color-mix(in_oklab,var(--lamp-glow)_45%,transparent)]', className)}>Ah</span>
  )
  const { who } = splitActor(actor)
  const h = projectHue(who)
  return (
    <span aria-hidden className={cn('callsign grid size-7 shrink-0 place-items-center rounded-md text-[12px] text-foreground', className)}
      style={{ background: `oklch(0.7 0.1 ${h} / 0.22)`, boxShadow: `inset 0 0 0 1px oklch(0.7 0.1 ${h} / 0.35)` }}>
      {who.slice(0, 2)}
    </span>
  )
}

function Faces({ members }: { members: string[] }) {
  return (
    <span className="flex -space-x-1.5">
      {members.slice(0, 5).map((m) => <Tile key={m} actor={m} className="size-5 rounded-[5px] text-[9.5px] ring-2 ring-background" />)}
    </span>
  )
}

/** Ahmed opens a huddle: topic, the project's sessions (its lead preselected, live first), optional task. */
function NewHuddle({ open, onOpenChange, project }: { open: boolean; onOpenChange: (o: boolean) => void; project?: string }) {
  const projects = useLiveProjects() // pickers list enabled projects only (#4559)
  const [proj, setProj] = useState(project ?? '')
  const [topic, setTopic] = useState('')
  const [task, setTask] = useState('')
  const [picked, setPicked] = useState<string[] | null>(null) // null = the default pick (the lead)
  const { data: sessions = [] } = useQuery({
    queryKey: ['sessions', proj], enabled: !!proj, queryFn: () => get<SessionRow[]>(`/api/sessions${qs({ project: proj })}`),
  })
  const mine = sessions.filter((s) => s.project === proj) // already live first; only bound sessions can join
  const lead = defaultRecipient(mine, proj) // #3771: by role, as the board finds it, not the orch@ name
  const members = picked ?? (lead ? [lead] : [])
  const toggle = (a: string) => setPicked(members.includes(a) ? members.filter((m) => m !== a) : [...members, a])

  async function start(e: React.FormEvent) {
    e.preventDefault()
    try {
      const id = await rpc<number>('huddle_open', { topic, members, task: task.trim() || null, project: proj })
      onOpenChange(false)
      setTopic(''); setTask(''); setPicked(null)
      go({ view: 'huddles', huddle: id })
    } catch (err: any) { toast.error(err.message) }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={start} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New huddle</DialogTitle>
            <DialogDescription>The sessions you pick hear that you opened it and reply here. Ask, discuss, decide.</DialogDescription>
          </DialogHeader>
          <Input autoFocus required value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="What do you want to talk about?" aria-label="Topic" />
          <div className="grid grid-cols-2 gap-2">
            <Input required list="cb-huddle-projects" value={proj} onChange={(e) => { setProj(e.target.value); setPicked(null) }} placeholder="project…" spellCheck={false} aria-label="Project" />
            <datalist id="cb-huddle-projects">{projects.map((p) => <option key={p.slug} value={p.slug} />)}</datalist>
            <Input value={task} onChange={(e) => setTask(e.target.value)} placeholder="task #, optional" inputMode="numeric" aria-label="Linked task" />
          </div>
          <fieldset className="grid gap-1.5">
            <legend className="mb-1.5 flex w-full items-baseline text-sm font-medium">
              With
              {members.length > 0 && <span className="ml-auto text-xs font-normal text-muted-foreground tabular-nums">{members.length} picked</span>}
            </legend>
            {!proj ? <p className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">Pick a project to see its sessions.</p>
              : mine.length === 0 ? <p className="rounded-md border border-dashed px-3 py-4 text-sm text-muted-foreground">No sessions in {proj} yet.</p>
              : (
                <ul className="max-h-60 divide-y overflow-y-auto rounded-md border">
                  {mine.map((s) => {
                    const on = members.includes(s.actor)
                    return (
                      <li key={s.actor}>
                        <label className={cn('flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 transition-colors duration-150 hover:bg-raised/60', on && 'bg-raised/60')}>
                          <input type="checkbox" checked={on} onChange={() => toggle(s.actor)} className="size-4 shrink-0 accent-foreground" />
                          <Tile actor={s.actor} className="size-6 text-[10.5px]" />
                          <span className="grid min-w-0 flex-1 gap-0.5">
                            <span className="flex items-baseline gap-3">
                              <ActorChip actor={s.actor} />
                              <LiveDot s={s} />
                            </span>
                            {s.doing[0] && <span className="truncate text-xs text-muted-foreground">on <span className="callsign">#{s.doing[0].id}</span> {s.doing[0].title}</span>}
                          </span>
                        </label>
                      </li>
                    )
                  })}
                </ul>
              )}
          </fieldset>
          <DialogFooter><Button type="submit" disabled={!members.length}>Start huddle</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The thread reads like a chat (#6851): it opens at the bottom on the newest 20 lines, older pages load as he scrolls
 * up, and the newest line sits right above the composer. The scroll area is flex-col-reverse, so the browser keeps it
 * anchored to the bottom and holds the view still when older lines are added above.
 */
function ThreadView({ id, count, seen, onRead }: { id: number; count?: number; seen?: Seen; onRead: (s: Seen) => void }) {
  const { data: who } = useWho()
  const viewer = who?.role === 'local' ? 'ahmed' : who?.role === 'admin' ? who.user.name : null
  const feed = useInfiniteQuery({
    queryKey: ['huddle', id], initialPageParam: 0,
    queryFn: ({ pageParam }) => get<Page>(`/api/huddles/${id}${qs({ before: pageParam ? String(pageParam) : undefined })}`),
    getNextPageParam: (last) => (last.more ? last.lines[0]?.id : undefined),
  })
  const [draft, setDraft] = useState<Line | null>(null)
  const [closing, setClosing] = useState<string | null>(null)
  const qc = useQueryClient()
  const scroller = useRef<HTMLDivElement>(null)
  const top = useRef<HTMLLIElement>(null)
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = feed
  const lines = feed.data ? joinPages(feed.data.pages) : []
  const newest = lines.at(-1)?.id
  const project = feed.data?.pages[0].project
  const { data: sessions = [] } = useQuery({ // who in the room can answer now
    queryKey: ['sessions', project], enabled: !!project, queryFn: () => get<SessionRow[]>(`/api/sessions${qs({ project })}`),
  })
  const [divider] = useState(seen?.lastId) // the New divider stays where it was on arrival, while he reads
  const [atBottom, setAtBottom] = useState(true)
  const [bottomId, setBottomId] = useState<number>() // the newest line he has seen at the bottom: the pill counts past it
  useEffect(() => {
    if (!atBottom || newest == null) return
    setBottomId(newest)
    // only a thread on screen is read: below lg the default huddle is mounted but hidden behind the list
    if (count != null && scroller.current?.offsetParent) onRead({ count, lastId: newest })
  }, [atBottom, newest, count]) // eslint-disable-line react-hooks/exhaustive-deps -- onRead is a new function each render
  const below = atBottom ? 0 : after(lines, bottomId).length
  const toBottom = () => scroller.current?.scrollTo({ top: 0, behavior: 'smooth' }) // flex-col-reverse: 0 is the bottom
  const [pending, setPending] = useState<{ key: number; text: string; failed?: boolean }[]>([])
  async function say(text: string, key = Date.now()) { // his line shows at once, dimmed until the server has it
    setPending((p) => [...p.filter((x) => x.key !== key), { key, text }])
    scroller.current?.scrollTo({ top: 0 })
    try {
      await rpc('huddle_say', { id, message: text })
      await qc.invalidateQueries({ queryKey: ['huddle', id] })
      setPending((p) => p.filter((x) => x.key !== key))
    } catch (err: any) {
      if (err.message.includes('Add this seat to the huddle first')) {
        setPending((p) => p.filter((x) => x.key !== key))
        toast.error(err.message)
        return false
      }
      setPending((p) => p.map((x) => (x.key === key ? { ...x, failed: true } : x)))
      toast.error(err.message)
    }
    return true
  }
  useEffect(() => { // the top of the thread in view: load the page before it
    const el = top.current
    if (!el || !hasNextPage) return
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting && !isFetchingNextPage) fetchNextPage() }, { root: scroller.current, rootMargin: '200px 0px 0px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])
  const pages = feed.data?.pages
  if (!pages) return <p className="text-sm text-muted-foreground">Loading…</p>
  const h = { ...pages[0], lines } // pages[0] is the newest: the header comes from it
  const firstNew = after(lines, divider)[0]?.id
  const live = h.status === 'open'

  async function close(e: React.FormEvent) {
    e.preventDefault()
    try { await rpc('huddle_close', { id, summary: closing }); setClosing(null); await qc.invalidateQueries() }
    catch (err: any) { toast.error(err.message) }
  }
  // Posted as Ahmed, so it carries his authority in the relay: never repeat a session's words (or a title
  // taken from them) in it, only the task id and whose line it came from.
  const madeTask = (line: Line) => (tid: number) => live &&
    rpc('huddle_say', { id, message: `created #${tid} from ${lineAuthor(line.actor)}'s line at ${clock(line.at)}` }).catch((err) => toast.error(err.message))

  return (
    <section aria-labelledby="thread"
      className="flex h-[calc(100dvh-var(--hdr)-5rem)] min-h-96 flex-col overflow-hidden rounded-lg border bg-card lg:sticky lg:top-[calc(var(--hdr)+1rem)]">
      <header className="shrink-0 border-b p-4 sm:p-5">
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
          <h2 id="thread" className="min-w-0 flex-1 basis-64 text-lg leading-snug font-semibold tracking-[-0.01em] text-pretty">{h.topic}</h2>
          {live && closing === null && <Button size="sm" variant="outline" className="shrink-0" onClick={() => setClosing('')}>Close with outcome</Button>}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className={cn('flex items-center gap-1.5', live && 'text-foreground')}>
            <span className={cn('size-2 rounded-full', live ? 'bg-clear shadow-[0_0_8px_var(--clear)]' : 'border border-muted-foreground/60')} />
            {live ? 'Open' : `Closed ${ago(h.closed_at)}`}
          </span>
          <span className="callsign">Huddle {h.id}</span>
          {h.task_id && <button onClick={() => go({ task: h.task_id! })} className="-mx-1 rounded px-1 hover:bg-raised hover:text-foreground">on <TaskId id={h.task_id} className="text-current" /></button>}
          <span>opened by <ActorChip actor={h.opened_by} /> {ago(h.opened_at)}</span>
        </div>
        <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1.5">
          {h.members.map((m) => {
            const s = sessions.find((x) => x.actor === m)
            return (
              <span key={m} className="inline-flex items-center gap-1.5">
                <ActorChip actor={m} />
                {s && <span title={s.live ? 'Relay live: hears the huddle now' : 'Relay not live: hears it when it next runs cb'}
                  className={cn('size-1.5 rounded-full', s.live ? 'bg-clear shadow-[0_0_6px_var(--clear)]' : 'border border-muted-foreground/60')} />}
              </span>
            )
          })}
        </div>
        {live && closing !== null && (
          <form onSubmit={close} className="mt-4 grid gap-2 rounded-md border bg-background/60 p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center">
            <Input autoFocus value={closing} onChange={(e) => setClosing(e.target.value)} placeholder="What was decided?" aria-label="Outcome"
              onKeyDown={(e) => { if (e.key === 'Escape') setClosing(null) }} />
            <Button type="submit" size="sm">Close huddle</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setClosing(null)}>Cancel</Button>
          </form>
        )}
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scroller} onScroll={(e) => setAtBottom(Math.abs(e.currentTarget.scrollTop) < 80)}
        className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto overscroll-contain">
      <ol className="space-y-0.5 p-3 sm:p-4" aria-busy={isFetchingNextPage}>
        <li ref={top} className="py-1 text-center text-xs text-muted-foreground">
          {hasNextPage ? (isFetchingNextPage ? 'Loading earlier lines…' : <button onClick={() => fetchNextPage()} className="hover:text-foreground">Load earlier lines</button>)
            : 'The start of this huddle'}
        </li>
        {h.lines.map((l, i) => <Fragment key={l.id}>
          {newDay(h.lines[i - 1]?.at, l.at) && (
            <li className="sticky top-0 z-10 flex justify-center py-2">
              <span className="rounded-full border bg-card px-2.5 py-0.5 text-xs font-medium text-muted-foreground">{day(l.at)}</span>
            </li>
          )}
          {l.id === firstNew && (
            <li className="flex items-center gap-3 py-1 text-xs font-semibold text-lamp" aria-label="New lines start here">
              <span className="h-px flex-1 bg-lamp/50" />New<span className="h-px flex-1 bg-lamp/50" />
            </li>
          )}
          {(() => {
          if (l.action !== 'say') return (
            <li className="flex items-center gap-3 py-1.5 pl-10 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              <span><span className="tabular-nums">{clock(l.at)}</span> {name(l.actor)} {l.summary}</span>
              <span className="h-px flex-1 bg-border" />
            </li>
          )
          const prev = h.lines[i - 1]
          const cont = prev?.action === 'say' && prev.actor === l.actor && !newDay(prev.at, l.at) && l.id !== firstNew
          const me = l.actor === 'ahmed'
          const next = h.lines[i + 1]
          const contNext = next?.action === 'say' && next.actor === l.actor && !newDay(l.at, next.at) && next.id !== firstNew
          return (
            <li data-from={me ? 'ahmed' : 'session'}
              className={cn('group relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 rounded-md px-1 py-1', !cont && 'mt-2',
                me ? 'bg-lamp-soft py-2 pr-2 pl-2 shadow-[inset_3px_0_0_var(--lamp)]' : 'hover:bg-raised/40',
                me && cont && '-mt-0.5 rounded-t-none pt-0.5', me && contNext && 'rounded-b-none pb-1')}>
              {cont ? <span /> : <Tile actor={l.actor} />}
              <div className="min-w-0">
                {!cont && (
                  <div className="flex min-h-6 items-baseline gap-2 pr-40 pointer-coarse:pr-0">
                    <ActorChip actor={l.actor} />
                    <time className="text-xs text-muted-foreground tabular-nums" dateTime={l.at}>{clock(l.at)}</time>
                  </div>
                )}
                {/* Markdown, as question bodies are; a single newline still breaks the line, as typed */}
                {viewer && l.mentions?.includes(viewer) && <span className="text-xs font-medium text-lamp-ink">Mentioned you</span>}
                <Md mentions={l.mentions} className={cn('mt-0.5 max-w-[70ch] text-[14.5px] leading-relaxed text-pretty [&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap', me && 'text-lamp-ink')}>{l.summary}</Md>
                {/* Hover-revealed with a fine pointer; always there, under the line, on touch. */}
                <Button size="xs" variant="ghost" onClick={() => setDraft(l)} aria-label={`Create task from ${name(l.actor)}'s line at ${clock(l.at)}`}
                  className={cn('absolute top-1 right-1 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
                    me ? 'bg-lamp-soft' : 'bg-card', 'pointer-coarse:static pointer-coarse:-ml-2 pointer-coarse:mt-0.5 pointer-coarse:bg-transparent pointer-coarse:opacity-100')}>
                  <ListPlus /> Create task from this
                </Button>
              </div>
            </li>
          )
          })()}
        </Fragment>)}
        {pending.map((p) => (
          <li key={p.key} className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 rounded-md bg-lamp-soft p-2 shadow-[inset_3px_0_0_var(--lamp)]">
            <span />
            <div className="min-w-0">
              <p className={cn('max-w-[70ch] text-[14.5px] leading-relaxed whitespace-pre-wrap text-lamp-ink', !p.failed && 'opacity-60')}>{p.text}</p>
              <p className="mt-0.5 text-xs text-muted-foreground" aria-live="polite">
                {p.failed ? <>Not sent. <button onClick={() => say(p.text, p.key)} className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"><RotateCw className="size-3" /> Retry</button>
                  {' '}<button onClick={() => setPending((x) => x.filter((y) => y.key !== p.key))} className="hover:text-foreground hover:underline">Discard</button></>
                  : 'Sending…'}
              </p>
            </div>
          </li>
        ))}
      </ol>
      </div>
      {below > 0 && (
        <button onClick={toBottom} className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border bg-card px-3 py-1 text-xs font-medium shadow-md hover:bg-raised">
          <ArrowDown className="size-3.5" /> {below} new below
        </button>
      )}
      </div>
      {live ? <Composer id={id} members={h.members} onSay={say} /> : h.summary && (
        <footer className="shrink-0 border-t bg-raised/50 p-5">
          <p className="text-xs font-medium text-muted-foreground">Outcome</p>
          <p className="mt-1 font-medium text-pretty">{h.summary}</p>
        </footer>
      )}
      {draft && (
        <NewTask key={draft.id} open onOpenChange={(o) => !o && setDraft(null)} project={h.project}
          initial={{ title: cut(draft.summary.split('\n')[0], 100), body: `${draft.summary}\n\nFrom huddle #${h.id} "${h.topic}" (${name(draft.actor)}, ${clock(draft.at)})` }}
          links={{ huddle: `#${h.id}` }} onCreated={madeTask(draft)} />
      )}
    </section>
  )
}

// Drafts per huddle while the page is open (#6851): switching huddles keeps what he had typed in each.
const drafts = new Map<number, string>()

/** Ahmed's line into the huddle. Enter sends, Shift+Enter is a new line, Esc leaves the box. It grows with the text. */
function Composer({ id, members, onSay }: { id: number; members: string[]; onSay: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState(() => drafts.get(id) ?? '')
  const input = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [index, setIndex] = useState(0)
  const [sending, setSending] = useState(false)
  const token = caret === null ? null : mentionAt(text, caret, members)
  const options = token ? members.filter((m) => m.toLowerCase().startsWith(token.query.toLowerCase())) : []
  const active = Math.min(index, options.length - 1)
  const edit = (t: string) => { setText(t); drafts.set(id, t) }
  function pick(member: string) {
    if (!token) return
    const insert = '@' + member + ' '
    edit(text.slice(0, token.start) + insert + text.slice(token.end).replace(/^ /, ''))
    setCaret(null)
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(token.start + insert.length, token.start + insert.length) })
  }
  async function send() {
    const message = text.trim()
    if (!message || sending) return
    setSending(true)
    try {
      if (await onSay(message) && drafts.get(id) === text) edit('')
    } finally { setSending(false) }
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); send() }} className="grid shrink-0 grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 border-t bg-background/40 p-3 sm:px-5 sm:py-4">
      <Tile actor="ahmed" className="mt-1" />
      <div className="min-w-0">
        <Textarea ref={input} value={text} onChange={(e) => { edit(e.target.value); setCaret(e.target.selectionStart); setIndex(0) }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart === e.currentTarget.selectionEnd ? e.currentTarget.selectionStart : null)}
          onBlur={() => setCaret(null)} rows={2} aria-label="Message to the huddle"
          aria-autocomplete="list" aria-controls={options.length ? 'huddle-mentions' : undefined}
          aria-activedescendant={options.length ? `huddle-mention-${active}` : undefined}
          placeholder="Say something to the room…" className="max-h-[calc(8lh+1rem)] resize-none bg-card"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (options.length) {
              if (e.key === 'Escape') { e.preventDefault(); setCaret(null); return }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault(); setIndex((active + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length); return
              }
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); pick(options[active]); return }
            }
            if (e.key === 'Escape') e.currentTarget.blur()
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
          }} />
        {options.length > 0 && <ul id="huddle-mentions" role="listbox" aria-label="Huddle members" className="max-h-40 overflow-auto rounded-md border bg-card">
          {options.map((m, i) => <li key={m} id={`huddle-mention-${i}`} role="option" aria-selected={i === active}
            className={cn('cursor-pointer px-3 py-1', i === active && 'bg-raised font-medium')}
            onMouseDown={(e) => e.preventDefault()} onClick={() => pick(m)}>{m}</li>)}
        </ul>}
        <div className="mt-2 flex items-center gap-3">
          <span className="hidden text-xs text-muted-foreground sm:inline"><Kbd>Enter</Kbd> sends, <Kbd>Shift Enter</Kbd> adds a line</span>
          <Button type="submit" size="sm" className="ml-auto" disabled={sending || !text.trim()}>Send <CornerDownLeft /></Button>
        </div>
      </div>
    </form>
  )
}
