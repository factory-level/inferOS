/* eslint-disable react/react-in-jsx-scope */

// Space search in the shell's ⌘K palette, in Chromium with the app's styles (FAC-487). InferOps is
// a fake `fetch`; the palette, its keyboard and touch handling and Kumo are real.

import { useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { Toasty } from '@cloudflare/kumo'
import CommandPalette from '../../components/AppShell/CommandPalette'
import '../../styles.css'

const INFERLAB = 'http://inferlab.test'
const WORK = 'http://work.test'
const ELECTRICAL = { spaceId: '00000000-0000-4000-8000-00000000c100', spaceName: 'Electrical' }
const DRONE = { spaceId: '00000000-0000-4000-8000-00000000c200', spaceName: 'Drone' }
const ENTRY = '00000000-0000-4000-8000-000000000001'
const FORM = '00000000-0000-4000-8000-000000000002'
const REF = 'inferops://acme.electrical/inferos/gadget/x.1'

// What the shell reads of the person and their Space, changeable mid-test like the real stores.
const shell = vi.hoisted(() => {
  let state = {
    userId: 'parker' as string | undefined,
    space: undefined as { spaceId: string; spaceName: string } | undefined,
  }
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    set: (next: Partial<typeof state>) => {
      state = { ...state, ...next }
      listeners.forEach((l) => l())
    },
    subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
  }
})
const push = vi.hoisted(() => vi.fn<(path: string) => void>())
const handOff = vi.hoisted(() => vi.fn<(href: string) => void>())
const rpc = vi.hoisted(() => [] as string[])

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn<() => void>(),
  useRouter: () => ({ history: { push } }),
}))
vi.mock('./handOff', () => ({ handOff }))
vi.mock('../../ServerConfigContext', () => ({
  useServerConfig: () => ({
    customerApps: { name: 'Acme', pod: { inferlab: INFERLAB, inferos: window.location.origin, work: WORK } },
  }),
}))
const listed = vi.hoisted(() => (name: string, value: unknown) => async () => (rpc.push(name), value))
vi.mock('../../AuthContext', () => {
  const authenticatedApi = {
    listWorkspaces: listed('listWorkspaces', [
      { id: 'w'.repeat(64), title: 'Handover notes', lastActive: new Date() },
    ]),
    listOwnBlueprints: listed('listOwnBlueprints', []),
    listLibraryBlueprints: listed('listLibraryBlueprints', []),
    listOutputFormats: listed('listOutputFormats', []),
  }
  return {
    useAuthenticatedApi: () => ({ authenticatedApi }),
    useOptionalAuthenticatedApi: () => {
      const { userId } = useSyncExternalStore(shell.subscribe, shell.get)
      return userId ? { isCurrentUserConfirmed: true, currentUser: { id: userId } } : null
    },
  }
})
vi.mock('../navigation/useActiveSpace', () => ({
  useActiveSpace: () => {
    const { space } = useSyncExternalStore(shell.subscribe, shell.get)
    return {
      status: 'ready', legacy: false, forThisPage: false, switching: false, spaces: [],
      accepted: new Map(), space, navigation: space && { ...space, inferlab: INFERLAB, work: WORK },
    }
  },
}))

const hit = (over: Record<string, unknown>) => ({
  key: `discovery.entry:${ENTRY}`, kind: 'app', source: 'discovery.entry', origin: 'inferos',
  title: 'Site handover checklist', excerpt: 'Review outstanding checks before the crew leaves.',
  reasons: ['title'], rank: 1, target: { type: 'discovery_entry', id: ENTRY, revision: 2 }, related: [],
  ...over,
})
const HITS = [
  hit({}),
  hit({
    key: `discovery.entry:${FORM}`, kind: 'form', origin: 'inferwork', title: 'Record a site visit',
    excerpt: 'Log a visit at a customer site.', rank: 2, reasons: ['lexical'],
    target: { type: 'discovery_entry', id: FORM, revision: 1 },
    related: [{ key: 'document:p', kind: 'document', title: 'End-of-shift handover',
      handle: { type: 'document', id: 'p', revision: null } }],
  }),
]

type Call = { path: string; query: string | null; space: string | null; signal: AbortSignal | null | undefined }
let calls: Call[] = []
/** The fake InferOps' answers by path; a test replaces any of them. */
let routes: Record<string, (url: URL) => Response | Promise<Response>> = {}

