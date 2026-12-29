import { createContext, useContext, useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import { WorkshopButton } from '../../components/WorkshopControls'
import styles from './workshop.css?inline'

// Vite compiles the actual Workshop/Kumo theme. Keep its preflight, tokens and utilities inside
// this surface and leave the injected Work map under its own renderer's styles.
const scoped = `@scope (.workshop-dispatch) to (.wr-map) { ${styles.replace(/:root|:host\b/g, ':scope')} }`
type Notice = { source: 'roads' | 'visit' | 'release' | 'location'; resourceId?: string }
type PreviewStatus = 'preview-pending' | 'preview-current'
type Channel = { events: EventSource; id: string }
const Feed = createContext<Channel | null>(null)

export const useWorkshopChanges = (refresh: (event: Notice) => void, onCheck?: (key: string, status: PreviewStatus) => void) => {
  const channel = useContext(Feed)
  const stream = channel?.events
  const onPreviewCheck = useEffectEvent((key: string, status: PreviewStatus) => onCheck?.(key, status))
  const onCurrentChange = useEffectEvent(refresh)
  useEffect(() => {
    if (!stream) return
    const onChange = (message: MessageEvent<string>) => {
      let data: unknown
      try { data = JSON.parse(message.data) } catch { return }
      if (!data || typeof data !== 'object') return
      if ('type' in data && (data.type === 'preview-pending' || data.type === 'preview-current')) {
        if ('key' in data && typeof data.key === 'string') onPreviewCheck(data.key, data.type)
        return
      }
      if (!('source' in data) || ('type' in data && data.type === 'revoke')) return
      const source = data.source
      if (source !== 'roads' && source !== 'visit' && source !== 'release' && source !== 'location') return
      const resourceId = 'resourceId' in data && typeof data.resourceId === 'string' ? data.resourceId : undefined
      onCurrentChange({ source, resourceId })
    }
    stream.addEventListener('message', onChange)
    stream.addEventListener('change', onChange)
    return () => {
      stream.removeEventListener('message', onChange)
      stream.removeEventListener('change', onChange)
    }
  }, [stream])
  return channel?.id
}

/** Losing the live authority channel unmounts the private conversation and all current reads. */
export const WorkshopSurface = ({ children }: { children: ReactNode }) => {
  const [attempt, setAttempt] = useState(0)
  const [access, setAccess] = useState(0)
  const [connection, setConnection] = useState<Channel | 'connecting' | 'offline' | 'revoked'>('connecting')
  useEffect(() => {
    const id = crypto.randomUUID()
    const events = new EventSource('/api/workshop/events?watch=' + id)
    let active = true
    const stop = (status: 'offline' | 'revoked') => {
      if (!active) return
      active = false
      events.close()
      setConnection(status)
    }
    events.addEventListener('open', () => { if (active) setConnection({ events, id }) })
    events.addEventListener('error', () => stop('offline'))
    events.addEventListener('revoke', () => stop('revoked'))
    const checkAccess = (event: MessageEvent<string>) => {
      if (!active) return
      try {
        const message = JSON.parse(event.data)
        if (message?.type === 'revoke') stop('revoked')
        // A changed permission invalidates every previously rendered field, including list titles.
        else if (message?.source === 'access') setAccess(value => value + 1)
      } catch {
        stop('offline')
      }
    }
    events.addEventListener('message', checkAccess)
    events.addEventListener('change', checkAccess)
    return () => {
      active = false
      events.close()
    }
  }, [attempt])
  return (
    <div className="workshop-dispatch" style={{height: '100%', minWidth: 0}}>
      <style>{scoped}</style>
      <div className="relative flex h-full min-h-[min(32rem,100dvh,100%)] flex-col overflow-hidden bg-kumo-base font-sans text-sm text-kumo-default">
        {typeof connection === 'string' ? (
          <div className="m-auto max-w-md space-y-4 p-6 text-center" role="status">
            <p>{connection === 'connecting' ? 'Connecting to Workshop…'
              : connection === 'revoked' ? 'Access changed. Reopen Workshop with your current permissions.'
                : 'Live updates disconnected. Reconnect to check the current version.'}</p>
            {connection !== 'connecting' && (
              <WorkshopButton onClick={() => {
                setConnection('connecting')
                setAttempt(value => value + 1)
              }}>Reconnect</WorkshopButton>
            )}
          </div>
        ) : <Feed key={access} value={connection}>{children}</Feed>}
      </div>
    </div>
  )
}
