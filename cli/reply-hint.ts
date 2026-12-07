// #6178: how the relay tells a session to answer a message it just pushed. Pure, so a test reads it.

/** A line from another project's lead (from_project, set by cb.tell) can be answered across projects only by a lead: cb.tell
 *  refuses any other seat there, an architect included. So that line says who may reply, and that any other seat tells its
 *  own lead instead. */
export function replyHint(m: { actor: string; from_project?: string | null }): string {
  return m.from_project
    ? `  (from ${m.actor}, lead of ${m.from_project}. Reply if you lead your project: cb tell ${m.actor} "..."; any other seat tells its own lead, who answers it)`
    : `  (reply: cb tell ${m.actor} "...")`;
}
