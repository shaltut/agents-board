import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { rpc } from '@/lib/api'
import { saveError } from '@/lib/squad'
import { RULES, ageWords, minutesProblem, plannedLine, whyLines, type Rule, type Rules, type ViewPage } from '@/lib/supervisor'
import { Button } from '@/components/ui/button'
import { Notice, Section, fieldClass } from '@/components/settings/bits'

/** #6857: the supervisor's rules for this project, editable by Ahmed, and what it did and did not do at its last tick, and
 *  why. The view is written once a tick (about a minute) and has no live trigger, so it is polled. */
export function Supervisor({ project, on }: { project: string; on: boolean }) {
  const rules = useQuery({ queryKey: ['supervisor-rules', project], queryFn: () => rpc<Rules>('supervisor_rules_of', { project }) })
  const view = useQuery({ queryKey: ['supervisor-view', project], refetchInterval: 30_000, queryFn: () => rpc<ViewPage>('supervisor_view_of', { project }) })
  if (rules.isError) console.error('supervisor rules did not load', rules.error)
  if (view.isError) console.error('supervisor view did not load', view.error)
  return (
    <Section id="supervisor" title="Supervisor" who="owner"
      intro="What the supervisor does for this project and when, and what it did at its last check. The rules apply at its next check, about a minute later. The board's own timers (nudge, free, PR grace, architect) apply at once.">
      {!on && <Notice tone="warn">The supervisor switch above is off for this project: these rules wait until it is on.</Notice>}
      <div className="grid gap-6 lg:grid-cols-2">
        <div>
          <h3 className="mb-2 text-sm font-semibold">Rules</h3>
          {rules.isLoading ? <p className="text-sm text-muted-foreground">Loading the rules…</p>
            : !rules.data ? <Notice tone="error">The rules did not load. Reload the page to try again.</Notice>
            : <ul className="space-y-2">{RULES.filter((r) => rules.data![r.key]).map((r) => (
                <RuleRow key={r.key} project={project} k={r.key} label={r.label} help={r.help} by={r.by} rule={rules.data![r.key]!} />))}</ul>}
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold">Last check</h3>
          {view.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p>
            : !view.data ? <Notice tone="error">What the supervisor did did not load. Reload the page to try again.</Notice>
            : <LastCheck page={view.data} />}
        </div>
      </div>
    </Section>
  )
}

function RuleRow({ project, k, label, help, by, rule }: { project: string; k: string; label: string; help: string; by: string; rule: Rule }) {
  const qc = useQueryClient()
  const [text, setText] = useState<string | null>(null) // null: as saved
  const [busy, setBusy] = useState(false)
  const flag = typeof rule.default === 'boolean'
  async function save(value: boolean | number | null) {
    setBusy(true)
    try {
      // as text: server/rpc.ts passes a bare boolean as bool, which the jsonb parameter does not take; the SQL reads the text
      await rpc('supervisor_rule_set', { project, rule: k, value: value === null ? null : String(value) })
      await qc.invalidateQueries({ queryKey: ['supervisor-rules', project] })
      setText(null)
      toast.success(value === null ? `${label}: back to ${show(rule.default)}` : `${label}: ${show(value)}`)
    } catch (e) {
      console.error('supervisor_rule_set failed', e)
      toast.error(saveError(e, 'The rule did not change. Try again.').text)
    } finally { setBusy(false) }
  }
  const problem = text === null ? null : minutesProblem(rule, text)
  return (
    <li className="rounded-lg border bg-card p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {flag
          ? <label className="flex min-w-0 flex-1 items-start gap-3">
              <input type="checkbox" className="mt-0.5 size-4" checked={rule.value === true} disabled={busy} onChange={(e) => save(e.target.checked)} />
              <span className="font-medium">{label}</span>
            </label>
          : <>
              <label htmlFor={`rule-${k}`} className="min-w-0 flex-1 font-medium">{label}</label>
              <input id={`rule-${k}`} inputMode="numeric" className={`${fieldClass} w-20 text-right tabular-nums`} disabled={busy}
                value={text ?? String(rule.value)} onChange={(e) => setText(e.target.value)}
                aria-invalid={!!problem} aria-describedby={problem ? `rule-${k}-problem` : undefined} />
              <span className="text-muted-foreground">min</span>
              <Button variant="outline" size="sm" disabled={busy || text === null || !!problem || Number(text) === rule.value}
                onClick={() => save(Number(text))}>Save</Button>
            </>}
        {rule.set && <Button variant="ghost" size="sm" disabled={busy} onClick={() => save(null)}>Default ({show(rule.default)})</Button>}
      </div>
      {problem && <p id={`rule-${k}-problem`} className="mt-1 text-[13px] text-destructive" role="alert">{problem}</p>}
      <p className="mt-1 text-muted-foreground">
        {help} {by === 'board' && 'The board applies this, not the supervisor.'}
        {rule.set && rule.by && <> Set by {rule.by}.</>}
      </p>
    </li>
  )
}

const show = (v: boolean | number) => (typeof v === 'boolean' ? (v ? 'on' : 'off') : `${v} min`)

function LastCheck({ page }: { page: ViewPage }) {
  if (!page.view) return <p className="text-sm text-muted-foreground">
    {page.supervisor ? 'The supervisor has not checked this project yet.' : 'The supervisor is not running, and has not checked this project yet.'}</p>
  const v = page.view, held = whyLines(v)
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">
        Checked {ageWords(page.at)}.
        {page.stale && <span className="text-destructive"> {page.supervisor ? 'That is old: the supervisor has not checked it since.' : 'The supervisor is not running.'}</span>}
        {v.paused && <span className="font-medium text-foreground"> Paused: it did none of this.</span>}
      </p>
      {v.groups.length > 0 && (
        <table className="w-full text-left tabular-nums">
          <caption className="sr-only">Seats per role</caption>
          <thead className="text-muted-foreground"><tr><th className="font-normal">Role</th><th className="font-normal">Waiting</th><th className="font-normal">Up</th><th className="font-normal">Idle</th><th className="font-normal">Seats</th></tr></thead>
          <tbody>{v.groups.map((g) => (
            <tr key={`${g.role}/${g.area ?? g.repo}`}><td>{g.role}{g.area ? ` (${g.area})` : g.repo !== 'main' ? ` (${g.repo})` : ''}</td><td>{g.waiting}</td><td>{g.live}</td><td>{g.idle}</td><td>{g.seats}</td></tr>))}
          </tbody>
        </table>
      )}
      <div>
        <h4 className="font-medium">Did</h4>
        {v.planned.length ? <ul className="list-disc pl-5">{v.planned.map((p) => <li key={p}>{plannedLine(p, v.paused)}</li>)}</ul>
          : <p className="text-muted-foreground">Nothing.</p>}
      </div>
      {held.map((h) => (
        <div key={h.what}>
          <h4 className="font-medium">{h.what}</h4>
          <ul className="list-disc pl-5">{h.lines.map((l) => <li key={l}>{l}</li>)}</ul>
        </div>
      ))}
      {v.capacity && <p className="text-muted-foreground">{v.capacity}</p>}
      {v.leaving.length > 0 && <p className="text-muted-foreground">Seats the squad no longer names, kept for now: {v.leaving.map((l) => `${l.session} (${l.why})`).join(', ')}.</p>}
    </div>
  )
}
