import { useEffect, useState } from 'react'
import { Badge } from '@cloudflare/kumo'
import type { WorkshopRelease } from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton } from '../../components/WorkshopControls'
import { useWorkshopChanges } from './WorkshopSurface'
import { auditTimestamp } from './host'

type Target = 'app' | 'widget'
export type Choice = (action: 'select' | 'withdraw', target: Target) => void
type Entry = {
  id: string
  kind: string
  revision: string | number
  digest: string
  generation: number
  status: string
}

const readiness = (release: WorkshopRelease, target: Target, entries: Entry[] | null) => {
  const {selected, withdrawn, generation} = release[target]
  if (withdrawn) return 'Withdrawn'
  if (!selected) return 'Private'
  if (release.app.withdrawn) return 'App withdrawn'
  if (!release.app.selected) return 'Waiting for app discovery'
  if (!entries) return 'Status unavailable'
  const id = target === 'app' ? release.appId : release.widgetId
  const digest = target === 'app' ? release.appDigest : release.digest
  const entry = entries.find(item => item.id === id && item.kind === target &&
    String(item.revision) === String(release.version) && item.digest === digest && item.generation === generation)
  switch (entry?.status) {
    case 'ready': return 'Ready'
    case 'failed': return 'Indexing failed'
    case 'withdrawn': return 'Withdrawn'
    case 'indexing': return 'Indexing'
    default: return 'Waiting for index'
  }
}

const useReadiness = (release: WorkshopRelease) => {
  const [entries, setEntries] = useState<Entry[] | null>([])
  const [refresh, setRefresh] = useState(0)
  useWorkshopChanges(({source}) => {
    if (source === 'release') setRefresh(value => value + 1)
  })
  useEffect(() => {
    // The catalog cannot index either selection until the app is enrolled.
    if (!release.app.selected || release.app.withdrawn) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        const response = await fetch('/api/address/catalog', {
          cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: controller.signal,
        })
        if (!response.ok) throw new Error()
        const body: {entries: Entry[]} = await response.json()
        if (!Array.isArray(body.entries)) throw new Error()
        if (controller.signal.aborted) return
        setEntries(body.entries)
        const pending = (['app', 'widget'] as const).some(target =>
          ['Waiting for index', 'Indexing'].includes(readiness(release, target, body.entries)))
        if (pending) timer = setTimeout(read, 2500)
      } catch {
        if (!controller.signal.aborted) setEntries(null)
      }
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [release, refresh])
  return entries
}

export const ReleaseReceipt = ({release, busy, onChoice}: {
  release: WorkshopRelease
  busy: boolean
  onChoice: Choice
}) => {
  const [confirm, setConfirm] = useState<Target | null>(null)
  const entries = useReadiness(release)
  return (
    <section className="space-y-3" data-testid="workshop-receipt" data-app-id={release.appId}
      data-widget-id={release.widgetId} data-revision={release.version} data-digest={release.digest}
      data-app-digest={release.appDigest} aria-label="Published version">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold">Discovery · version {release.version}</h3>
        <span className="text-xs text-kumo-subtle">Published <time dateTime={release.publishedAt}>
          {auditTimestamp(release.publishedAt)}
        </time></span>
      </div>
      <p className="text-sm text-kumo-subtle">
        Enable each item separately. People need access to this Space and their own authorized connections.
      </p>
      <div className="divide-y divide-kumo-line rounded-xl border border-kumo-line">
        {(['app', 'widget'] as const).map(target => {
          const state = release[target]
          const label = target === 'app' ? 'App' : 'Widget'
          const status = readiness(release, target, entries)
          return (
            <div key={target} className="space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p className="text-xs text-kumo-subtle">{label} · generation {state.generation}</p>
                  <p className="font-medium [overflow-wrap:anywhere]">
                    {target === 'app' ? release.definition.appTitle : release.definition.title}
                  </p>
                </div>
                <span role="status" data-testid={`workshop-status-${target}`}>
                  <Badge variant={status === 'Ready' ? 'success' : 'secondary'}>{status}</Badge>
                </span>
              </div>
              {!state.withdrawn && (
                <div className="flex flex-wrap items-center gap-2">
                  {!state.selected && !release.app.withdrawn && (
                    <WorkshopButton data-testid={`workshop-select-${target}`} disabled={busy}
                      onClick={() => onChoice('select', target)}>
                      Enable {target} discovery
                    </WorkshopButton>
                  )}
                  <WorkshopButton data-testid={`workshop-withdraw-${target}`} disabled={busy}
                    onClick={() => setConfirm(target)}>
                    Withdraw {target}
                  </WorkshopButton>
                </div>
              )}
              {confirm === target && (
                <div role="group" aria-label={`Confirm ${target} withdrawal`} className="space-y-2">
                  <p>Withdrawal stops new opens of this {target}. Restoring it requires a new publication.</p>
                  <div className="flex flex-wrap gap-2">
                    <WorkshopButton tone="danger" disabled={busy} onClick={() => {
                      setConfirm(null)
                      onChoice('withdraw', target)
                    }}>Confirm withdrawal</WorkshopButton>
                    <WorkshopButton disabled={busy} onClick={() => setConfirm(null)}>Cancel</WorkshopButton>
                  </div>
                </div>
              )}
              <details>
                <summary className="cursor-pointer py-2 text-xs font-medium text-kumo-subtle">{label} receipt</summary>
                <dl className="mt-2 space-y-1 text-xs">
                  <dt>Identity</dt>
                  <dd className="break-all font-mono">{target === 'app' ? release.appId : release.widgetId}</dd>
                  <dt>SHA-256</dt>
                  <dd className="break-all font-mono">{target === 'app' ? release.appDigest : release.digest}</dd>
                </dl>
              </details>
            </div>
          )
        })}
      </div>
    </section>
  )
}
