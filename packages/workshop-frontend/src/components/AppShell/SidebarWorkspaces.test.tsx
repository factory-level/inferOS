// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DRONE = '00000000-0000-4000-8000-000000000011'
const ELECTRICAL = '00000000-0000-4000-8000-000000000021'

const toasts = { add: vi.fn<(toast: object) => void>() }
const setSpace = vi.fn<(spaceId: string | null) => Promise<void>>()
const api = {
  whoami: async () => ({ id: 'me', name: 'Me' }),
  listWorkspaces: async () => [
    { id: 'w-none', title: 'Loose', spaceId: null, lastActive: new Date(3), created: new Date(0) },
    { id: 'w-electrical', title: 'Panels', spaceId: ELECTRICAL, lastActive: new Date(2), created: new Date(0) },
    { id: 'w-drone', title: 'Survey', spaceId: DRONE, lastActive: new Date(1), created: new Date(0) },
  ],
  openWorkspace: () => ({ setSpace, [Symbol.dispose]: () => {} }),
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as never}</a>,
}))
vi.mock('@cloudflare/kumo', async (original) => ({
  ...await original<typeof import('@cloudflare/kumo')>(), useKumoToastManager: () => toasts,
}))
vi.mock('../../AuthContext', () => ({ useAuthenticatedApi: () => ({ authenticatedApi: api }) }))
const active = vi.hoisted(() => ({ spaces: [] as { spaceId: string; spaceName: string }[], spaceId: undefined as string | undefined }))
vi.mock('../../features/navigation/useActiveSpace', () => ({
  useActiveSpace: () => ({
    status: 'ready', legacy: false, forThisPage: false, switching: false, store: {},
    spaces: active.spaces,
    space: active.spaces.find(space => space.spaceId === active.spaceId),
  }),
}))
vi.mock('../../features/notifications/UnreadStateBridge', () => ({ useUnreadState: () => null }))
vi.mock('./SidebarGadgetRow', () => ({
  default: ({ gadget }: { gadget: { title: string } }) => <div data-testid="row">{gadget.title}</div>,
}))
vi.mock('../../ShareModal', () => ({ default: () => null }))

import { SidebarWorkspacesLists, SidebarWorkspacesProvider, useWorkspacesContext } from './SidebarWorkspaces'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let context: ReturnType<typeof useWorkspacesContext> | undefined
const Probe = () => { context = useWorkspacesContext(); return null }

describe('Sidebar workspaces by InferLab Space', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  beforeEach(async () => {
    active.spaces = [{ spaceId: ELECTRICAL, spaceName: 'Electrical' }, { spaceId: DRONE, spaceName: 'Drone' }]
    active.spaceId = DRONE
    setSpace.mockReset()
    toasts.add.mockReset()
    container = document.createElement('div')
    root = createRoot(container)
    await act(async () => root!.render(
      <SidebarWorkspacesProvider><SidebarWorkspacesLists /><Probe /></SidebarWorkspacesProvider>))
  })

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
  })

  const sections = () => [...container!.querySelectorAll('button > span:not(.ml-1)')].map(span => span.textContent)
  const rowsUnder = (label: string) => {
    const section = [...container!.querySelectorAll('button')].find(button => button.textContent?.startsWith(label))
    return [...section!.parentElement!.querySelectorAll('[data-testid="row"]')].map(row => row.textContent)
  }

  it('lists the active Space first, then other Spaces, then workspaces in no Space', () => {
    expect(sections()).toEqual(['Favorites', 'Drone · active Space', 'Electrical', 'Not in a Space'])
    expect(rowsUnder('Drone')).toEqual(['Survey'])
    expect(rowsUnder('Electrical')).toEqual(['Panels'])
    expect(rowsUnder('Not in a Space')).toEqual(['Loose'])
  })

  it('moves a workspace through the server, and regroups it once the server accepts', async () => {
    setSpace.mockResolvedValue(undefined)
    const loose = context!.recent.find(workspace => workspace.id === 'w-none')!
    await act(async () => { context!.onMoveSpace(loose, DRONE) })
    expect(setSpace).toHaveBeenCalledWith(DRONE)
    expect(rowsUnder('Drone')).toEqual(['Loose', 'Survey'])
    expect(sections()).not.toContain('Not in a Space')
  })

  it('shows the server\'s refusal and keeps the workspace where it was', async () => {
    setSpace.mockRejectedValue(new Error("You don't have access to that InferLab Space."))
    const loose = context!.recent.find(workspace => workspace.id === 'w-none')!
    await act(async () => { context!.onMoveSpace(loose, ELECTRICAL) })
    expect(toasts.add).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Could not move the workspace', description: "You don't have access to that InferLab Space.", variant: 'error',
    }))
    expect(rowsUnder('Not in a Space')).toEqual(['Loose'])
  })

  // FAC-438 round 2: someone who can open no Space still sees their list grouped.
  it('still groups when the person can open no Space', async () => {
    active.spaces = []
    active.spaceId = undefined
    await act(async () => root!.render(
      <SidebarWorkspacesProvider><SidebarWorkspacesLists /><Probe /></SidebarWorkspacesProvider>))
    expect(sections()).toEqual(['Favorites', 'Not in a Space', "Spaces you can't open"])
    expect(rowsUnder("Spaces you can't open")).toEqual(['Panels', 'Survey'])
  })
})
