// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { ActiveSpaceStore } from './activeSpaceStore'

const ORIGIN = 'http://localhost:32700'
const user = 'subject~http%3A%2F%2Flocalhost%3A37780~owner'
const DRONE = '00000000-0000-4000-8000-000000000011'
const ELECTRICAL = '00000000-0000-4000-8000-000000000021'
const spaces = [{ spaceId: ELECTRICAL, spaceName: 'Electrical' }, { spaceId: DRONE, spaceName: 'Drone' }]

type Call = { method: string; path: string; body?: unknown }

/**
 * A fake InferOps: `/auth/company` answers `company`; `PUT /auth/active-space` answers by
 * `put`. Each answer can be held, to deliver responses out of order.
 */
const inferops = (company: Record<string, unknown>) => {
  const calls: Call[] = []
  const held: (() => void)[] = []
  let hold = false
  let put: (spaceId: string) => Response = spaceId => {
    const at = new Date(Date.parse(String(company.activeSpaceUpdatedAt ?? 0)) + 1000).toISOString()
    company = { ...company, activeSpaceId: spaceId, activeSpaceUpdatedAt: at }
    return Response.json({ activeSpaceId: spaceId, activeSpaceUpdatedAt: at })
  }
  const fetcher = (async (input: URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) as { spaceId: string } : undefined
    calls.push({ method, path: input.pathname, body })
    const respond = () => method === 'PUT' ? put(body!.spaceId)
      : Response.json({ principalId: 'owner', spaces, pod: { inferlab: ORIGIN }, ...company })
    if (!hold) return respond()
    const snapshot = respond()
    return new Promise<Response>(resolve => held.push(() => resolve(snapshot)))
  }) as unknown as typeof fetch
  return {
    fetcher, calls,
    set company(value: Record<string, unknown>) { company = value },
    get company() { return company },
    hold(on: boolean) { hold = on },
    release(index: number) { held.splice(index, 1)[0]!() },
    refuse(status: number, code: string) { put = () => Response.json({ code }, { status }) },
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('ActiveSpaceStore', () => {
  it('shows the active Space InferOps holds, reading only, on load and focus', async () => {
    const server = inferops({ activeSpaceId: DRONE, activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    const stop = store.subscribe(() => {})
    await settle()
    expect(store.view.space).toEqual({ spaceId: DRONE, spaceName: 'Drone' })
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(server.calls.map(call => call.method)).toEqual(['GET', 'GET'])
    stop()
  })

  it('says "Choose a Space" when none is active, and never picks the first', async () => {
    const server = inferops({ activeSpaceId: null, activeSpaceUpdatedAt: null })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    expect(store.view.space).toBeUndefined()
    expect(store.view.status).toBe('ready')
    expect(store.view.legacy).toBe(false)
  })

  it('adopts a ?space= hand-off once InferOps accepts it, and reports the hint as handled', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    store.offer(`?space=${DRONE}`)
    await settle()
    expect(server.calls.filter(call => call.method === 'PUT')).toEqual([{ method: 'PUT', path: '/auth/active-space', body: { spaceId: DRONE } }])
    expect(store.view.space?.spaceId).toBe(DRONE)
    expect(store.view.handledHint).toBe(DRONE)
    store.offer(`?space=${DRONE}`)
    await settle()
    expect(server.calls.filter(call => call.method === 'PUT')).toHaveLength(1)
  })

  it('keeps the server\'s Space when a hand-off is refused, and shows why', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z' })
    server.refuse(403, 'no_grant')
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    store.offer(`?space=${DRONE}`)
    await settle()
    expect(store.view.space?.spaceId).toBe(ELECTRICAL)
    expect(store.view.notice).toBe("You don't have access to that Space.")
    expect(store.view.handledHint).toBeUndefined()
  })

  it('refuses a link naming two different Spaces, and writes nothing', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceUpdatedAt: null })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    store.offer(`?space=${DRONE}&workspace=${ELECTRICAL}`)
    await settle()
    expect(store.view.notice).toContain('two different Spaces')
    expect(server.calls.every(call => call.method === 'GET')).toBe(true)
  })

  it('ignores a read sent before a switch, so a stale focus read cannot undo it', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    server.hold(true)
    const stale = store.read()                   // answers ELECTRICAL, held
    const switched = store.switchTo(DRONE)      // answers DRONE, held
    server.release(1)
    expect(await switched).toBe(true)
    server.release(0)
    await stale
    expect(store.view.space?.spaceId).toBe(DRONE)
  })

  it('ignores a read answering an older change than the one shown, as from another tab', async () => {
    const server = inferops({ activeSpaceId: DRONE, activeSpaceUpdatedAt: '2026-12-09T10:00:05.000Z' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    server.company = { activeSpaceId: ELECTRICAL, activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z' }
    await store.read()
    expect(store.view.space?.spaceId).toBe(DRONE)
    server.company = { activeSpaceId: ELECTRICAL, activeSpaceUpdatedAt: '2026-12-09T10:00:09.000Z' }
    await store.read()
    expect(store.view.space?.spaceId).toBe(ELECTRICAL)
  })

  it('in legacy mode uses ?space= for this page only, writes nothing, and cannot switch', async () => {
    const server = inferops({})
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    expect(store.view.legacy).toBe(true)
    expect(store.view.space).toBeUndefined()
    store.offer(`?space=${DRONE}`)
    await settle()
    expect(store.view).toMatchObject({ space: { spaceId: DRONE }, forThisPage: true })
    expect(store.view.handledHint).toBeUndefined()
    expect(server.calls.every(call => call.method === 'GET')).toBe(true)
    await expect(store.switchTo(ELECTRICAL)).rejects.toThrow(/no active Space/)
  })
})
