import { forwardRef } from 'react'
import { GitCommitHorizontal, GitPullRequest, GitBranch } from 'lucide-react'
import { useQuestions, usePipeline, type ListTask } from '@/lib/api'
import { ago } from '@/lib/format'
import { cn } from '@/lib/utils'
import { CardMenu } from './CardMenu'
import { ActorChip, EpicChip, GoalChip, ParentChip, PriorityPicker, ProjectChip, StageChip, SubtasksChip, TagChip, TaskId, TypeChip, WaitsOn } from './Chips'

type Props = { t: ListTask; showProject?: boolean; dragging?: boolean; overlay?: boolean } & React.HTMLAttributes<HTMLDivElement>

/** A flight strip. The left edge only speaks when it matters: amber when the task holds on a
 *  question to Ahmed, red for P0. */
export const TaskCard = forwardRef<HTMLDivElement, Props>(function TaskCard({ t, showProject, dragging, overlay, className, ...rest }, ref) {
  const l = t.links ?? {}
  // its own project's open questions: the all-projects list leaves a disabled project's out (#4559), its board keeps the edge
  const { data: open = [] } = useQuestions(t.project, 'open')
  const pipeline = usePipeline(t.project)
  const holding = t.status === 'blocked' && t.blocked_on != null && open.some((q) => q.id === t.blocked_on && !q.assigned_to)
  const waits = t.status === 'done' || t.status === 'cancelled' ? [] : t.waits_on ?? []
  const edge = holding ? 'before:bg-lamp' : t.priority === 'P0' && t.status !== 'done' ? 'before:bg-st-blocked' : 'before:bg-transparent'
  const card = (
    <div ref={ref} {...rest}
      className={cn('group relative cursor-grab overflow-hidden rounded-md border bg-card py-2.5 pr-3 pl-3.5 text-left outline-none select-none active:cursor-grabbing',
        'before:absolute before:inset-y-0 before:left-0 before:w-[3px]', edge,
        'transition-[border-color,box-shadow] duration-150 hover:border-input hover:shadow-[0_1px_0_var(--border)] focus-visible:ring-2 focus-visible:ring-ring',
        t.status === 'done' && 'bg-card/60', dragging && 'opacity-30',
        overlay && 'rotate-[1.5deg] cursor-grabbing shadow-[0_18px_40px_-12px_rgb(0_0_0/0.45)] ring-1 ring-ring', className)}>
      <div className="flex items-center gap-2">
        <TaskId id={t.id} />
        <PriorityPicker t={t} />
        {t.type === 'bug' && <TypeChip type={t.type} />}
        {showProject && <ProjectChip slug={t.project} />}
        <StageChip stage={pipeline ? t.stage : null} />
        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">{ago(t.updated_at)}</span>
      </div>
      <p className={cn('mt-1 text-sm leading-snug font-medium text-pretty', t.status === 'done' && 'text-muted-foreground')}>{t.title}</p>
      {/* A bug's marker sits by the priority, where the eye scans; other types are a quiet word ahead of the tags. */}
      {(t.labels.length > 0 || t.epic_id != null || t.goal_id != null || t.parent_id != null || !!t.kids_total || (t.type && t.type !== 'task' && t.type !== 'bug')) && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {t.goal_id != null && <GoalChip id={t.goal_id} className="mr-1" />}
          {t.epic_id != null && <EpicChip id={t.epic_id} className="mr-1" />}
          {t.parent_id != null && <ParentChip id={t.parent_id} className="mr-1" />}
          <SubtasksChip finished={t.kids_finished ?? 0} total={t.kids_total ?? 0} className="mr-1" />
          {t.type !== 'bug' && <TypeChip type={t.type} className="mx-0 mr-1 px-0" />}
          {t.labels.map((g) => <TagChip key={g} tag={g} />)}
        </div>
      )}
      {(t.assignee || holding || waits.length > 0 || l.pr || l.commit || l.branch) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {t.assignee && <ActorChip actor={t.assignee} />}
          {holding && <span className="flex items-center gap-1.5 font-medium text-lamp"><span className="lamp size-1.5" />holding on Q{t.blocked_on}</span>}
          <WaitsOn ids={waits} />
          <span className="ml-auto flex items-center gap-2">
            {l.pr && <span className="inline-flex items-center gap-0.5 font-mono text-[11px]" title={`Pull request ${l.pr}`}><GitPullRequest className="size-3.5" />{String(l.pr)}</span>}
            {l.commit && <GitCommitHorizontal className="size-3.5" aria-label={`commit ${l.commit}`} />}
            {l.branch && !l.pr && <GitBranch className="size-3.5" aria-label={`branch ${l.branch}`} />}
          </span>
        </div>
      )}
    </div>
  )
  return overlay ? card : <CardMenu t={t}>{card}</CardMenu>
})
