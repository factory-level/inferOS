import { useEffect, useState } from 'react'
import { useOptionalAuthenticatedApi } from '../../AuthContext'
import { useServerConfig } from '../../ServerConfigContext'
import { useActiveSpace } from '../navigation/useActiveSpace'
import {
  createShellSearch,
  type ShellAvailability,
  type ShellHit,
  type ShellOpening,
  type ShellSearch,
  type ShellSearchResult,
} from './shellSearch'

/** What the shell shows of Space search for the current query. */
export type ShellSearchView =
  /** No Space search here: no InferLab, no active Space, switched off, or a blank query. */
  | { status: 'off' }
  | { status: 'searching'; spaceName: string }
  | { status: 'answer'; spaceName: string; hits: ShellHit[]; keyword: boolean; partial: boolean }
  /** Search failed: only the person's own workspaces and Blueprints are listed. */
  | { status: 'error'; spaceName: string; timeout: boolean }

const DEBOUNCE_MS = 250

/**
 * Space search for the ⌘K palette while it is `open`. It needs the person's InferLab sign-in and
 * an active Space InferOps holds; without either it stays off, and the palette keeps its local
 * lookup of the person's own workspaces and Blueprints.
 *
 * A session belongs to one person in one Space: switching Space, signing out or closing the
 * palette disposes it, which aborts the request in flight and drops every result it gave. Typing
 * only ever calls InferOps; it sets up no observer and opens no account prompt.
 */
export const useShellSearch = (open: boolean, query: string) => {
  const inferlab = useServerConfig()?.customerApps?.pod
  const auth = useOptionalAuthenticatedApi()
  const userId = auth?.isCurrentUserConfirmed ? auth.currentUser?.id : undefined
  const space = useActiveSpace()
  const active = space.status === 'ready' && !space.legacy && !space.forThisPage ? space.space : undefined
  const trusted = [inferlab?.inferlab, inferlab?.work, inferlab?.crm, space.navigation?.work, space.navigation?.crm]
    .filter((o): o is string => !!o)
  const scope = open && inferlab && userId && active ? `${userId}\u0000${active.spaceId}` : null

  const [session, setSession] = useState<{
    scope: string
    search: ShellSearch
    availability: ShellAvailability | 'checking'
  } | null>(null)
  // Keyed by query, so an answer for an earlier query is never shown under a later one.
  const [answer, setAnswer] = useState<{ scope: string; query: string; result: ShellSearchResult } | null>(null)

  const trustedKey = trusted.join(' ')
  const workOrigin = space.navigation?.work ? new URL(space.navigation.work).origin : undefined
  useEffect(() => {
    if (!scope || !inferlab || !active) return
    const search = createShellSearch({
      origin: inferlab.inferlab,
      spaceId: active.spaceId,
      here: window.location.origin,
      trusted: trustedKey.split(' ').filter(Boolean),
      workOrigin,
    })
    let live = true
    setSession({ scope, search, availability: 'checking' })
    void search.availability().then((availability) => {
      if (live) setSession({ scope, search, availability })
    })
    return () => {
      live = false
      search.dispose()
      setSession(null)
      setAnswer(null)
    }
    // `scope` names the person and the Space; the origins come with the deployment.
  }, [scope, trustedKey, workOrigin]) // eslint-disable-line react-hooks/exhaustive-deps

  const current = session?.scope === scope ? session : null
  const q = query.trim()
  // Not before the probe answers: a Space with search switched off never receives a query. A failed
  // probe still searches, so the failure is labelled rather than search silently missing.
  const serving = current?.availability === 'available' || current?.availability === 'error'
  const disabled = answer?.scope === scope && answer.result.kind === 'disabled'

  useEffect(() => {
    if (!current || !serving || !q) return
    const timer = window.setTimeout(() => {
      void current.search.search(q).then((result) => {
        if (result) setAnswer({ scope: current.scope, query: q, result })
      })
    }, DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [current, serving, q])

  let view: ShellSearchView = { status: 'off' }
  if (current && active && serving && q && !disabled) {
    const spaceName = active.spaceName
    const result = answer?.scope === current.scope && answer.query === q ? answer.result : null
    view =
      !result ? { status: 'searching', spaceName }
      : result.kind === 'answer' ? { status: 'answer', spaceName, hits: result.hits, keyword: result.keyword, partial: result.partial }
      : result.kind === 'error' ? { status: 'error', spaceName, timeout: result.timeout }
      : { status: 'off' }
  }

  const openHit = async (hit: ShellHit): Promise<ShellOpening> =>
    current ? current.search.open(hit.target) : { kind: 'error' }

  return { view, openHit, preview: current?.search.preview, scope: current?.scope ?? null }
}