beforeEach(() => {
  calls = []
  rpc.length = 0
  push.mockReset()
  handOff.mockReset()
  shell.set({ userId: 'parker', space: ELECTRICAL })
  routes = {
    '/knowledge/discovery-availability': () => Response.json({ available: true }),
    '/knowledge/discovery-search': () => Response.json({
      mode: 'keyword_fallback', reason: 'not_configured', partial: false, k: 10, preview: false,
      availability: [{ source: 'discovery.entry', status: 'keyword_only', reason: 'not_configured' }],
      hits: HITS,
    }),
    '/knowledge/discovery-open': (url) => Response.json({
      kind: 'address', revision: 1,
      ...(url.searchParams.get('id') === FORM
        ? { address: 'inferops://acme.electrical/inferwork/page/visits.record', destination: 'page' }
        : { address: REF, destination: 'gadget' }),
    }),
    '/resources/resolve': (url) => Response.json({
      v: 1, descriptor: {}, destination: url.searchParams.get('destination'),
      href: url.searchParams.get('destination') === 'page'
        ? `${WORK}/visits/new?ref=x`
        : `${window.location.origin}/open/gadget?ref=${encodeURIComponent(REF)}`,
    }),
  }
  vi.stubGlobal('fetch', async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    if (url.origin !== INFERLAB) throw new Error(`unexpected origin ${url.origin}`)
    calls.push({ path: url.pathname, query: url.searchParams.get('query'), space: new Headers(init.headers).get('x-space-id'), signal: init.signal })
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return routes[url.pathname]!(url)
  })
})

let root: Root | undefined
let container: HTMLElement | undefined
const sendCdp = async (method: string, params: object) => {
  const session = cdp()
  if (!('send' in session) || typeof session.send !== 'function') throw new Error('Needs Chromium CDP.')
  await session.send(method, params)
}
let previousViewport: { width: number; height: number } | undefined
afterEach(async () => {
  root?.unmount()
  container?.remove()
  vi.unstubAllGlobals()
  await sendCdp('Emulation.setTouchEmulationEnabled', { enabled: false })
  if (previousViewport) await page.viewport(previousViewport.width, previousViewport.height)
  previousViewport = undefined
})

const onClose = vi.fn<() => void>()
const render = () => {
  onClose.mockReset()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  flushSync(() => root!.render(<Toasty><CommandPalette open onClose={onClose} /></Toasty>))
}
const input = () => page.getByPlaceholder('Search workspaces, apps and actions…')
const searchPaths = () => calls.filter((c) => c.path === '/knowledge/discovery-search')

it('finds Space results by keyboard beside local ones, labelled, and opens a native app in place', async () => {
  render()
  await userEvent.type(input(), 'handover')
  await expect.element(page.getByText('In Electrical')).toBeVisible()
  await expect.element(page.getByRole('button', { name: /Site handover checklist/ })).toBeVisible()
  // Same labels as Work: kind and where it lives; the procedure that mentions it; keyword mode said.
  await expect.element(page.getByText('Form · InferWork')).toBeVisible()
  await expect.element(page.getByText(/Procedure: End-of-shift handover/)).toBeVisible()
  await expect.element(page.getByText(/Matched on words only/)).toBeVisible()
  // The person's own workspace stays first: Space results never replace local lookup.
  await expect.element(page.getByRole('button', { name: /Handover notes/ })).toBeVisible()

  // Typing reached InferOps only for the probe and search, in the active Space, and no RPC beyond
  // the palette's own listing: no observer, connection or account prompt.
  // A slow typist can let the debounce fire on a prefix first; the last search is the full query.
  expect(calls[0]).toMatchObject({ path: '/knowledge/discovery-availability', space: ELECTRICAL.spaceId })
  const searched = calls.slice(1)
  expect(searched.length).toBeGreaterThan(0)
  expect(searched.every((c) => c.path === '/knowledge/discovery-search' && c.space === ELECTRICAL.spaceId)).toBe(true)
  expect(searched.at(-1)!.query).toBe('handover')
  expect(new Set(rpc)).toEqual(new Set(['listWorkspaces', 'listOwnBlueprints', 'listLibraryBlueprints', 'listOutputFormats']))

  // Down past Actions (New workspace, Workspaces, Blueprints) and the local workspace to the first hit.
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-index]')]
  const target = buttons.findIndex((b) => b.textContent?.includes('Site handover checklist'))
  for (let i = 0; i < target; i++) await userEvent.keyboard('{ArrowDown}')
  await userEvent.keyboard('{Enter}')
  await expect.poll(() => push.mock.calls).toEqual([[`/open/gadget?ref=${encodeURIComponent(REF)}`]])
  expect(onClose).toHaveBeenCalled()
  expect(calls.slice(1 + searched.length).map((c) => c.path)).toEqual(['/knowledge/discovery-open', '/resources/resolve'])
  expect(handOff).not.toHaveBeenCalled()
})

