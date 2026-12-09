import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useLocation, useRouter } from '@tanstack/react-router'
import { useOptionalAuthenticatedApi } from '../../AuthContext'
import { useServerConfig } from '../../ServerConfigContext'
import { activeSpaceStore, type ActiveSpaceStore, type ActiveSpaceView } from './activeSpaceStore'
import { spaceHint, withoutSpaceHint } from './customerSpace'

const NONE_ACCEPTED: ReadonlyMap<string, string> = new Map()
const SIGNED_OUT: ActiveSpaceView = {
  status: 'error', error: 'Sign in to choose a Space.', legacy: false, spaces: [], forThisPage: false,
  switching: false, accepted: NONE_ACCEPTED,
}
const NO_INFERLAB: ActiveSpaceView = {
  status: 'ready', legacy: false, spaces: [], forThisPage: false, switching: false, accepted: NONE_ACCEPTED,
  creationSpaceId: null,
}
const noStore = () => () => {}

/**
 * The person's InferLab Space as InferOps holds it (space-contract.md), with the `store` that
 * switches it. Without InferLab configured there are no Spaces and no store.
 */
export const useActiveSpace = (): ActiveSpaceView & { store?: ActiveSpaceStore } => {
  // The InferLab client's origin, which proxies its API under the same origin with the person's
  // session cookie. A deployed inferOS calling a separate API origin is FAC-441.
  const inferlab = useServerConfig()?.customerApps?.pod.inferlab
  const auth = useOptionalAuthenticatedApi()
  const userId = auth?.isCurrentUserConfirmed ? auth.currentUser?.id : undefined
  const store = inferlab && userId ? activeSpaceStore(inferlab, userId) : undefined
  // One subscribe function per store: a new one each render would make React unsubscribe and
  // subscribe again on every render, and each stop aborts the store's read of InferOps.
  const subscribe = useCallback(
    (listener: () => void) => store ? store.subscribe(listener) : noStore(),
    [store],
  )
  const view = useSyncExternalStore(
    subscribe,
    () => store?.view ?? (inferlab ? SIGNED_OUT : NO_INFERLAB),
  )
  return store ? { ...view, store } : view
}

/**
 * Takes this page's `?space=` hand-off into `store`, once per visit to a history entry, and drops
 * it from the URL once InferOps has accepted that very hand-off, keeping the other parameters and
 * the fragment. Used where the Space is shown, so a page with Spaces always handles its hand-off.
 */
export const useSpaceHandoff = (store: ActiveSpaceStore | undefined, accepted: ReadonlyMap<string, string>): void => {
  const location = useLocation()
  const occurrence = location.state?.__TSR_key ?? location.state?.key ?? location.href
  // The URL as the browser has it. The router's own `searchStr` is its parsed search written back,
  // a repeated key as one JSON array, and its navigation writes a URL the same way.
  const router = useRouter()
  const { pathname, search, hash } = router.history.location
  useEffect(() => { store?.offer(search, occurrence) }, [store, search, occurrence])
  useEffect(() => {
    const spaceId = accepted.get(occurrence)
    if (!store || spaceId === undefined) return
    const hint = spaceHint(search)
    store.acknowledge(occurrence)
    if (!hint || !('spaceId' in hint) || hint.spaceId !== spaceId) return
    // The URL exactly as it was, less the hint: repeated keys, their order and the fragment kept.
    // The entry's own state kept: only the URL changes.
    router.history.replace(`${pathname}${withoutSpaceHint(search)}${hash}`, router.history.location.state)
  }, [store, accepted, occurrence, search, pathname, hash, router])
}

/**
 * Resolves, when a workspace's creation is committed, the Space it is created in: the active Space
 * InferOps holds once every pending switch and hand-off has an answer, or null for none (also when
 * InferLab isn't configured). It waits for the first read too, and throws when the Space can't be
 * known, rather than create in a Space not chosen.
 */
export const useCreationSpace = (): (() => Promise<string | null>) => {
  const { store } = useActiveSpace()
  const configured = useServerConfig()?.customerApps !== undefined
  return useCallback(async () => {
    if (!store) {
      if (configured) throw new Error('Sign in to inferlab to choose the Space for a new workspace.')
      return null
    }
    // Waits for the first read and for any switch or hand-off still awaiting InferOps.
    await store.settled()
    const spaceId = store.view.creationSpaceId
    if (spaceId === undefined) throw new Error(store.view.error ?? 'Could not verify your Space.')
    return spaceId
  }, [store, configured])
}
