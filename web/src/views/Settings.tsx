import { useEffect, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { rpc, useProjects } from '@/lib/api'
import { href, type Route } from '@/lib/route'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ProjectDot } from '@/components/Chips'
import { ProjectsList } from '@/components/projects/ProjectsList'
import { StatePill } from '@/components/projects/StatePill'
import {
  checkSquad, squadRoles, diffSquads, isMulti, plural, saveError, seatCount, setSupervise, toDocument, type Squad, type SquadPage,
} from '@/lib/squad'
import { NativeSelect, Notice, Section } from '@/components/settings/bits'
import { SquadTable } from '@/components/settings/SquadTable'
import { useSquadOptions } from '@/components/settings/RoleLibrary'
import { Areas, Machines, Repos } from '@/components/settings/Machines'
import { SquadHistory } from '@/components/settings/SquadHistory'
import { ProjectRoleText } from '@/components/settings/ProjectRoleText'
import { GitHub } from '@/components/settings/GitHub'
import { Supervisor as SupervisorRules } from '@/components/settings/Supervisor'

/** Project settings (#4332, redesigned #6853): one project's squad, switches, reminders, role text and GitHub watches.
 *  With no project chosen: the Projects list (#4559), where Ahmed enables, disables and archives them.
 *  Owner only: App.tsx keeps other admins out, and the server refuses their writes. */
export function Settings({ route }: { route: Route }) {
  if (!route.project) return <ProjectsList />
  return <ProjectSettings key={route.project} project={route.project} />
}

const useSquadPage = (project: string) =>
  useQuery({ queryKey: ['squad-page', project], refetchInterval: 30_000, queryFn: () => rpc<SquadPage>('squad_page', { project }) })

type Tab = 'squad' | 'switches' | 'supervisor' | 'role-text' | 'github' | 'history'
const TABS: readonly [Tab, string][] = [['squad', 'Squad'], ['switches', 'Switches'], ['supervisor', 'Supervisor'], ['role-text', 'Role text'], ['github', 'GitHub'], ['history', 'History']]

/** #6853 (Q4100): the project's name and state, a strip that says how it runs, then tabs. The open tab is page state,
 *  never the route (the router owns the hash, and the component is keyed on the project only), so switching tabs keeps
 *  an unsaved squad; its save bar sits under every tab while there are changes. */
