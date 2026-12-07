// #6704: the line cb sessions and cb pending print when no supervisor runs (cb.supervisor_down). Pure: from the board's
// times only.
export type SupervisorDown = { since: string | null; holder: string | null; projects: string[] };

const span = (mins: number) => {
  const m = Math.max(0, Math.floor(mins)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
};

/** What stops while no supervisor runs, and since when (UTC; the date too when not today). */
export function supervisorDownWords(d: SupervisorDown, now = Date.now()): string {
  const t = d.since ? Date.parse(d.since) : NaN;
  let when = ' (it has never run on this board)';
  if (Number.isFinite(t)) {
    const iso = new Date(t).toISOString(), day = iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? '' : `${iso.slice(5, 10)} `;
    when = ` since ${day}${iso.slice(11, 16)}Z (${span((now - t) / 60_000)}${d.holder ? `; last run: ${d.holder}` : ''})`;
  }
  return `⚠ supervisor not running${when}: no seat is started, restored or closed, no quota stop is told and a stopped runner is not restarted for ${d.projects.join(', ')} until Ahmed starts it (cb supervise start)`;
}
