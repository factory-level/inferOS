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
 * A fake InferOps: `/auth/company` answers `company`; `PUT /auth/active-space` stores the choice
 * with the next version, or answers as `refuse` set. Each answer can be held, to deliver responses
 * out of order: it is computed when the request arrives, as the server's would be.
 */
const inferops = (company: Record<string, unknown>) => {
  const calls: Call[] = []
  const held: (() => void)[] = []
  let hold = false
  let refused: Response | undefined
  const put = (spaceId: string): Response => {
    if (refused) return refused.clone()
    const version = String(BigInt(String(company.activeSpaceVersion ?? '0')) + 1n)
    company = { ...company, activeSpaceId: spaceId, activeSpaceVersion: version }
    return Response.json({ activeSpaceId: spaceId, activeSpaceVersion: version })
  }
  const fetcher = (async (input: URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) as { spaceId: string } : undefined
    calls.push({ method, path: input.pathname, body })
    const answer = method === 'PUT' ? put(body!.spaceId)
      : Response.json({ principalId: 'owner', name: 'Acme', spaces, pod: { inferlab: ORIGIN }, ...company })
    if (!hold) return answer
    return new Promise<Response>(resolve => held.push(() => resolve(answer)))
  }) as unknown as typeof fetch
  return {
    fetcher, calls,
    set company(value: Record<string, unknown>) { company = value },
    get company() { return company },
    hold(on: boolean) { hold = on },
    release(index: number) { held.splice(index, 1)[0]!() },
    get held() { return held.length },
    refuse(status: number, code: string) { refused = Response.json({ success: false, error: { code, message: 'refused' } }, { status }) },
    accept() { refused = undefined },
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))
const puts = (calls: Call[]) => calls.filter(call => call.method === 'PUT').map(call => (call.body as { spaceId: string }).spaceId)