function ProjectSettings({ project }: { project: string }) {
  const qc = useQueryClient()
  const page = useSquadPage(project)
  const options = useSquadOptions()
  const { data: projects = [] } = useProjects()
  const proj = projects.find((p) => p.slug === project)
  const name = proj?.name ?? project
  // the unsaved squad and the version it was taken from; a refetch never overwrites it
  const [draft, setDraft] = useState<{ base: number; squad: Squad } | null>(null)
  const [saveState, setSaveState] = useState<{ kind: 'stale' | 'owner' | 'other'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  // #6857: a link may name the tab to open first (Sessions links to the Supervisor tab); read once, the route never owns it
  const [tab, setTab] = useState<Tab>(() => TABS.find(([id]) => id === new URLSearchParams(location.hash.split('?')[1]).get('tab'))?.[0] ?? 'squad')

  if (page.isError) console.error('settings did not load', page.error)
  if (options.isError) console.error('settings options did not load', options.error)
  const data = page.data, opts = options.data
  const header = (
    <header className="mb-5">
      <a href={href({ view: 'settings' })} className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">← Projects</a>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="flex min-w-0 items-center gap-2 text-[28px] leading-tight font-semibold tracking-[-0.015em]">
          <ProjectDot slug={project} className="size-3" /> <span className="truncate">{name}</span>
        </h1>
        {proj && <StatePill state={proj.state} />}
        <Button variant="outline" size="sm" className="ml-auto" asChild><a href={href({ view: 'board', project })}>Open board</a></Button>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">Settings: how this project runs.</p>
    </header>
  )
  if (page.isLoading || options.isLoading) return <div>{header}<p className="text-sm text-muted-foreground">Loading the settings…</p></div>
  if (!data || !opts) return <div>{header}<Notice tone="error">The settings did not load. Reload the page to try again.</Notice></div>

  const squad = draft?.squad ?? data.squad
  const edit = (f: (s: Squad) => Squad) => {
    setSaveState(null)
    setDraft((d) => ({ base: d?.base ?? data.version, squad: f(d?.squad ?? data.squad!) }))
  }
  const dirty = !!draft && JSON.stringify(toDocument(draft.squad)) !== JSON.stringify(data.squad)
  const movedOn = dirty && draft.base !== data.version // saved elsewhere while this was being edited
  const problems = squad ? checkSquad(squad, project, opts) : []
  const at = (where: string) => problems.filter((p) => p.where === where).map((p) => p.text)
  const changes = dirty && draft ? diffSquads(data.squad, draft.squad) : []
  const supervised = !!squad?.supervise // as it will be once saved: the save bar's sentence
  const supervisedNow = data.supervise // as saved: what running seats do now
  const reload = () => { setDraft(null); setSaveState(null); void qc.invalidateQueries({ queryKey: ['squad-page', project] }) }

  async function save() {
    if (!draft || problems.length) return
    setBusy(true); setSaveState(null)
    try {
      const r = await rpc<Squad & { version: number; changed: boolean }>('squad_set', { project, squad: toDocument(draft.squad), base: draft.base, with_version: true })
      setDraft(null)
      await qc.invalidateQueries({ queryKey: ['squad-page', project] })
      await qc.invalidateQueries({ queryKey: ['projects'] }) // the list's Supervisor column
      toast.success(r.changed ? `Squad saved (version ${r.version})` : 'Nothing changed: the squad is already this')
    } catch (e) {
      console.error('squad save failed', e)
      setSaveState(saveError(e, 'The squad was not saved. Nothing changed; check the squad and try again.'))
    } finally { setBusy(false) }
  }

  const macSeats = squad ? squadRoles(squad).reduce((n, r) => n + (squad.machines[squad.roles[r]?.machine ?? '']?.herdr === 'macbook' ? seatCount(squad, r) : 0), 0) : 0
  const staleText = saveState?.kind === 'stale' ? saveState.text
    : movedOn ? `Someone saved this squad while you were editing (it is now version ${data.version}, your copy is version ${draft!.base}).` : null
  const running = data.seats.filter((s) => s.role).length
  const wanted = data.squad ? squadRoles(data.squad).reduce((n, r) => n + seatCount(data.squad!, r), 0) : 0
  const badTabs = new Set<Tab>(problems.length ? ['squad'] : [])

  return (
    <div>
      {header}
      <dl className="mb-6 grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5">
        <Stat label="Seats" value={data.squad ? `${running} of ${wanted} live` : `${running} live`} />
        <Stat label="Pipeline" value={data.pipeline ? 'On' : 'Off'} />
        <Stat label="Supervisor" value={data.supervise ? 'On' : 'Off'} />
        <Stat label="Automatic backup" value={data.auto_backup ? 'On' : 'Off'} />
        <Stat label="For you" value={proj?.question_count ? plural(proj.question_count, 'question') : 'Nothing'} warn={!!proj?.question_count} />
      </dl>
      <div role="tablist" aria-label="Settings" className="flex flex-wrap gap-1">
        {TABS.map(([id, l]) => (
          <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls={tab === id ? `panel-${id}` : undefined} onClick={() => setTab(id)}
            className={cn('-mb-px border-b-2 px-3 py-2 text-sm', tab === id ? 'border-foreground font-medium' : 'border-transparent text-muted-foreground hover:text-foreground')}>
            {l}{id === 'squad' && dirty && <><span aria-hidden className="ml-1 text-lamp-ink dark:text-lamp">●</span><span className="sr-only"> (unsaved changes)</span></>}
            {badTabs.has(id) && <span className="sr-only"> (has a problem)</span>}
          </button>
        ))}
      </div>
      {staleText && (
        <Notice action={<Button size="sm" variant="outline" onClick={reload}>Reload</Button>}>
          {staleText} Reload to get the newest one, then make your change again.
        </Notice>
      )}
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="space-y-8">
        {tab === 'squad' && (
          <Section id="squad" title="Squad" who="owner"
            intro="Who works on this project, on which machine, with which agent and model. Open a role to change it. The lead can still change it from the command line."
            aside={<span className="text-xs text-muted-foreground tabular-nums">version {data.version}</span>}>
            {!squad ? (
              <p className="text-sm text-muted-foreground">This project has no squad yet. The lead sets up the first one from the command line; after that you change it here.</p>
            ) : (
              <div className="space-y-5">
                <Supervisor page={data} squad={squad} edit={edit} />
                {macSeats > 0 && (
                  <p className="text-sm text-muted-foreground">MacBook: {macSeats} of {opts.limits.macbook_seats} seats in this squad (other projects' running seats count too).</p>
                )}
                <SquadTable squad={squad} options={opts} seats={data.seats} supervised={supervisedNow} problemsFor={(r) => at(`role:${r}`)} edit={edit} />
                <Fold title={`Areas (${(squad.areas ?? []).length})`} open={at('areas').length > 0}>
                  <Areas squad={squad} ownerModel={opts.default_models.owner ?? 'sonnet'} problems={at('areas')} edit={edit} />
                </Fold>
                <Fold title={`Machines and folders (${Object.keys(squad.machines).length})`} open={at('machines').length > 0}>
                  <Machines squad={squad} options={opts} problems={at('machines')} edit={edit} />
                </Fold>
                <Fold title={isMulti(squad) ? `Repos (${Object.keys(squad.repos ?? {}).length})` : 'Repo'} open={at('repos').length > 0}>
                  <Repos squad={squad} problems={at('repos')} edit={edit} />
                </Fold>
                {squad.protected && squad.protected.length > 0 && (
                  <p className="text-sm text-muted-foreground">Protected branches: {squad.protected.join(', ')} (changed from the command line, not here).</p>
                )}
              </div>
            )}
          </Section>
        )}
        {/* #6875: kept mounted and hidden, so a typed tags list or WIP limit survives a switch to another tab */}
        <div hidden={tab !== 'switches'}><Switches project={project} page={data} /></div>
        {tab === 'supervisor' && <SupervisorRules project={project} on={!!data.supervise} />}
        {tab === 'role-text' && (
          <Section id="role-text" title="Role text" who="owner"
            intro="What each role is told when its seat starts: this project's own rules and who its seats ask first. Seats already running read a change the next time they read their role.">
            <ProjectRoleText project={project} name={name} />
            <p className="mt-4 text-sm text-muted-foreground">
              The texts every project shares are on the <a href={href({ view: 'roles' })} className="underline underline-offset-4">Roles</a> page.
            </p>
          </Section>
        )}
        {tab === 'github' && (
          <Section id="github" title="GitHub watches" who="owner"
            intro={<>Repos whose pull requests come to this project as cards. The muted logins are on <a href={href({ view: 'settings' })} className="underline underline-offset-4">Projects</a>, under Board-wide.</>}>
            <GitHub project={project} />
          </Section>
        )}
        {tab === 'history' && (
          <Section id="history" title="Squad history" who="owner" intro="The last 20 saves of the squad, newest first.">
            <SquadHistory history={data.history} />
          </Section>
        )}
      </div>
      {squad && (dirty || saveState) && (
        <div className="sticky bottom-3 z-10 mt-6 rounded-lg border bg-popover p-3 shadow-lg">
          {changes.length > 0 && (
            <>
              <div className="mb-1 text-sm font-medium">What will change in the squad</div>
              <ul className="mb-2 max-h-40 space-y-0.5 overflow-auto text-[13px] text-pretty">{changes.map((c, i) => <li key={i}>{c}</li>)}</ul>
            </>
          )}
          {at('squad').length > 0 && <ul className="mb-2 space-y-0.5 text-[13px] text-destructive">{at('squad').map((t, i) => <li key={i}>{t}</li>)}</ul>}
          {problems.length > 0 && <p className="mb-2 text-[13px] text-destructive">Fix {plural(problems.length, 'thing')} marked on the Squad tab before saving.</p>}
          {saveState && saveState.kind !== 'stale' && <p className="mb-2 text-[13px] text-destructive" role="alert">{saveState.text}</p>}
          <p className="mb-2 text-[13px] text-muted-foreground">
            {supervised ? `Seats start and close on the next supervisor round; idle seats on an old agent, model or effort restart on the new one.`
              : 'The supervisor is not acting on this project, so running seats keep their setting until they next start.'}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => { setDraft(null); setSaveState(null) }}>Discard changes</Button>
            <Button disabled={!dirty || problems.length > 0 || busy || !!staleText} onClick={save}>{busy ? 'Saving…' : 'Save the squad'}</Button>
          </div>
        </div>
      )}
    </div>
  )
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="bg-card px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn('text-sm font-medium tabular-nums', warn && 'text-lamp-ink dark:text-lamp')}>{value}</dd>
    </div>
  )
}

