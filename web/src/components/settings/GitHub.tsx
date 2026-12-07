import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { liveOnly, rpc, useProjects } from '@/lib/api'
import { ago } from '@/lib/format'
import { RX, actorLabel, saveError, type Watch } from '@/lib/squad'
import { useLeads, useSessions } from '@/views/Sessions'
import { NativeSelect, Notice } from './bits'

/** GitHub watches (#4523, Q2971): the repos whose pull requests come to this project. The muted logins are board-wide:
 *  MutedLogins, on the Projects list (#6853).
 *  The settings table has no live trigger, so every write here re-reads the list itself. */
export function GitHub({ project }: { project: string }) {
  const qc = useQueryClient()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['github-watches', project],
    queryFn: () => rpc<{ watches: Watch[]; muted: string[] }>('github_watches', { project }),
  })
  const { data: projects = [] } = useProjects()
  const pname = (slug: string | null) => projects.find((p) => p.slug === slug)?.name ?? slug ?? 'no project'
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function act(fn: string, args: Record<string, unknown>, ok: string, plain: string) {
    setBusy(true); setFailed(null)
    try {
      await rpc(fn, args)
      await qc.invalidateQueries({ queryKey: ['github-watches'] })
      toast.success(ok)
      return true
    } catch (e) {
      console.error(`${fn} failed`, e)
      setFailed(saveError(e, plain).text)
      return false
    } finally { setBusy(false) }
  }

  if (isError) console.error('GitHub watches did not load', error)
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading the watches…</p>
  if (!data) return <Notice tone="error">The GitHub watches did not load. Reload the page to try again.</Notice>

  return (
    <div className="space-y-5">
      {failed && <Notice tone="error">{failed}</Notice>}
      {data.watches.length === 0 ? <p className="text-sm text-muted-foreground">No repo is watched for this project.</p> : (
        <ul className="grid gap-3 lg:grid-cols-2">
          {data.watches.map((w) => <WatchRow key={w.repo} w={w} project={project} pname={pname} busy={busy}
            canResume={liveOnly(projects).some((p) => p.slug === project)}
            onRemove={() => act('github_watch_remove', { repo: w.repo }, `Stopped watching ${w.repo}`, 'The watch was not removed. Try again.')}
            onSet={(args, ok) => act('github_watch_add', { repo: w.repo, ...args }, ok, 'The watch was not changed. Try again.')} />)}
        </ul>
      )}
      <AddWatch busy={busy} others={liveOnly(projects).filter((p) => p.slug !== project).map((p) => ({ slug: p.slug, name: p.name }))}
        onAdd={(repo, tell, cardsIn) => act('github_watch_add', { repo, project, tell: tell || null, cards_in: cardsIn.length ? cardsIn : null },
          `Watching ${repo}`, 'The watch was not added. Check the repo name, or name the session it tells, and try again.')} />
    </div>
  )
}

/** The muted logins (board-wide, #6853): on the Projects list, since a change here reaches every project. */
export function MutedLogins() {
  const qc = useQueryClient()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['github-watches', ''],
    queryFn: () => rpc<{ watches: Watch[]; muted: string[] }>('github_watches', {}),
  })
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function mute(login: string, on: boolean) {
    setBusy(true); setFailed(null)
    try {
      await rpc('github_mute', { login, mute: on })
      await qc.invalidateQueries({ queryKey: ['github-watches'] })
      toast.success(on ? `Muted ${login}` : `Unmuted ${login}`)
      return true
    } catch (e) {
      console.error('github_mute failed', e)
      setFailed(saveError(e, on ? 'That login was not muted. Try again.' : 'That login was not unmuted. Try again.').text)
      return false
    } finally { setBusy(false) }
  }
  if (isError) console.error('GitHub muted logins did not load', error)
  if (isLoading) return <p className="text-sm text-muted-foreground">Loading the muted logins…</p>
  if (!data) return <Notice tone="error">The muted logins did not load. Reload the page to try again.</Notice>
  return (
    <div>
      {failed && <Notice tone="error">{failed}</Notice>}
      <Muted muted={data.muted} busy={busy} onMute={mute} />
    </div>
  )
}

