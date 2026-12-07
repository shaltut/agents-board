import { useState } from 'react'
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'
import { libraryRoles, squadRoles, machineLabel, modelLabel, agentLabel, roleLabel, seatCount, seatNote, type Role, type Seat, type Squad, type SquadOptions } from '@/lib/squad'
import { RoleCard } from './RoleCard'

/** The squad at a glance (#6853): one row per role that is on, read across (seats, machine, what it runs, backups,
 *  running now). A row opens the role's full editor (RoleCard) in place, one at a time; the roles that are off sit on
 *  one line, each opening its editor to turn it on. A role with a problem the save would refuse opens by itself. */
export function SquadTable({ squad, options, seats, supervised, problemsFor, edit }: {
  squad: Squad; options: SquadOptions; seats: Seat[]; supervised: boolean; problemsFor: (r: Role) => string[]
  edit: (f: (s: Squad) => Squad) => void
}) {
  const [open, setOpen] = useState<Role | null>(null)
  const on = squadRoles(squad) // #6922: the library's roles, then any it no longer has (checkSquad names those)
  const off = libraryRoles().map((x) => x.name).filter((r) => !squad.roles[r])
  const toggle = (r: Role) => setOpen(open === r ? null : r)
  // an off role stays in sight while the save would refuse it (checkSquad can name one, e.g. a repo with builders and no
  // reviewers) or while its seats still run (the supervisor has not closed them yet), as the old always-open cards were
  const offShown = off.filter((r) => open === r || problemsFor(r).length > 0 || seats.some((s) => s.role === r))
  const editor = (r: Role) => (
    <ul className="py-2">
      <RoleCard role={r} squad={squad} options={options} seats={seats} supervised={supervised} problems={problemsFor(r)} edit={edit} />
    </ul>
  )

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="w-full min-w-[40rem] text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr className="border-b">
              <th scope="col" className="px-3 py-2 font-normal">Role</th>
              <th scope="col" className="px-3 py-2 font-normal">Seats</th>
              <th scope="col" className="px-3 py-2 font-normal">Machine</th>
              <th scope="col" className="px-3 py-2 font-normal">Runs</th>
              <th scope="col" className="px-3 py-2 font-normal">Backups</th>
              <th scope="col" className="px-3 py-2 font-normal">Running now</th>
            </tr>
          </thead>
          <tbody>
            {on.map((r) => {
              const spec = squad.roles[r]!
              const live = seats.filter((s) => s.role === r)
              const notes = live.filter((s) => seatNote(s, squad, supervised)).length
              const bad = problemsFor(r).length > 0
              const isOpen = open === r || bad
              return [
                <tr key={r} className={cn('cursor-pointer border-b last:border-b-0 hover:bg-raised/60', isOpen && 'bg-raised/60')} onClick={() => toggle(r)}>
                  <td className="px-3 py-2">
                    <button type="button" aria-expanded={isOpen} className="flex items-center gap-1.5 font-medium" onClick={(e) => { e.stopPropagation(); toggle(r) }}>
                      {isOpen ? <ChevronDown className="size-3.5 text-muted-foreground" /> : <ChevronRight className="size-3.5 text-muted-foreground" />}
                      {roleLabel(r)}
                      {bad && <TriangleAlert className="size-3.5 text-destructive" aria-label="Has a problem" />}
                    </button>
                  </td>
                  <td className="px-3 py-2 tabular-nums">{seatCount(squad, r)}</td>
                  <td className="px-3 py-2">{machineLabel(squad.machines[spec.machine], spec.machine)}</td>
                  <td className="px-3 py-2">
                    {agentLabel(spec.agent)} · {modelLabel(spec.model)}{spec.effort && ` · ${spec.effort}`}
                    {Object.keys(spec.seats ?? {}).length > 0 && <span className="text-muted-foreground"> (+ seats of their own)</span>}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{spec.fallback?.length || '–'}</td>
                  <td className="px-3 py-2">
                    <span className="tabular-nums">{live.length} of {seatCount(squad, r)}</span>
                    {notes > 0 && <span className="ml-2 text-[13px] text-lamp-ink dark:text-lamp">{notes} on an old setting</span>}
                  </td>
                </tr>,
                isOpen && <tr key={`${r}-edit`} className="border-b last:border-b-0"><td colSpan={6} className="px-3">{editor(r)}</td></tr>,
              ]
            })}
            {on.length === 0 && <tr><td colSpan={6} className="px-3 py-3 text-muted-foreground">Every role is off.</td></tr>}
          </tbody>
        </table>
      </div>
      {off.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Off:</span>
          {off.map((r) => (
            <button key={r} type="button" aria-expanded={offShown.includes(r)} onClick={() => toggle(r)}
              className={cn('inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[13px] hover:bg-raised', offShown.includes(r) && 'bg-raised')}>
              {roleLabel(r)}
              {problemsFor(r).length > 0 && <TriangleAlert className="size-3.5 text-destructive" aria-label="Has a problem" />}
            </button>
          ))}
        </div>
      )}
      {offShown.map((r) => <div key={r}>{editor(r)}</div>)}
    </div>
  )
}
