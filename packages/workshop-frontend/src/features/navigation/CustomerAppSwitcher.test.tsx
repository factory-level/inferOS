// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
// FAC-438 round 2: the header shows "<company> · <Space name>", and a hand-off is dropped from the
// URL only once InferOps accepted that very visit's hint, keeping the other parameters and the hash.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DRONE = '00000000-0000-4000-8000-00000000c200'
const state = vi.hoisted(() => ({
  location: { pathname: '/', searchStr: '', hash: '', href: '/', state: { __TSR_key: 'visit-1' } as Record<string, string> },
  replace: vi.fn<(href: string, entryState: unknown) => void>(),
  view: {} as Record<string, unknown>,
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: unknown }) => children,
  useLocation: () => state.location,
  useRouter: () => ({
    history: {
      replace: state.replace,
      location: {
        pathname: state.location.pathname,
        search: state.location.searchStr,
        hash: state.location.hash ? `#${state.location.hash}` : '',
        state: state.location.state,
      },
    },
  }),
}))
vi.mock('../../ServerConfigContext', () => ({
  useServerConfig: () => ({ customerApps: { name: 'inferOS', pod: { inferlab: 'http://localhost:3400' } } }),
}))
vi.mock('./useActiveSpace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useActiveSpace')>()),
  useActiveSpace: () => state.view,
}))

import { ActiveSpaceStore } from './activeSpaceStore'
import { CustomerAppSwitcher } from './CustomerAppSwitcher'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const store = () => ({
  offer: vi.fn<(search: string, occurrence: string) => void>(),
  acknowledge: vi.fn<(occurrence: string) => void>(),
  switchTo: vi.fn<(spaceId: string) => Promise<boolean>>(),
})

describe('CustomerAppSwitcher', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    state.replace.mockClear()
  })

  const ready = (extra: Record<string, unknown> = {}) => ({
    status: 'ready', legacy: false, companyName: 'Acme Field Services', forThisPage: false, switching: false,
    spaces: [{ spaceId: DRONE, spaceName: 'Drone Operations' }], space: { spaceId: DRONE, spaceName: 'Drone Operations' },
    navigation: { spaceId: DRONE, spaceName: 'Drone Operations', inferlab: `http://localhost:3400/?space=${DRONE}` },
    accepted: new Map(), store: store(), ...extra,
  })

  it('shows "<company> · <Space name>"', async () => {
    state.view = ready()
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(container.querySelector('[data-testid="active-space"]')?.textContent)
      .toMatch(/^Acme Field Services · Drone Operations/)
  })

  it('keeps Space and Apps accessible in the compact sidebar', async () => {
    state.view = ready()
    await act(async () => root.render(<CustomerAppSwitcher compact />))
    const space = container.querySelector('button[aria-label="Space: Drone Operations"]')
    expect(space?.textContent).toContain('Drone Operations')
    expect(space?.querySelector('[title]')?.getAttribute('title')).toBe('Acme Field Services · Drone Operations')
    expect(container.querySelector('[data-testid="company-name"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Apps"]')).toBeTruthy()
  })

  it('drops only the accepted visit\'s hint from the URL, keeping other parameters, repeated keys and the hash', async () => {
    const search = `?filter=a&filter=b&space=${DRONE}&tab=files`
    state.location = { pathname: '/workspaces/w1', searchStr: search, hash: 'details', href: '/', state: { __TSR_key: 'visit-1' } }
    const offered = store()
    state.view = ready({ store: offered, accepted: new Map([['visit-0', DRONE]]) })
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(offered.offer).toHaveBeenCalledWith(search, 'visit-1')
    expect(state.replace).not.toHaveBeenCalled()   // another visit's acceptance is not this one's
    state.view = ready({ store: offered, accepted: new Map([['visit-1', DRONE]]) })
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(offered.acknowledge).toHaveBeenCalledWith('visit-1')
    expect(state.replace).toHaveBeenCalledWith('/workspaces/w1?filter=a&filter=b&tab=files#details', state.location.state)
  })

  it('leaves a hint for another Space in place, though a visit was accepted', async () => {
    state.location = { pathname: '/', searchStr: '?space=00000000-0000-4000-8000-00000000c100', hash: '', href: '/', state: { __TSR_key: 'visit-1' } }
    state.view = ready({ accepted: new Map([['visit-1', DRONE]]) })
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(state.replace).not.toHaveBeenCalled()
  })

  // FAC-438 round 3: the links the switcher renders, as the store computes them from InferOps'
  // answer: each carries exactly one canonical `space`, any old hint or `workspace` dropped.
  it('renders each outbound link with exactly one canonical space parameter', async () => {
    const USER = 'subject~http%3A%2F%2Flocalhost%3A37780~owner'
    const company = {
      principalId: 'owner', name: 'Acme Field Services', activeSpaceId: DRONE, activeSpaceVersion: '3',
      spaces: [{ spaceId: DRONE, spaceName: 'Drone Operations' }],
      pod: {
        inferlab: `http://localhost:3400/home?space=00000000-0000-4000-8000-00000000c100`,
        workBySpace: { [DRONE]: `http://localhost:3431/jobs?workspace=old&view=map` },
        crm: 'http://localhost:3441/',
      },
    }
    const fetcher = (async () => Response.json(company)) as unknown as typeof fetch
    const real = new ActiveSpaceStore('http://localhost:3400', USER, fetcher)
    await real.read()
    state.location = { pathname: '/', searchStr: '', hash: '', href: '/', state: { __TSR_key: 'visit-2' } }
    state.view = { ...real.view, store: real }
    await act(async () => root.render(<CustomerAppSwitcher />))
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Apps"]')!.click())
    const nav = document.querySelector('nav[aria-label="Customer apps"]')!
    expect([...nav.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual([
      `http://localhost:3400/home?space=${DRONE}`,
      `http://localhost:3431/jobs?view=map&space=${DRONE}`,
      `http://localhost:3441/?space=${DRONE}`,
    ])
  })
})