function WatchRow({ w, project, pname, busy, canResume, onRemove, onSet }: {
  w: Watch; project: string; pname: (s: string | null) => string; busy: boolean; canResume: boolean; onRemove: () => void
  onSet: (args: Record<string, unknown>, ok: string) => Promise<boolean>
}) {
  const [sure, setSure] = useState(false)
  const leads = useLeads()
  // #6855: who hears about it, picked from the live sessions; a picked one that is gone stays listed, marked
  const live = (useSessions().data ?? []).filter((s) => s.live).map((s) => s.actor).sort()
  const [notify, setNotify] = useState<string[]>(w.notify ?? [])
  const [watcher, setWatcher] = useState(w.watcher ?? '')
  const names = [...new Set([...live, ...(w.notify ?? []), ...(w.watcher ? [w.watcher] : [])])]
  const label = (a: string) => `${actorLabel(a, leads)}${live.includes(a) ? '' : ' (gone)'}`
  const changed = watcher !== (w.watcher ?? '') || [...notify].sort().join() !== [...(w.notify ?? [])].sort().join()
  const also = (w.card_projects ?? []).filter((p) => p !== w.project)
  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-lg border bg-card p-3 text-sm">
      <div className="flex items-center gap-2">
        <span className="min-w-0 truncate font-mono text-xs font-medium">{w.repo}</span>
        {sure ? (
          <span className="ml-auto flex items-center gap-1">
            <Button variant="destructive" size="xs" disabled={busy} onClick={onRemove}>Stop watching</Button>
            <Button variant="ghost" size="xs" onClick={() => setSure(false)}>Keep</Button>
          </span>
        ) : <Button variant="ghost" size="icon-xs" className="ml-auto" aria-label={`Stop watching ${w.repo}`} onClick={() => setSure(true)}><X /></Button>}
      </div>
      <div className="text-muted-foreground">
        Its pull requests become cards in {w.project === project ? 'this project' : pname(w.project)}
        {also.length > 0 && `, and may note cards in ${also.map(pname).join(', ')}`}.
      </div>
      {w.project !== project && <div className="text-[13px] text-muted-foreground">It logs on this project's cards, so it is listed here too.</div>}
      <div className="text-muted-foreground">{w.watcher ? 'Its summary goes to the watcher; ' : ''}Tells <span className="text-foreground" title={(w.watcher ?? w.to) ?? undefined}>{w.watcher ? actorLabel(w.watcher, leads) : w.to ? actorLabel(w.to, leads) : 'nobody yet'}</span>
        {w.since && <> · watching since {new Date(w.since).toLocaleDateString([], { day: 'numeric', month: 'short' })}</>}
      </div>
      <div className="text-[13px]">
        {w.paused ? <span className="text-destructive">Paused: {w.paused}. Add it again from a live project's GitHub settings to resume; it catches up from {w.since ? new Date(w.since).toLocaleDateString([], { day: 'numeric', month: 'short' }) : 'where it stopped'}{canResume ? ', or resume here from now' : ''}.</span>
          : w.last_error ? <span className="text-destructive">The last check had a problem; the board keeps trying.</span>
          : w.last_ok ? <span className="text-muted-foreground">Last checked {ago(w.last_ok)}.</span>
            : <span className="text-muted-foreground">Not checked yet.</span>}
      </div>
      {/* only from a live project: on a paused one's page it would reset the checkpoint and stay paused */}
      {w.paused && canResume && (
        <div><Button variant="outline" size="xs" disabled={busy}
          onClick={() => onSet({ project, from_now: true }, `${w.repo} resumes here from now`)}>Resume here from now, skipping the backlog</Button></div>
      )}
      <fieldset className="space-y-1.5 border-t pt-2">
        <legend className="sr-only">Who hears about it</legend>
        <label className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          Watcher (gets every update; no card per pull request)
          <NativeSelect label={`Watcher session for ${w.repo}`} value={watcher} onChange={setWatcher} className="h-7 w-56 text-xs">
            <option value="">None: the lead gets the summary</option>
            {names.map((a) => <option key={a} value={a}>{label(a)}</option>)}
          </NativeSelect>
        </label>
        <div className="text-[13px] text-muted-foreground">Notify of change requests, failed checks, merges and closes on a card's pull request:</div>
        <div className="flex max-h-32 flex-wrap gap-x-3 gap-y-1 overflow-y-auto text-[13px]">
          {names.length === 0 && <span className="text-muted-foreground">No live session.</span>}
          {names.map((a) => (
            <label key={a} className="flex items-center gap-1.5">
              <input type="checkbox" className="size-4" checked={notify.includes(a)}
                onChange={(e) => setNotify(e.target.checked ? [...notify, a] : notify.filter((x) => x !== a))} />
              {label(a)}
            </label>
          ))}
        </div>
        <p className="text-[13px] text-muted-foreground">A card's assignee hears about the same, and the lead of a card in progress, blocked or in review hears about any activity.</p>
        {changed && <Button variant="outline" size="xs" disabled={busy}
          onClick={() => onSet({ notify, watcher }, `Saved who hears about ${w.repo}`)}>Save</Button>}
      </fieldset>
    </li>
  )
}

