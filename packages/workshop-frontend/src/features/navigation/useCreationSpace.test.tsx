// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
// FAC-438 round 3: a workspace or blueprint creation committed while a switch or a hand-off is still
// waiting for InferOps waits for its answer, so it is made in the Space the person last chose. Both
// the home prompt and the blueprint page resolve their Space with this hook.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActiveSpaceStore } from './activeSpaceStore'

const ORIGIN = 'http://localhost:32700'
const ELECTRICAL = '00000000-0000-4000-8000-00000000c100'
const DRONE = '00000000-0000-4000-8000-00000000c200'
/** The inferOS account of InferLab principal `owner`. */
const USER = 'subject~http%3A%2F%2Flocalhost%3A37780~owner'
const state = vi.hoisted(() => ({ store: undefined as unknown }))

vi.mock('../../AuthContext', () => ({
  useOptionalAuthenticatedApi: () => ({ isCurrentUserConfirmed: true, currentUser: { id: 'subject~http%3A%2F%2Flocalhost%3A37780~owner' } }),
}))
vi.mock('../../ServerConfigContext', () => ({
  useServerConfig: () => ({ customerApps: { name: 'inferOS', pod: { inferlab: 'http://localhost:32700' } } }),
}))
vi.mock('./activeSpaceStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./activeSpaceStore')>()),
  activeSpaceStore: () => state.store,
}))

import { useCreationSpace } from './useActiveSpace'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** InferOps answering `/auth/company` with Electrical active, and holding each PUT until released. */
const inferops = () => {
  let company = { activeSpaceId: ELECTRICAL, activeSpaceVersion: '1' }
  const held: { resolve: () => void; refuse: () => void }[] = []
  const fetcher = (async (_input: URL, init?: RequestInit) => {
    if (init?.method !== 'PUT') {
      return Response.json({ principalId: 'owner', name: 'Acme', pod: { inferlab: ORIGIN }, ...company,
        spaces: [{ spaceId: ELECTRICAL, spaceName: 'Electrical' }, { spaceId: DRONE, spaceName: 'Drone' }] })
    }
    const { spaceId } = JSON.parse(String(init.body)) as { spaceId: string }
    return new Promise<Response>(resolve => held.push({
      resolve: () => {
        company = { activeSpaceId: spaceId, activeSpaceVersion: String(Number(company.activeSpaceVersion) + 1) }
        resolve(Response.json(company))
      },
      refuse: () => resolve(Response.json({ code: 'FORBIDDEN' }, { status: 403 })),
    }))
  }) as unknown as typeof fetch
  return { fetcher, held }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('useCreationSpace', () => {
  let container: HTMLDivElement
  let root: Root
  let creationSpace: () => Promise<string | null>
  const Probe = () => { creationSpace = useCreationSpace(); return null }

  beforeEach(async () => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const mount = async () => {
    const server = inferops()
    const store = new ActiveSpaceStore(ORIGIN, USER, server.fetcher)
    state.store = store
    await act(async () => root.render(<Probe />))
    await store.read()
    return { server, store }
  }

  const pending = (promise: Promise<string | null>) => {
    let answer: string | null | undefined
    void promise.then(value => { answer = value })
    return () => answer
  }

  it('waits for a hand-off held in InferOps, then creates in the handed-off Space', async () => {
    const { server, store } = await mount()
    store.offer(`?space=${DRONE}`, 'visit-1')
    await settle()
    expect(server.held).toHaveLength(1)
    const answer = pending(creationSpace())
    await settle()
    expect(answer()).toBeUndefined()   // the submit is waiting, not using Electrical
    server.held[0]!.resolve()
    await vi.waitFor(() => expect(answer()).toBe(DRONE))
  })

  it('waits for a switch held in InferOps, and keeps the Space it had when InferOps refuses', async () => {
    const { server, store } = await mount()
    void store.switchTo(DRONE)
    await settle()
    const answer = pending(creationSpace())
    await settle()
    expect(answer()).toBeUndefined()
    server.held[0]!.refuse()
    await vi.waitFor(() => expect(answer()).toBe(ELECTRICAL))
  })

  // The live suite showed an aborted /auth/company and no header: each render gave React a new
  // subscribe function, so it unsubscribed and subscribed again, and each stop aborted the read.
  it('keeps one subscription, and one read of InferOps, across re-renders', async () => {
    const gets: AbortSignal[] = []
    let answer!: () => void
    const fetcher = (async (_input: URL, init?: RequestInit) => {
      gets.push(init!.signal!)
      await new Promise<void>(resolve => { answer = resolve })
      return Response.json({ principalId: 'owner', name: 'Acme', pod: { inferlab: ORIGIN },
        activeSpaceId: DRONE, activeSpaceVersion: '2',
        spaces: [{ spaceId: ELECTRICAL, spaceName: 'Electrical' }, { spaceId: DRONE, spaceName: 'Drone' }] })
    }) as unknown as typeof fetch
    const store = new ActiveSpaceStore(ORIGIN, USER, fetcher)
    state.store = store
    const Rerendered = ({ n }: { n: number }) => { creationSpace = useCreationSpace(); return <i>{n}</i> }
    for (let n = 0; n < 4; n++) await act(async () => root.render(<Rerendered n={n} />))
    expect(gets).toHaveLength(1)
    expect(gets[0]!.aborted).toBe(false)
    await act(async () => { answer(); await settle() })
    expect(store.view.error).toBeUndefined()
    expect(await creationSpace()).toBe(DRONE)
  })
})