it('fits a phone, and a tap hands a Work form off to its trusted origin in the same tab', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(390, 844)
  render()
  await userEvent.type(input(), 'visit')
  const row = page.getByRole('button', { name: /Record a site visit/ })
  await expect.element(row).toBeVisible()
  const box = row.element().getBoundingClientRect()
  expect(box.height).toBeGreaterThanOrEqual(44)
  expect(box.right).toBeLessThanOrEqual(390)
  await expect.element(page.getByRole('button', { name: 'Close search' })).toBeVisible()

  await sendCdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  const [x, y] = [box.left + box.width / 2, box.top + box.height / 2]
  await sendCdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
  await sendCdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(() => handOff.mock.calls).toEqual([[`${WORK}/visits/new?ref=x`]])
  expect(push).not.toHaveBeenCalled()
})

it('refuses a link to an origin the deployment did not name, and a result that is gone', async () => {
  routes['/resources/resolve'] = () =>
    Response.json({ v: 1, descriptor: {}, destination: 'page', href: 'https://evil.example/visits' })
  render()
  await userEvent.type(input(), 'visit')
  await userEvent.click(page.getByRole('button', { name: /Record a site visit/ }))
  await expect.element(page.getByText(/opens on a site this InferOS doesn't trust/)).toBeVisible()
  expect(handOff).not.toHaveBeenCalled()
  expect(push).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()

  routes['/knowledge/discovery-open'] = () => new Response(null, { status: 404 })
  await userEvent.click(page.getByRole('button', { name: /Site handover checklist/ }))
  await expect.element(page.getByText('That result is no longer available to you.')).toBeVisible()
  expect(push).not.toHaveBeenCalled()
})

it('labels limited coverage when Space search fails and keeps local lookup usable', async () => {
  routes['/knowledge/discovery-search'] = () => new Response('down', { status: 502 })
  render()
  await userEvent.type(input(), 'handover')
  await expect.element(page.getByText(/Couldn't search Electrical\. Showing only your own workspaces and Blueprints\./))
    .toBeVisible()
  await expect.element(page.getByRole('button', { name: /Handover notes/ })).toBeVisible()
  expect(page.getByRole('button', { name: /Site handover checklist/ }).query()).toBeNull()
})

it('drops results and cancels the request in flight when the Space switches or the person signs out', async () => {
  render()
  await userEvent.type(input(), 'handover')
  await expect.element(page.getByRole('button', { name: /Site handover checklist/ })).toBeVisible()

  // A Drone search that never answers, so it is still in flight when the person signs out.
  const held: (() => void)[] = []
  routes['/knowledge/discovery-search'] = () =>
    new Promise<Response>((resolve) => { held.push(() => resolve(Response.json({
      mode: 'semantic', partial: false, k: 10, preview: false, availability: [], hits: [hit({ title: 'Stale Drone app' })],
    }))) })
  shell.set({ space: DRONE })
  // Electrical's results are gone at once; Drone is searched in its own Space.
  await expect.element(page.getByText('In Drone')).toBeVisible()
  expect(page.getByRole('button', { name: /Site handover checklist/ }).query()).toBeNull()
  await expect.poll(() => searchPaths().at(-1)?.space).toBe(DRONE.spaceId)
  const inFlight = searchPaths().at(-1)!

  shell.set({ userId: undefined })
  await expect.poll(() => inFlight.signal?.aborted).toBe(true)
  held.forEach((release) => release())
  await expect.element(page.getByText('In Drone')).not.toBeInTheDocument()
  expect(page.getByText('Stale Drone app').query()).toBeNull()
  await expect.element(page.getByRole('button', { name: /Handover notes/ })).toBeVisible()
})

it('without an active Space, or where the probe says search is off, keeps local lookup only', async () => {
  shell.set({ space: undefined })
  render()
  await userEvent.type(input(), 'handover')
  await expect.element(page.getByRole('button', { name: /Handover notes/ })).toBeVisible()
  expect(calls).toEqual([])
  root!.unmount()
  container!.remove()

  shell.set({ space: ELECTRICAL })
  routes['/knowledge/discovery-availability'] = () => Response.json({ available: false, reason: 'disabled' })
  render()
  await userEvent.type(input(), 'handover')
  await expect.element(page.getByRole('button', { name: /Handover notes/ })).toBeVisible()
  await new Promise((r) => setTimeout(r, 400))
  expect(page.getByText('In Electrical').query()).toBeNull()
  expect(calls.map((c) => c.path)).toEqual(['/knowledge/discovery-availability'])
})
