import { useState } from 'react'
import type { WorkshopState } from '@gadgets/workshop-shared/dispatch'
import type { WorkshopHost } from './host'
import { GadgetLibrary } from './GadgetLibrary'
import { DispatchWorkspace } from './DispatchWorkspace'
import { WorkshopSurface } from './WorkshopSurface'

const Editor = (host: WorkshopHost) => {
  const [draft, setDraft] = useState<WorkshopState | null>(null)
  return draft
    ? <DispatchWorkspace {...host} key={draft.appId} initial={draft} onClose={() => setDraft(null)} />
    : <GadgetLibrary onOpen={setDraft} />
}

export const DispatchEditor = (host: WorkshopHost) => (
  <WorkshopSurface><Editor {...host} /></WorkshopSurface>
)
