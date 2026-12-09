import { useEffect, useSyncExternalStore } from 'react'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useOptionalAuthenticatedApi } from '../../AuthContext'
import { useServerConfig } from '../../ServerConfigContext'
import { activeSpaceStore, type ActiveSpaceStore, type ActiveSpaceView } from './activeSpaceStore'
import { withoutSpaceHint } from './customerSpace'

const SIGNED_OUT: ActiveSpaceView = {
  status: 'error', error: 'Sign in to choose a Space.', legacy: false, spaces: [], forThisPage: false, switching: false,
}
const NO_INFERLAB: ActiveSpaceView = { status: 'ready', legacy: false, spaces: [], forThisPage: false, switching: false }
const noStore = () => () => {}

/**
 * The person's InferLab Space as InferOps holds it (space-contract.md), with the `store` that
 * switches it. Without InferLab configured there are no Spaces and no store.
 */
export const useActiveSpace = (): ActiveSpaceView & { store?: ActiveSpaceStore } => {
  const inferlab = useServerConfig()?.customerApps?.pod.inferlab
  const auth = useOptionalAuthenticatedApi()
  const userId = auth?.isCurrentUserConfirmed ? auth.currentUser?.id : undefined
  const store = inferlab && userId ? activeSpaceStore(inferlab, userId) : undefined
  const view = useSyncExternalStore(
    store ? listener => store.subscribe(listener) : noStore,
    () => store?.view ?? (inferlab ? SIGNED_OUT : NO_INFERLAB),
  )
  return store ? { ...view, store } : view
}

/**
 * Takes this page's `?space=` hand-off into `store` once, and drops it from the URL when InferOps
 * accepts it. Used where the Space is shown, so a page with Spaces always handles its hand-off.
 */
export const useSpaceHandoff = (store: ActiveSpaceStore | undefined, handledHint: string | undefined): void => {
  const search = useLocation({ select: location => location.searchStr })
  const navigate = useNavigate()
  useEffect(() => { store?.offer(search) }, [store, search])
  useEffect(() => {
    if (!handledHint || withoutSpaceHint(search) === search) return
    void navigate({ to: '.', search: Object.fromEntries(new URLSearchParams(withoutSpaceHint(search))) as never, replace: true })
  }, [handledHint, search, navigate])
}