describe('ActiveSpaceStore', () => {
  it('shows the active Space and the company InferOps holds, reading only, on load and focus', async () => {
    const server = inferops({ activeSpaceId: DRONE, activeSpaceVersion: '4' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    const stop = store.subscribe(() => {})
    await settle()
    expect(store.view.space).toEqual({ spaceId: DRONE, spaceName: 'Drone' })
    expect(store.view.companyName).toBe('Acme')
    expect(store.view.creationSpaceId).toBe(DRONE)
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(server.calls.map(call => call.method)).toEqual(['GET', 'GET'])
    stop()
  })

  it('says "Choose a Space" when none is active, never picks the first, and creates in none', async () => {
    const server = inferops({ activeSpaceId: null, activeSpaceVersion: null })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    expect(store.view.creationSpaceId).toBeUndefined()
    await store.read()
    expect(store.view.space).toBeUndefined()
    expect(store.view.status).toBe('ready')
    expect(store.view.creationSpaceId).toBeNull()
  })

  it('PUTs a hand-off even when it names the Space shown, and accepts it for its own URL visit', async () => {
    const server = inferops({ activeSpaceId: DRONE, activeSpaceVersion: '1' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    store.offer(`?space=${DRONE}`, 'visit-1')
    await settle()
    expect(puts(server.calls)).toEqual([DRONE])
    expect([...store.view.accepted]).toEqual([['visit-1', DRONE]])
    // The same visit, re-rendered, is not offered again; a new visit to the same link is.
    store.offer(`?space=${DRONE}`, 'visit-1')
    store.offer(`?space=${DRONE}`, 'visit-2')
    await settle()
    expect(puts(server.calls)).toEqual([DRONE, DRONE])
    store.acknowledge('visit-1')
    expect([...store.view.accepted]).toEqual([['visit-2', DRONE]])
  })

  it('accepts a later hand-off on its own, after an earlier one for another Space', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceVersion: '1' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    store.offer(`?space=${DRONE}`, 'visit-1')
    await settle()
    server.refuse(403, 'no_grant')
    store.offer(`?space=${ELECTRICAL}`, 'visit-2')
    await settle()
    expect(puts(server.calls)).toEqual([DRONE, ELECTRICAL])
    expect([...store.view.accepted]).toEqual([['visit-1', DRONE]])
    expect(store.view.notice).toBe("You don't have access to that Space.")
    expect(store.view.space?.spaceId).toBe(DRONE)
    store.dismissNotice()
    expect(store.view.notice).toBeUndefined()
    expect(store.view.space?.spaceId).toBe(DRONE)
    expect(puts(server.calls)).toEqual([DRONE, ELECTRICAL])
  })

  it('refuses a link naming two different Spaces, and writes nothing', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceVersion: null })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    store.offer(`?space=${DRONE}&workspace=${ELECTRICAL}`, 'visit-1')
    await settle()
    expect(store.view.notice).toContain('two different Spaces')
    expect(puts(server.calls)).toEqual([])
  })

  it('drops a read answering an older choice than the one shown, but takes its Space list', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceVersion: '1' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    server.hold(true)
    const stale = store.read()                  // answers ELECTRICAL at version 1, held
    const switched = store.switchTo(DRONE)      // answers DRONE at version 2, held
    server.release(1)
    expect(await switched).toBe(true)
    server.release(0)
    await stale
    expect(store.view.space?.spaceId).toBe(DRONE)
    server.hold(false)
    server.company = { activeSpaceId: DRONE, activeSpaceVersion: '2', spaces: [spaces[1]] }
    await store.read()
    expect(store.view.spaces).toEqual([spaces[1]])
  })

  it('orders overlapping switches by version: the older answer, landing last, changes nothing', async () => {
    const server = inferops({ activeSpaceId: null, activeSpaceVersion: null })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    server.hold(true)
    const first = store.switchTo(ELECTRICAL)    // version 1
    const second = store.switchTo(DRONE)        // version 2
    server.release(1)
    expect(await second).toBe(true)
    expect(store.view).toMatchObject({ space: { spaceId: DRONE }, switching: false })
    server.release(0)
    expect(await first).toBe(true)
    expect(store.view).toMatchObject({ space: { spaceId: DRONE }, switching: false })
  })

  it('lets only the latest switch end the busy state or show a failure', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceVersion: '1' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    server.hold(true)
    server.refuse(403, 'no_grant')
    const older = store.switchTo(DRONE)         // refused, held
    server.accept()
    const latest = store.switchTo(DRONE)        // accepted, held
    server.release(0)
    expect(await older).toBe(false)
    expect(store.view).toMatchObject({ switching: true, notice: undefined })
    server.release(0)
    expect(await latest).toBe(true)
    expect(store.view).toMatchObject({ switching: false, notice: undefined, space: { spaceId: DRONE } })
  })

  it('in legacy mode shows only this page\'s ?space=, persists nothing, and creates in no Space', async () => {
    const server = inferops({})
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    expect(store.view.legacy).toBe(true)
    expect(store.view.space).toBeUndefined()
    store.offer(`?space=${DRONE}`, 'visit-1')
    await settle()
    expect(store.view).toMatchObject({ space: { spaceId: DRONE }, forThisPage: true, creationSpaceId: null })
    expect(puts(server.calls)).toEqual([])
    store.offer('', 'visit-2')
    expect(store.view.space).toBeUndefined()
    await expect(store.switchTo(ELECTRICAL)).rejects.toThrow(/no active Space/)
  })

  it('in legacy mode never picks the only Space for the person', async () => {
    const server = inferops({ spaces: [spaces[1]] })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    expect(store.view).toMatchObject({ legacy: true, space: undefined, creationSpaceId: null })
  })

  // FAC-438 round 3: a creation committed while a switch or hand-off awaits InferOps waits for it.
  it('settles only once a held hand-off is answered', async () => {
    const server = inferops({ activeSpaceId: ELECTRICAL, activeSpaceVersion: '1' })
    const store = new ActiveSpaceStore(ORIGIN, user, server.fetcher)
    await store.read()
    server.hold(true)
    store.offer(`?space=${DRONE}`, 'visit-1')
    let settled = false
    const waiting = store.settled().then(() => { settled = true })
    await settle()
    expect(settled).toBe(false)
    expect(store.view.creationSpaceId).toBe(ELECTRICAL)
    server.release(0)
    await waiting
    expect(store.view.creationSpaceId).toBe(DRONE)
  })

  // A component remounting (a full-page hand-off load does) unsubscribes and subscribes again while
  // the first read is in flight. The stop aborts that read; the new subscriber must read anew, and the
  // abort must never show as an error.
  it('reads anew for a subscriber that arrives after a stop aborted the read in flight', async () => {
    const requests: AbortSignal[] = []
    const fetcher = (async (_input: URL, init?: RequestInit) => {
      const signal = init!.signal!
      requests.push(signal)
      if (requests.length === 1) {
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new DOMException('signal is aborted without reason', 'AbortError'))))
      }
      return Response.json({ principalId: 'owner', name: 'Acme', spaces, pod: { inferlab: ORIGIN },
        activeSpaceId: DRONE, activeSpaceVersion: '4' })
    }) as unknown as typeof fetch
    const store = new ActiveSpaceStore(ORIGIN, user, fetcher)
    const first = store.subscribe(() => {})
    first()                              // unmounted while /auth/company is in flight
    store.subscribe(() => {})            // mounted again
    await store.settled()
    await settle()
    expect(requests).toHaveLength(2)
    expect(requests[0]!.aborted).toBe(true)
    expect(store.view.error).toBeUndefined()
    expect(store.view.space?.spaceId).toBe(DRONE)
  })

  // The stop can land after the response but before its body is read: that read must then publish
  // nothing, neither the Space nor a hand-off taken on its answer.
  it('publishes nothing from a read stopped while its body was still being read', async () => {
    const calls: string[] = []
    let releaseBody!: () => void
    const fetcher = (async (input: URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${input.pathname}`)
      const body = { principalId: 'owner', name: 'Acme', spaces, pod: { inferlab: ORIGIN },
        activeSpaceId: DRONE, activeSpaceVersion: '4' }
      // A body that resolves whatever the signal says, as one already buffered does.
      return { ok: true, json: () => new Promise((resolve) => { releaseBody = () => resolve(body) }) }
    }) as unknown as typeof fetch
    const store = new ActiveSpaceStore(ORIGIN, user, fetcher)
    const unsubscribe = store.subscribe(() => {})
    store.offer(`?space=${ELECTRICAL}`, 'visit-1')
    await settle()
    unsubscribe()                        // stopped once the response is in, before its body is read
    releaseBody()
    await settle()
    expect(calls).toEqual(['GET /auth/company'])
    expect(store.view.space).toBeUndefined()
    expect(store.view.error).toBeUndefined()
  })
})
