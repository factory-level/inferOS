import { useEffect, useRef, useState } from 'react'
import { Badge } from '@cloudflare/kumo'
import { ArrowClockwise, ArrowRight, RoadHorizon } from '@phosphor-icons/react'
import type { RoadEdge, RoadNetwork } from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton } from '../../components/WorkshopControls'
import { GadgetEditorBar } from '../gadget-editor/GadgetEditorBar'
import { auditTimestamp, describeFailure, workshop } from './host'
import { useWorkshopChanges, WorkshopSurface } from './WorkshopSurface'

const Roads = ({networkId}: {networkId: string}) => {
  const [network, setNetwork] = useState<RoadNetwork | null>(null)
  const [version, setVersion] = useState(0)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    void workshop({action: 'roads', networkId}, controller.signal).then(data => {
      if (controller.signal.aborted) return
      setNetwork(data)
      setError('')
    }).catch(reason => {
      if (controller.signal.aborted) return
      setNetwork(null)
      setError(describeFailure(reason))
    })
    return () => controller.abort()
  }, [networkId, version])
  useWorkshopChanges(({source, resourceId}) => {
    if (source === 'roads' && (!resourceId || resourceId === networkId) && !pending) {
      setVersion(v => v + 1)
    }
  })
  const edit = async (edge: RoadEdge) => {
    if (!network || !active.current || pending || error) return
    const {signal} = active.current
    setPending(edge.id)
    try {
      const saved = await workshop({
        action: 'editRoad', networkId, revision: network.revision, edgeId: edge.id, closed: !edge.closed,
      }, signal)
      if (!signal.aborted) setNetwork(saved)
    } catch (reason) {
      if (!signal.aborted) {
        setNetwork(null)
        setError(describeFailure(reason))
      }
    } finally {
      if (!signal.aborted) setPending(null)
    }
  }
  return (
    <>
      <GadgetEditorBar>
        <h1 className="inline-flex items-center gap-2 font-semibold">
          <RoadHorizon aria-hidden size={22} /> Road access
        </h1>
        <WorkshopButton className="gap-2" disabled={!!pending} onClick={() => setVersion(v => v + 1)}>
          <ArrowClockwise aria-hidden size={15} /> Reload latest
        </WorkshopButton>
      </GadgetEditorBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <main className="mx-auto max-w-4xl space-y-6 px-5 py-8 md:py-12">
          <div className="space-y-2">
            <h2 className="text-2xl font-semibold tracking-tight">Directed segments</h2>
            <p className="max-w-prose leading-5 text-kumo-subtle">
              Each change applies immediately to one direction. Travel times and closures come from this synthetic network.
            </p>
          </div>
          {error && <p role="alert" className="rounded-lg bg-kumo-danger-tint p-4">{error}</p>}
          {!network && !error && <p role="status">Reading current road access…</p>}
          {network && (
            <section data-testid="road-network" data-revision={network.revision} className="space-y-4">
              <p role="status" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <strong>Revision {network.revision}</strong>
                <span>{network.edges.filter(edge => edge.closed).length} closed · {network.edges.length} total</span>
                <span className="text-kumo-subtle">Checked <time dateTime={network.readAt}>{auditTimestamp(network.readAt)}</time></span>
              </p>
              {!network.edges.length && <p>No segments in this network.</p>}
              <ul className="divide-y divide-kumo-line rounded-xl border border-kumo-line">
                {network.edges.map(edge => (
                  <li key={edge.id} data-testid="road-edge" data-edge-id={edge.id} data-closed={edge.closed}
                    className="flex flex-wrap items-center justify-between gap-4 p-4 sm:p-5">
                    <div className="min-w-0 flex-1 basis-56 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-semibold">{edge.name}</h3>
                        <Badge variant={edge.closed ? 'error' : 'success'}>{edge.closed ? 'Closed' : 'Open'}</Badge>
                        <span className="text-sm text-kumo-subtle">{edge.minutes} min</span>
                      </div>
                      <p className="flex items-center gap-1.5 break-all font-mono text-xs text-kumo-subtle">
                        <span>{edge.from}</span> <ArrowRight className="shrink-0" aria-label="to" /> <span>{edge.to}</span>
                      </p>
                      {(edge.activeFrom || edge.activeUntil) && (
                        <p className="text-xs text-kumo-subtle">
                          Active {edge.activeFrom ?? 'from the start'} until {edge.activeUntil ?? 'further notice'}
                        </p>
                      )}
                    </div>
                    <WorkshopButton disabled={!!pending} onClick={() => void edit(edge)}
                      aria-label={`${edge.closed ? 'Reopen' : 'Close'} segment · ${edge.name} · ${edge.id}`}
                      className="!h-10">
                      {pending === edge.id ? 'Saving…' : edge.closed ? 'Reopen segment' : 'Close segment'}
                    </WorkshopButton>
                  </li>
                ))}
              </ul>
              <details className="break-all text-xs text-kumo-subtle">
                <summary className="cursor-pointer">Source details</summary>
                <p className="mt-2">Network · {network.networkId}</p>
                <p>Jurisdiction · {network.jurisdictionId}</p>
                <p>{network.crs} · longitude, latitude</p>
                <p>SHA-256 · {network.digest}</p>
              </details>
            </section>
          )}
        </main>
      </div>
    </>
  )
}

export const RoadEditor = ({networkId}: {networkId: string}) => (
  <WorkshopSurface><Roads key={networkId} networkId={networkId} /></WorkshopSurface>
)
