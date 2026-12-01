import { useEffect, useState } from 'react'
import { useOptionalAuthenticatedApi } from '../../AuthContext'
import { resolveCustomerSpace, type CustomerSpaceNavigation } from './customerSpace'

export const useCustomerSpace = (inferlab: string | undefined, open: boolean, search: string) => {
  const auth = useOptionalAuthenticatedApi()
  const userId = auth?.isCurrentUserConfirmed ? auth.currentUser?.id : undefined
  const [state, setState] = useState<{ userId?: string; inferlab?: string; open?: boolean; search?: string; navigation?: CustomerSpaceNavigation; error?: string }>({})
  useEffect(() => {
    if (!inferlab || !userId) return
    let controller: AbortController | undefined
    const load = async () => {
      controller?.abort()
      const request = new AbortController()
      controller = request
      setState({ userId, inferlab, open, search })
      try {
        const response = await fetch(new URL('/auth/company', inferlab), {
          credentials: 'include', cache: 'no-store', signal: request.signal,
        })
        if (!response.ok) throw new Error('Could not verify your Space. Return to inferlab to sign in.')
        const key = `inferlab.navigationSpace:${userId}`
        const requested = new URLSearchParams(search).get('space') ?? sessionStorage.getItem(key)
        const navigation = resolveCustomerSpace(await response.json(), userId, requested)
        if (request.signal.aborted) return
        sessionStorage.setItem(key, navigation.spaceId)
        setState({ userId, inferlab, open, search, navigation })
      } catch (error) {
        if (!request.signal.aborted) setState({ userId, inferlab, open, search, error: error instanceof Error ? error.message : 'Could not verify your Space.' })
      }
    }
    void load()
    window.addEventListener('focus', load)
    return () => { controller?.abort(); window.removeEventListener('focus', load) }
  }, [inferlab, userId, open, search])
  if (!userId) return { error: 'Sign in to choose a Space.' }
  return state.userId === userId && state.inferlab === inferlab && state.open === open && state.search === search ? state : {}
}