/** A folded part of the squad; it opens by itself while it has a problem the save would refuse. */
function Fold({ title, open, children }: { title: string; open: boolean; children: ReactNode }) {
  // opened by a problem, never closed by its fix: the fold stays where the user is typing
  const [shown, setShown] = useState(open)
  useEffect(() => { if (open) setShown(true) }, [open])
  return (
    <details className="rounded-lg border" open={shown} onToggle={(e) => setShown(e.currentTarget.open)}>
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{title}</summary>
      <div className="border-t p-3">{children}</div>
    </details>
  )
}

const pill = (owner: boolean) => (
  <span className={cn('rounded-full px-2 py-0.5 text-xs', owner ? 'bg-lamp-soft text-lamp-ink' : 'bg-raised text-muted-foreground')}>
    {owner ? 'Only Ahmed changes this' : 'Any admin'}
  </span>
)

/** One switch: its name, who may change it, its control, one line of what it does, and the rest under More. */
function SwitchRow({ title, owner, control, line, more, children }: {
  title: string; owner: boolean; control: ReactNode; line: ReactNode; more?: ReactNode; children?: ReactNode
}) {
  return (
    <div className="rounded-lg border bg-card p-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="font-medium">{title}</span> {pill(owner)}
        <span className="ml-auto flex items-center gap-2">{control}</span>
      </div>
      <p className="mt-1 text-muted-foreground text-pretty">{line}</p>
      {children}
      {more && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">More</summary>
          <p className="mt-1 max-w-[80ch] text-[13px] text-muted-foreground text-pretty">{more}</p>
        </details>
      )}
    </div>
  )
}

