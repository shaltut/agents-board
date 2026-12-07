import { RoleLibrary } from '@/components/settings/RoleLibrary'
import { RoleTexts } from '@/components/settings/RoleTexts'

/** #6854 (page v6, 2.7): the board-wide Roles page. The library squads pick from (capabilities, scope, seat letter,
 *  default model; Ahmed adds, edits and drops roles), then the role texts every project shares, moved here from the
 *  Projects list. */
export function Roles() {
  return (
    <div>
      <header className="mb-6">
        <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.015em]">Roles</h1>
        <p className="mt-1 max-w-[80ch] text-sm text-muted-foreground text-pretty">
          The roles every project's squad picks from. A seat starts with its role's capabilities and keeps them until it restarts.
        </p>
      </header>
      <h2 className="mb-2 text-lg font-semibold tracking-[-0.01em]">Library</h2>
      <RoleLibrary />
      <h2 className="mt-8 mb-2 text-lg font-semibold tracking-[-0.01em]">Role texts every project shares</h2>
      <RoleTexts />
    </div>
  )
}
