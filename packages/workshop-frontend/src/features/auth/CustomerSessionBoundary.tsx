import { Button } from '@cloudflare/kumo'
import { useEffect, useState, type ReactNode } from 'react'
import { useRpcStub } from '../../RpcContext'
import { useServerConfig, useServerConfigError } from '../../ServerConfigContext'
import { prepareCustomerSession } from './customerSession'

// One bootstrap per document, including StrictMode replays. A new document checks the central
// account again; reconnecting the transport does not tear down an already verified identity.
let preparation: Promise<boolean> | undefined

export const CustomerSessionBoundary = ({ children }: { children: ReactNode }) => {
  const api = useRpcStub()
  const config = useServerConfig()
  const configError = useServerConfigError()
  const [state, setState] = useState<{ ready: boolean; error?: string }>({ ready: false })
  useEffect(() => {
    if (!config) return
    let active = true
    preparation ??= prepareCustomerSession(api, config)
    preparation.then(ready => { if (active) setState({ ready }) }, error => {
      if (active) setState({ ready: false, error: error instanceof Error ? error.message : 'Could not verify your sign-in.' })
    })
    return () => { active = false }
  }, [api, config])
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) location.reload() }
    window.addEventListener('pageshow', restored)
    return () => window.removeEventListener('pageshow', restored)
  }, [])
  const error = configError ? 'Could not load this app. Reload to try again.' : state.error
  if (state.ready && !configError) return children
  return <div role="status" className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center text-kumo-default">
    <p>{error ?? 'Checking your inferlab sign-in…'}</p>
    {error && <Button onClick={() => location.reload()}>Reload</Button>}
    {error && config?.customerApps && <a className="underline" href={config.customerApps.pod.inferlab}>Return to inferlab</a>}
  </div>
}