/** The supervisor switch, on the Squad tab: it is part of the squad, so it is Ahmed's and saved with the squad. */
function Supervisor({ page, squad, edit }: { page: SquadPage; squad: Squad; edit: (f: (s: Squad) => Squad) => void }) {
  return (
    <SwitchRow title="Supervisor" owner
      control={<input type="checkbox" className="size-4" aria-label="Supervisor" checked={!!squad.supervise}
        onChange={(e) => { const on = e.target.checked; edit((s) => setSupervise(s, on, page.squad)) }} />}
      line={<>
        Restores down seats that hold cards and restarts idle seats on an old setting.
        {!!squad.supervise !== page.supervise && ' Changed here: press Save the squad to keep it.'}
      </>}
      more={<>
        It also starts seats for waiting cards and closes idle ones; with the pipeline off, every free Next card is work for a builder. Its rules and what it did are on the Supervisor tab.
        {' '}One supervisor serves every project, so starting it acts on: {page.acts_on?.map((a) => (a.winding_down ? `${a.project} (winding down)` : a.project)).join(', ') || 'no project yet'}.
      </>} />
  )
}

// #6644: the levels of cb.project_close_on_merge
const LEVELS = { off: 'Off', p2: 'P2 and P3 only', all: 'Every priority' } as const

/** The pipeline switch and the reminders stay open to any admin (reminders also on Board and Backlog); automatic backup
 *  and close on merge are Ahmed's. The supervisor switch is part of the squad: on the Squad tab. */
