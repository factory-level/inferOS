import { Dialog, Input } from '@cloudflare/kumo'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import type { DiscoveryEditorAction, DiscoveryEditorReply } from '@gadgets/workshop-shared/discovery-editor'
import { useAuthenticatedApi } from '../../AuthContext'
import { WorkshopButton } from '../../components/WorkshopControls'

/** The native app is only a locator; the owner decides current edit, publish and use rights. */
export const DiscoveryEditorSession = ({ output, searchOnly, onClose }: {
  output: OutputSummary
  searchOnly: boolean
  onClose: () => void
}) => {
  const { authenticatedApi: api } = useAuthenticatedApi()
  const navigate = useNavigate()
  const [reply, setReply] = useState<DiscoveryEditorReply | null>(null)
  const [title, setTitle] = useState('')
  const [purpose, setPurpose] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(!searchOnly)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState(false)
  const [initialTitle] = useState(output.title ?? '')
  // Layout cleanup fences continuations before a replacement scope can become interactive.
  // Increment on setup too: StrictMode effect restarts must not revive earlier calls.
  const epoch = useRef(0)
  useLayoutEffect(() => {
    epoch.current++
    return () => { epoch.current++ }
  }, [])
  const operation = () => {
    const started = epoch.current
    return () => started === epoch.current
  }
  useEffect(() => {
    if (searchOnly) return
    const current = operation()
    void api.discoveryEditor(output.workspaceId, output.workpieceId, {kind: 'load'}).then(value => {
      if (!current()) return
      setReply(value)
      setTitle(value.entry?.title ?? initialTitle)
      setPurpose(value.entry?.purpose ?? '')
    }).catch(() => {
      if (current()) setError('Could not load discovery. Use a current InferLab sign-in with app edit and Space write access.')
    }).finally(() => { if (current()) setBusy(false) })
  }, [api, output.workspaceId, output.workpieceId, initialTitle, searchOnly])
  const run = async (action: DiscoveryEditorAction, current: () => boolean) => {
    if (!current()) return undefined
    const value = await api.discoveryEditor(output.workspaceId, output.workpieceId, action)
    if (!current()) return undefined
    setReply(value)
    return value
  }
  const mutate = async (index: boolean) => {
    if (busy || !reply) return
    const current = operation()
    setBusy(true); setError('')
    try {
      let saved: DiscoveryEditorReply | null = reply
      if (!saved?.entry || saved.entry.title !== title || saved.entry.purpose !== purpose)
        saved = await run({kind: 'save', title, purpose, expectedRevision: saved?.entry?.revision ?? null}, current) ?? null
      if (current() && index && saved?.entry) await run({kind: 'index', revision: saved.entry.revision,
        digest: saved.entry.digest, generation: saved.entry.generation}, current)
    } catch {
      if (current()) setError('The action did not complete. Close and reopen to check the saved revision and permissions before retrying.')
    } finally { if (current()) setBusy(false) }
  }
  const withdraw = async () => {
    if (busy || !reply?.entry) return
    const current = operation()
    setBusy(true); setError('')
    try { await run({kind: 'withdraw', generation: reply.entry.generation}, current) }
    catch { if (current()) setError('Could not withdraw. Reopen to check the current revision and publication permission.') }
    finally { if (current()) setBusy(false) }
  }
  const search = async () => {
    if (busy) return
    const current = operation()
    setBusy(true); setError(''); setSearched(false)
    try { await run({kind: 'search', query}, current); if (current()) setSearched(true) }
    catch { if (current()) setError('Search is unavailable or access has changed. No results are shown.') }
    finally { if (current()) setBusy(false) }
  }
  const status: Record<string, string> = {draft: 'Draft', indexing: 'Indexing requested', keyword_ready: 'Keyword ready',
    semantic_ready: 'Semantic ready', needs_review: 'Needs review', failed: 'Failed', withdrawn: 'Withdrawn'}
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <Dialog size="lg" className="max-h-[90dvh] overflow-y-auto p-6">
      <Dialog.Title>{searchOnly ? 'Search this Space' : 'Add to search / Manage discovery'}</Dialog.Title>
      <Dialog.Description className="mt-2 text-kumo-subtle">
        {searchOnly ? 'Keyword-only search of explicitly indexed apps you can use.' :
          'Describe this app for your Space. Saving a draft does not add it to search.'}
      </Dialog.Description>
      {reply && <p className="mt-3 break-all text-sm text-kumo-subtle">Space {reply.spaceId}
        {reply.environment && <> · {reply.environment}{reply.branch ? ` / ${reply.branch}` : ''}</>}</p>}
      {!searchOnly && <div className="mt-4 space-y-4">
        <Input label="Search title" value={title} maxLength={120} disabled={busy || !reply}
          onChange={event => setTitle(event.target.value)} />
        <div><label htmlFor="discovery-purpose" className="block text-sm">Purpose</label>
          <textarea id="discovery-purpose" value={purpose} maxLength={2000} rows={4} disabled={busy || !reply}
            onChange={event => setPurpose(event.target.value)}
            className="mt-2 w-full rounded-lg border border-kumo-line bg-kumo-base p-3 text-kumo-default focus:outline-kumo-ring" />
        </div>
        <p role="status" className="text-sm text-kumo-subtle">{busy ? 'Working…' :
          reply?.entry ? `${status[reply.entry.status]} · Draft revision ${reply.entry.revision} · Requested ${reply.entry.requestedRevision ?? 'none'} · Indexed ${reply.entry.indexedRevision ?? 'none'}` : 'Not selected'}</p>
        <div className="flex flex-wrap gap-2">
          <WorkshopButton disabled={busy || !reply || !title.trim() || !purpose.trim()} onClick={() => { void mutate(false) }}>Save draft</WorkshopButton>
          <WorkshopButton tone="primary" disabled={busy || !reply || !title.trim() || !purpose.trim()} onClick={() => { void mutate(true) }}>Save &amp; index</WorkshopButton>
          <WorkshopButton disabled={busy || !reply?.entry || reply.entry.status === 'withdrawn'} onClick={() => { void withdraw() }}>Remove from search</WorkshopButton>
        </div>
      </div>}
      {searchOnly && <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); void search() }}>
        <Input label="Keyword or title" value={query} maxLength={200} disabled={busy} onChange={event => setQuery(event.target.value)} />
        <WorkshopButton type="submit" disabled={busy || !query.trim()}>Search</WorkshopButton>
        {searched && <div aria-live="polite">
          {!reply?.results.length && <p>No authorized keyword matches.</p>}
          {reply?.results.map(result => <div key={result.id} className="my-3 rounded-lg border border-kumo-line p-3">
            <p className="font-medium">{result.title}</p><p className="text-sm text-kumo-subtle">{result.purpose}</p>
            <WorkshopButton onClick={() => { onClose(); void navigate({to: '/workspace/$id', params: {id: result.workspaceId}, search: {w: result.workpieceId}}) }}>
              Open · revision {result.revision}
            </WorkshopButton>
          </div>)}
        </div>}
      </form>}
      {error && <p role="alert" className="mt-4 text-kumo-danger">{error}</p>}
      <div className="mt-4 flex justify-end"><WorkshopButton disabled={busy} onClick={onClose}>Close</WorkshopButton></div>
    </Dialog>
  </Dialog.Root>
}
