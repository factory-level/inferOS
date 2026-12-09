// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
// FAC-438 round 2: the header shows "<company> · <Space name>", and a hand-off is dropped from the
// URL only once InferOps accepted that very visit's hint, keeping the other parameters and the hash.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DRONE = '00000000-0000-4000-8000-00000000c200'
const state = vi.hoisted(() => ({
  location: { searchStr: '', hash: '', href: '/', state: { __TSR_key: 'visit-1' } as Record<string, string> },
  navigate: vi.fn<(options: unknown) => Promise<void>>(async () => {}),
  view: {} as Record<string, unknown>,
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: unknown }) => children,
  useLocation: () => state.location,
  useNavigate: () => state.navigate,
}))
vi.mock('../../ServerConfigContext', () => ({
  useServerConfig: () => ({ customerApps: { name: 'inferOS', pod: { inferlab: 'http://localhost:3400' } } }),
}))
vi.mock('./useActiveSpace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useActiveSpace')>()),
  useActiveSpace: () => state.view,
}))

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
    state.navigate.mockClear()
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

  it('drops only the accepted visit\'s hint from the URL, keeping other parameters and the hash', async () => {
    state.location = { searchStr: `?chat=4&space=${DRONE}&tab=files`, hash: 'msg-9', href: '/', state: { __TSR_key: 'visit-1' } }
    const offered = store()
    state.view = ready({ store: offered, accepted: new Map([['visit-0', DRONE]]) })
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(offered.offer).toHaveBeenCalledWith(`?chat=4&space=${DRONE}&tab=files`, 'visit-1')
    expect(state.navigate).not.toHaveBeenCalled()   // another visit's acceptance is not this one's
    state.view = ready({ store: offered, accepted: new Map([['visit-1', DRONE]]) })
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(offered.acknowledge).toHaveBeenCalledWith('visit-1')
    expect(state.navigate).toHaveBeenCalledWith({ to: '.', search: { chat: '4', tab: 'files' }, hash: 'msg-9', replace: true })
  })

  it('leaves a hint for another Space in place, though a visit was accepted', async () => {
    state.location = { searchStr: '?space=00000000-0000-4000-8000-00000000c100', hash: '', href: '/', state: { __TSR_key: 'visit-1' } }
    state.view = ready({ accepted: new Map([['visit-1', DRONE]]) })
    await act(async () => root.render(<CustomerAppSwitcher />))
    expect(state.navigate).not.toHaveBeenCalled()
  })
})
