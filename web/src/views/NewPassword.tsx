import { useState } from 'react'
import { Mark } from '@/components/Mark'
import { NAME } from '@/lib/brand'
import { ThemeToggle } from '@/components/ThemeToggle'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { signOut } from '@/components/Account'
import { type User } from '@/lib/api'

/** All that someone with an expired password sees (the cut-over, #4915): set a new one. The server refuses everything
 *  else until they do. */
export function NewPassword({ user }: { user: User }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (next !== again) { setError('The two new passwords differ.'); return }
    setBusy(true); setError('')
    try {
      const r = await fetch('/api/password', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ current, password: next }) })
      if (r.ok) { location.replace('/'); return }
      setError((await r.json().catch(() => null))?.error ?? 'Could not change it. Try again.')
    } catch { setError('Could not reach the board. Try again in a moment.') }
    setBusy(false)
  }

  return (
    <div className="min-h-dvh">
      <header className="border-b">
        <div className="mx-auto flex h-13 max-w-2xl items-center gap-2.5 px-4 sm:px-6">
          <Mark />
          <span className="text-[15px] font-semibold tracking-tight [font-stretch:88%]">{NAME}</span>
          <span className="ml-auto"><ThemeToggle /></span>
        </div>
      </header>
      <main id="main" className="mx-auto max-w-sm px-4 pt-14 pb-20 sm:pt-20">
        <h1 className="text-[28px] leading-tight font-semibold tracking-[-0.015em]">Set a new password</h1>
        <p className="mt-2 text-sm text-muted-foreground text-pretty">
          {user.display}, your password is expired. Choose one you have not used before: the board opens once it is set.
          If you do not know the current one, ask Ahmed to set one for you.
        </p>
        <form onSubmit={save} className="mt-8 grid gap-4">
          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">Current password</span>
            <Input autoFocus required type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" className="h-10" />
          </label>
          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">New password</span>
            <Input required type="password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password"
              placeholder="8 characters or more" className="h-10" />
          </label>
          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">New password again</span>
            <Input required type="password" minLength={8} value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" className="h-10" />
          </label>
          <p role="alert" className="min-h-5 text-sm text-destructive">{error}</p>
          <Button type="submit" size="lg" disabled={busy} className="h-10">{busy ? 'Saving…' : 'Set new password'}</Button>
          <Button type="button" variant="ghost" onClick={signOut}>Sign out</Button>
        </form>
      </main>
    </div>
  )
}
