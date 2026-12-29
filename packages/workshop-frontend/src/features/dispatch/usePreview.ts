import { useEffect, useRef, useState } from 'react'
import type { PreviewInput, RoutePreview, WidgetRef } from '@gadgets/workshop-shared/dispatch'
import { describeFailure, workshop, WorkshopFailure, type MapState } from './host'
import { useWorkshopChanges } from './WorkshopSurface'

export type PreviewSource =
  | { action: 'preview'; appId: string; revision: number }
  | { action: 'run'; ref: WidgetRef }

type Confirmed = Pick<RoutePreview, 'networkId' | 'visitId' | 'locationId'>
type Lookup = { source: PreviewSource; input: PreviewInput; key: string; confirmed?: Confirmed }

type Result =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'pending'; reason: 'changed' | 'silent' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: RoutePreview; map: MapState }

export const usePreview = () => {
  const [result, setResult] = useState<Result>({ status: 'idle' })
  const request = useRef<AbortController | null>(null)
  const current = useRef<Lookup | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    request.current?.abort()
    window.clearTimeout(timer.current)
  }, [])

  // A transport heartbeat says nothing about access or the source versions.
  // Allow two missed 3.5-second checks, then mask this read until revalidated.
  const expectCheck = (key: string) => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      if (current.current?.key !== key) return
      setResult(previous => previous.status === 'ready' ? { status: 'pending', reason: 'silent' } : previous)
    }, 8000)
  }

  const clear = () => {
    request.current?.abort()
    window.clearTimeout(timer.current)
    current.current = null
    setResult({ status: 'idle' })
  }

  const read = async (source: PreviewSource, input: PreviewInput, confirmed?: Confirmed) => {
    request.current?.abort()
    window.clearTimeout(timer.current)
    const controller = new AbortController()
    request.current = controller
    const key = crypto.randomUUID()
    const lookup: Lookup = {source, input, key, confirmed}
    current.current = lookup
    setResult({ status: 'loading' })
    try {
      const data = await workshop({...source, input}, controller.signal, channel ? { channel, key } : undefined)
      if (controller.signal.aborted) return
      const pin = input.savedPin
      const point = pin?.point ?? input.point
      if ((pin && (data.locationId !== pin.id || data.locationRevision !== pin.revision)) ||
          (point && (data.point?.[0] !== point[0] || data.point?.[1] !== point[1]))) {
        throw new WorkshopFailure('INVALID_ROUTE')
      }
      const { networkId, visitId, locationId } = data
      lookup.confirmed = {networkId, visitId, locationId}
      if (channel) expectCheck(key)
      setResult({ status: 'ready', data, map: 'loading' })
    } catch (error) {
      if (controller.signal.aborted) return
      // A background read can cross a commit and return 503 before the signed notice arrives.
      // Keep only an already confirmed lookup for that notice. Never retain its old result.
      if (!confirmed || !(error instanceof WorkshopFailure) ||
          error.status !== 503 || error.code !== 'UNAVAILABLE') current.current = null
      setResult({ status: 'error', message: describeFailure(error) })
    }
  }

  const channel = useWorkshopChanges(({source, resourceId}) => {
    const last = current.current
    if (!last || source === 'release') return
    if (last.confirmed && resourceId) {
      if (source === 'visit' && resourceId !== last.confirmed.visitId) return
      if (source === 'roads' && resourceId !== last.confirmed.networkId) return
      if (source === 'location' && resourceId !== last.confirmed.locationId) return
    }
    void read(last.source, last.input, last.confirmed)
  }, (key, status) => {
    const last = current.current
    if (last?.key !== key) return
    if (status === 'preview-current') {
      if (result.status === 'ready') expectCheck(key)
      if (result.status === 'pending' && result.reason === 'silent') void read(last.source, last.input, last.confirmed)
      return
    }
    window.clearTimeout(timer.current)
    request.current?.abort()
    setResult({ status: 'pending', reason: 'changed' })
  })

  const show = (source: PreviewSource, input: PreviewInput) => read(source, input)

  // Only a successful lookup may be carried over into a new private design.
  const lastInput = () => result.status === 'ready' ? current.current?.input : undefined
  const setMapState = (map: MapState) => setResult(previous =>
    previous.status === 'ready' && map !== previous.map ? {...previous, map} : previous)

  return {result, lastInput, setMapState, clear, show}
}

export type PreviewController = ReturnType<typeof usePreview>
