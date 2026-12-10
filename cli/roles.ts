// #6854: the role library as the CLI reads it (cb.role_library): each role's capabilities, scope, seat letter and default
// model. Squad up and the supervisor load it from the board (setLibrary) before they plan; until then, and for a board
// from before the library, the built-ins as cb._seed_roles has them.
export type Scope = 'single' | 'project' | 'repo' | 'area';
export type LibRole = { name: string; caps: readonly string[]; scope: Scope; letter: string | null; model: string | null; builtin?: boolean };

export const BUILTIN_LIBRARY: readonly LibRole[] = Object.freeze([
  { name: 'lead', caps: ['lead', 'merge', 'write', 'move', 'ask'], scope: 'single', letter: null, model: 'opus', builtin: true },
  { name: 'architect', caps: ['design', 'steer', 'write', 'move', 'ask'], scope: 'project', letter: 'A', model: 'opus', builtin: true },
  { name: 'owner', caps: ['design', 'write', 'move', 'ask'], scope: 'area', letter: 'O', model: 'opus', builtin: true },
  { name: 'builder', caps: ['build', 'write', 'move', 'ask'], scope: 'repo', letter: 'B', model: 'sonnet', builtin: true },
  { name: 'reviewer', caps: ['review', 'move', 'ask'], scope: 'repo', letter: 'R', model: 'opus', builtin: true },
  { name: 'qa', caps: ['qa', 'move', 'ask'], scope: 'project', letter: 'Q', model: 'sonnet', builtin: true },
  { name: 'investigator', caps: ['research', 'move', 'ask'], scope: 'project', letter: 'I', model: 'opus', builtin: true },
] as LibRole[]);

let library: readonly LibRole[] = BUILTIN_LIBRARY;
/** The board's library; an empty or missing one (an older board) keeps the built-ins. */
export function setLibrary(lib: readonly LibRole[] | null | undefined) { library = Array.isArray(lib) && lib.length ? lib : BUILTIN_LIBRARY; }
export const libraryRoles = () => library;

/** A role's library row; a name not in it is refused by name, never treated as a built-in. */
export function roleDef(name: string): LibRole {
  const r = library.find((x) => x.name === name);
  if (!r) throw new Error(`role ${name} is not in the role library (${library.map((x) => x.name).join(', ')}): add it on the Roles page or fix the squad`);
  return r;
}
export const can = (role: string, cap: string) => roleDef(role).caps.includes(cap);
/** CB_CAPS for a seat of the role: its capabilities comma-joined, "none" for none (an empty value reads as unset). */
export const capsEnv = (role: string) => roleDef(role).caps.join(',') || 'none';
/** The kit/permissions file a seat runs with, by capability: merge the lead's, write the builder's, else the read-only one. */
export const settingsRole = (role: string) => (can(role, 'merge') ? 'lead' : can(role, 'write') ? 'builder' : 'reviewer');
/** Whether a session's role leads (the lead capability). Never throws: a session row may hold no role or an old one. */
export const leads = (role: string | null | undefined) => !!role && !!library.find((x) => x.name === role)?.caps.includes('lead');
