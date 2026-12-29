import type { ComponentType } from 'react'
import type {
  AppOverview, MapPreview, Point, PublishedWidget, RoadNetwork, RoutePreview, SavedPin,
  WidgetDefinition, WorkshopCommand, WorkshopGadget, WorkshopState,
} from '@gadgets/workshop-shared/dispatch'

export type MapState = 'loading' | 'ready' | 'error'
/** Compare source reads and publication in UTC. Trip fields retain their Location zone. */
export const auditTimestamp = (instant: string) => {
  const date = new Date(instant)
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 19).replace('T', ' ') + ' UTC' : 'Time unavailable'
}
export type WorkshopHost = {
  RouteMap: ComponentType<{
    preview: MapPreview
    layout: WidgetDefinition['layout']
    onPin: (point: Point) => void
    onState: (state: MapState) => void
  }>
  formatTime: (utcIso: string, zone: string) => string
}

type Replies = {
  list: WorkshopGadget[]
  pins: SavedPin[]
  readPins: SavedPin[]
  openApp: AppOverview
  open: PublishedWidget
  preview: RoutePreview
  run: RoutePreview
  roads: RoadNetwork
  editRoad: RoadNetwork
}
type ResponseFor<Action extends WorkshopCommand['action']> =
  Action extends keyof Replies ? Replies[Action] : WorkshopState

const messages: Record<string, string> = {
  CONFLICT: 'This changed in another session. Reload the latest revision before continuing.',
  STALE: 'This version has changed. Open the latest version to continue.',
  FORBIDDEN: 'Access is unavailable. Check your connection and permissions.',
  WITHDRAWN: 'This release is no longer shared in this Space.',
  NOT_FOUND: 'This item is unavailable in your Space.',
  INVALID_REQUEST: 'Check the information entered and try again.',
  INVALID_DRAFT: 'The current draft is invalid. Revise it before continuing.',
  INVALID_ROUTE: 'Route and visit details disagree. Check the current source records.',
  PREVIEW_REQUIRED: 'Preview the current draft with current roads before publishing.',
  NO_ROUTE: 'No open route connects these points.',
  AMBIGUOUS: 'More than one Location matches. Enter the complete address or choose a saved pin.',
}

export class WorkshopFailure extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(messages[code] ?? 'Workshop could not complete that request. Check the source and try again.')
  }
}

export const describeFailure = (error: unknown) => error instanceof WorkshopFailure
  ? error.message
  : 'The connection was interrupted. Reload to check the latest revision.'

/** All requests use the host's current signed session. Never replay a model turn or a mutation. */
export const workshop = async <C extends WorkshopCommand>(
  command: C, signal?: AbortSignal, watch?: { channel: string; key: string },
): Promise<ResponseFor<C['action']>> => {
  const response = await fetch('/api/workshop', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal, headers: {
      'content-type': 'application/json',
      ...(watch && { 'x-workshop-preview': watch.channel + '.' + watch.key }),
    }, body: JSON.stringify(command),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const code = body?.code ?? body?.error?.code
    throw new WorkshopFailure(typeof code === 'string' && Object.hasOwn(messages, code)
      ? code : response.status === 403 || response.status === 401 ? 'FORBIDDEN'
        : response.status === 409 ? 'CONFLICT' : 'UNAVAILABLE', response.status)
  }
  return response.json()
}