function AddWatch({ others, busy, onAdd }: {
  others: { slug: string; name: string }[]; busy: boolean
  onAdd: (repo: string, tell: string, cardsIn: string[]) => Promise<boolean>
}) {
  const [repo, setRepo] = useState('')
  const [tell, setTell] = useState('')
  const [cardsIn, setCardsIn] = useState<string[]>([])
  const ok = RX.repo.test(repo) && !repo.split('/').some((p) => p.startsWith('.'))
  return (
    <div className="space-y-2 rounded-lg border border-dashed p-3">
      <h3 className="text-sm font-medium">Watch a repo for this project</h3>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Repo to watch, as owner/name" placeholder="owner/name, like acme/widgets" value={repo} spellCheck={false}
          onChange={(e) => setRepo(e.target.value.trim())} className="h-8 w-60 font-mono text-xs" />
        <Input aria-label="Session it tells (empty: the project's lead)" placeholder="tells: the lead" value={tell} spellCheck={false}
          onChange={(e) => setTell(e.target.value.trim())} className="h-8 w-48 font-mono text-xs" />
        <Button variant="outline" size="sm" disabled={!ok || busy} onClick={async () => { if (await onAdd(repo, tell, cardsIn)) { setRepo(''); setTell(''); setCardsIn([]) } }}>
          <Plus /> Watch
        </Button>
      </div>
      {repo && !ok && <p className="text-[13px] text-destructive">Give the repo as owner/name, like acme/widgets.</p>}
      {others.length > 0 && (
        <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <legend className="mb-1 text-xs text-muted-foreground">Its pull requests may also note cards in</legend>
          {others.map((p) => (
            <label key={p.slug} className="flex items-center gap-1.5">
              <input type="checkbox" className="size-4" checked={cardsIn.includes(p.slug)}
                onChange={(e) => setCardsIn(e.target.checked ? [...cardsIn, p.slug] : cardsIn.filter((x) => x !== p.slug))} />
              {p.name}
            </label>
          ))}
        </fieldset>
      )}
      <p className="text-[13px] text-muted-foreground">A watch starts now: older pull requests are not brought in. Adding a repo that is already watched changes only what you fill in: its next pull requests come to this project, and the cards it already made stay where they are.</p>
    </div>
  )
}

function Muted({ muted, busy, onMute }: { muted: string[]; busy: boolean; onMute: (login: string, mute: boolean) => Promise<boolean> }) {
  const [login, setLogin] = useState('')
  const ok = RX.login.test(login) && !muted.includes(login)
  return (
    <div className="space-y-2">
      <p className="max-w-[80ch] text-[13px] text-muted-foreground">Pull requests, comments and reviews from these logins don't reach the board (failed checks still do). Mute the logins your own agents post as.</p>
      <div className="flex flex-wrap gap-2">
        {muted.length === 0 && <span className="text-sm text-muted-foreground">Nobody is muted.</span>}
        {muted.map((m) => (
          <span key={m} className="inline-flex items-center gap-1 rounded-md border bg-card py-0.5 pr-0.5 pl-2 font-mono text-xs">
            {m}
            <Button variant="ghost" size="icon-xs" aria-label={`Unmute ${m}`} disabled={busy} onClick={() => onMute(m, false)}><X /></Button>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="GitHub login to mute" placeholder="login" value={login} spellCheck={false}
          onChange={(e) => setLogin(e.target.value.trim().toLowerCase())} className="h-8 w-48 font-mono text-xs" />
        <Button variant="outline" size="sm" disabled={!ok || busy} onClick={async () => { if (await onMute(login, true)) setLogin('') }}>Mute</Button>
      </div>
    </div>
  )
}