function Switches({ project, page }: { project: string; page: SquadPage }) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [wip, setWip] = useState(page.wip_limit === null || page.wip_limit === undefined ? '' : String(page.wip_limit)) // #6650
  const wipValue = wip.trim() === '' ? null : Number(wip)
  const [tags, setTags] = useState((page.close_on_merge_tags ?? []).join(', ')) // #6644
  // as cb.norm_tag stores them (trimmed, lower case, blanks to one dash, once each), so Save wakes only on a real change;
  // both sides sorted here, not by the database's collation
  const tagList = [...new Set(tags.split(',').map((t) => t.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))].sort()
  const tagsSame = tagList.join(',') === [...(page.close_on_merge_tags ?? [])].sort().join(',')
  const r = page.reminders
  async function run(fn: string, args: Record<string, unknown>, ok: (n: unknown) => string, plain: string) {
    setBusy(true)
    try {
      const n = await rpc(fn, { project, ...args })
      await qc.invalidateQueries({ queryKey: ['squad-page', project] })
      await qc.invalidateQueries({ queryKey: ['projects'] })
      toast.success(ok(n))
    } catch (e) {
      console.error(`${fn} failed`, e)
      toast.error(saveError(e, plain).text)
    } finally { setBusy(false) }
  }
  return (
    <Section id="switches" title="Switches and reminders" who="any"
      intro="Other admins can also change the pipeline switch and the reminders, from the command line (reminders also on Board and Backlog); this page is only yours. The supervisor switch is on the Squad tab: it is saved with the squad.">
      <div className="space-y-3">
        <SwitchRow title="Squad pipeline" owner={false}
          control={<input type="checkbox" className="size-4" aria-label="Squad pipeline" checked={page.pipeline} disabled={busy}
            onChange={(e) => run('project_pipeline', { enabled: e.target.checked }, () => (e.target.checked ? 'Squad pipeline on' : 'Squad pipeline off'), 'The pipeline switch did not change. Try again.')} />}
          line="Cards go design, your approval, build, review, merge and check." />
        <SwitchRow title="Group job finishes" owner
          control={<input type="checkbox" className="size-4" aria-label="Group job finishes" checked={page.group_job_finishes ?? false} disabled={busy}
            onChange={(e) => run('project_finish_notices', { enabled: e.target.checked }, () => 'Job finish notices updated', 'Job finish notices could not be updated.')} />}
          line="Send problems immediately and a total when the requester's last job in this project ends." />
        <SwitchRow title="Automatic backup" owner
          control={<input type="checkbox" className="size-4" aria-label="Automatic backup" checked={page.auto_backup} disabled={busy}
            onChange={(e) => run('project_auto_backup', { enabled: e.target.checked }, () => (e.target.checked ? 'Automatic backup on' : 'Automatic backup off'), 'The automatic backup switch did not change. Try again.')} />}
          line="A seat stopped by its model's quota restarts on the next backup its squad names. This can send the project's code to that backup's provider."
          more="Stopped means seen at two checks in a row. It needs the supervisor on, and works with the pipeline on or off. The lead is never switched, and nothing switches a seat back. Turning this off ends every backup in use." />
        <SwitchRow title="Close cards on merge" owner
          control={
            <NativeSelect label="Close cards on merge" value={page.close_on_merge ?? 'p2'} disabled={busy}
              onChange={(v) => run('project_close_on_merge', { level: v }, () => `Close on merge: ${LEVELS[v as keyof typeof LEVELS] ?? v}`, 'The close on merge level did not change. Try again.')}>
              {Object.entries(LEVELS).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
            </NativeSelect>}
          line="When a watched repo's PR merges, the cards it is the work of close."
          more={<>
            Its branch names the card (fix/123-...), or its description has a line that is only Fixes #123 or Closes #123.
            At P2 and P3 only, a P0 or P1 card stays open for its dev proof and a cb done by hand. A card only mentioned elsewhere stays open, and so does one another open PR still names, or one staged in the pipeline.
          </>}>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="basis-full text-[13px] text-muted-foreground">
              Tags that pass the priority gate: a P0 or P1 card with one of these closes at P2 and P3 only too (test-only or main-red fixes need no dev proof). Comma separated; empty for none.
            </span>
            <input aria-label="Tags that pass the priority gate" value={tags} disabled={busy} onChange={(e) => setTags(e.target.value)}
              placeholder="tests-only, main-red" className="h-8 min-w-0 flex-1 rounded-md border border-input bg-card px-2 text-sm" />
            <Button variant="outline" size="sm" disabled={busy || tagsSame}
              onClick={() => run('project_close_on_merge', { level: page.close_on_merge ?? 'p2', tags: tagList }, () => (tagList.length ? `Tags that pass: ${tagList.join(', ')}` : 'No tags pass the priority gate'), 'The tags did not change. Try again.')}>
              Save tags
            </Button>
          </div>
        </SwitchRow>
        <SwitchRow title="WIP limit" owner
          control={<>
            <input type="number" min={0} aria-label="WIP limit" value={wip} disabled={busy} onChange={(e) => setWip(e.target.value)}
              className="h-8 w-20 rounded-md border border-input bg-card px-2 text-sm" />
            <Button variant="outline" size="sm" disabled={busy || wipValue === (page.wip_limit ?? null) || (wipValue !== null && !(Number.isInteger(wipValue) && wipValue >= 0))}
              onClick={() => run('project_wip_set', { wip_limit: wipValue }, (n) => (n === null ? 'WIP limit off' : `WIP limit ${n}`), 'The WIP limit did not change. Try again.')}>
              Save
            </Button>
          </>}
          line={`Review now: ${page.review_count ?? 0}${page.wip_limit != null ? ` of ${page.wip_limit}` : ', no limit'}. While more cards wait in review than the limit, seats get no new P2/P3 work; P0/P1 still come.`}
          more="Empty means no limit. The project's lead can also set it (cb wip)." />
        <SwitchRow title="Reminders" owner={false}
          control={<>
            <Button variant="outline" size="sm" disabled={busy || r.open === 0 || r.on === r.open}
              onClick={() => run('task_ping_bulk', { enabled: true }, (n) => `Reminders on for ${plural(Number(n), 'more card')}`, 'The reminders did not change. Try again.')}>Remind on all open</Button>
            <Button variant="outline" size="sm" disabled={busy || r.on === 0}
              onClick={() => run('task_ping_bulk', { enabled: false }, (n) => `Reminders off for ${plural(Number(n), 'card')}`, 'The reminders did not change. Try again.')}>Stop all</Button>
          </>}
          line={`${plural(r.open, 'open card')} · ${r.on} with a reminder to chase it when it stops moving.`} />
      </div>
    </Section>
  )
}
