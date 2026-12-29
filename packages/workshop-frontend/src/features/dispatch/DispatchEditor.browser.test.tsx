import React, { useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type {
  RoadNetwork, RoutePreview, WidgetDefinition, WorkshopCommand, WorkshopState,
} from '@gadgets/workshop-shared/dispatch'
import { DispatchEditor } from './DispatchEditor'
import { RoadEditor } from './RoadEditor'
import { PublishedApp } from './PublishedApp'
import { auditTimestamp, type WorkshopHost } from './host'

const definition: WidgetDefinition = {
  appTitle: 'Planning desk', title: 'Delivery time', purpose: 'Check the path for a scheduled service visit.',
  renderer: 'route.v1', inputs: ['address', 'savedPin', 'departure'],
  reads: ['location.resolve', 'visit.read', 'roads.read', 'route.compute', 'map.tile'],
  layers: ['basemap', 'route', 'destination'], events: ['selectLocation'], result: 'route.v1',
  layout: {margin: 'inline', detour: 'standard', marginLabel: 'Arrival margin', routeLabel: 'Travel plan', mapHeight: 'tall'},
}
const route: RoutePreview = {
  originName: 'Depot', originPoint: [-75, 40], locationId: 'pier', locationRevision: '17', locationName: 'Pier', point: [-75, 41],
  visitId: 'visit', visitRevision: 3, appointment: '2027-05-01T12:10:00Z', name: 'North',
  departure: '2027-05-01T12:00:00Z', arrival: '2027-05-01T12:06:00Z', durationMinutes: 6,
  marginMinutes: 4, zone: 'UTC', segments: [{id: 'east', name: 'North', points: [[-75, 40], [-75, 41]]}],
  closures: [], alternate: null, roadRevision: 1, networkId: 'region', readAt: '2027-04-30T13:00:00Z',
}
const ref = {appId: 'owner.1', widgetId: 'widget', version: 1, digest: 'a'.repeat(64), appDigest: 'b'.repeat(64)}
const blank: WorkshopState = {
  appId: ref.appId, spaceId: 'workspace', widgetId: null, status: 'blank', title: 'Untitled Gadget',
  commitId: '1'.repeat(40), revision: 0, definition: null, release: null, publishedRevision: 0,
  turns: [], previewed: false,
}
const streams = new Set<TestFeed>()
class TestFeed extends EventTarget {
  readonly watch: string | null
  constructor(url: string) {
    super()
    this.watch = new URL(url, location.href).searchParams.get('watch')
    streams.add(this)
    queueMicrotask(() => {
      if (streams.has(this)) this.dispatchEvent(new Event('open'))
    })
  }
  close() { streams.delete(this) }
}

const send = (data: object) => {
  expect(streams.size).toBe(1)
  for (const stream of streams) stream.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(data)}))
}

let root: Root
let mount: HTMLDivElement
const renderer: WorkshopHost = {
  RouteMap: ({layout, onState}) => {
    useEffect(() => { onState('ready') }, [onState])
    return <div className="wr-map" data-testid="test-map">{layout.detour}</div>
  },
  formatTime: value => value.slice(11, 16),
}

const show = async (node: React.ReactNode, handle: (body: WorkshopCommand) => unknown, width = 1250,
  catalog: object[] = [], keys?: string[]) => {
  await page.viewport(width, 800)
  vi.stubGlobal('EventSource', TestFeed)
  const native = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/address/catalog') return Response.json({entries: catalog})
    if (url !== '/api/workshop') return native(url, options)
    expect(options?.credentials).toBe('same-origin')
    expect(options?.cache).toBe('no-store')
    const body = JSON.parse(String(options?.body))
    if (keys && (body.action === 'preview' || body.action === 'run')) {
      const [watch, key] = (new Headers(options?.headers).get('x-workshop-preview') ?? '').split('.')
      expect(watch).toBe([...streams][0].watch)
      expect(key).toBeTruthy()
      keys.push(key)
    }
    const result = await handle(body)
    return result instanceof Response ? result : Response.json(result)
  })
  mount = document.body.appendChild(document.createElement('div'))
  mount.style.cssText = 'position:fixed;inset:0'
  root = createRoot(mount)
  root.render(node)
}

afterEach(() => {
  root.unmount()
  if (streams.size) throw new Error('Workshop event stream remained open after unmount')
  mount.remove()
  vi.unstubAllGlobals()
})
const byId = (id: string) => page.getByTestId('workshop-' + id)
const click = (id: string) => userEvent.click(byId(id))

// Test the resolved Workshop styles, including the selected and hovered states.
const luminance = (rgb: string) => {
  const channels = rgb.match(/[0-9.]+/g)?.map(Number) ?? []
  expect(channels).toHaveLength(3)
  const [r, g, b] = channels.map(value => {
    const n = value / 255
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const readable = async (id: 'pin' | 'preview') => {
  const button = byId(id).element()
  await Promise.all(button.getAnimations().map(animation => animation.finished))
  for (const layer of [button, ...button.querySelectorAll('span')]) {
    expect(getComputedStyle(layer).backgroundImage).toBe('none')
  }
  const { color, backgroundColor } = getComputedStyle(button)
  const fg = luminance(color)
  const bg = luminance(backgroundColor)
  expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)).toBeGreaterThanOrEqual(4.5)
}

const offline: WorkshopHost['RouteMap'] = ({onState}) => {
  useEffect(() => { onState('error') }, [onState])
  return <p>Map unavailable</p>
}

function authorEndpoint() {
  let draft = structuredClone(blank)
  let roadRevision = 1
  const calls: WorkshopCommand[] = []
  const handle = (request: WorkshopCommand) => {
    calls.push(request)
    switch (request.action) {
      case 'list': return []
      case 'create': return draft
      case 'state': return draft
      case 'pins': return [{id: 'pier', label: 'Saved pier', point: route.point, revision: route.locationRevision}]
      case 'author':
        draft.revision++
        draft.title = definition.appTitle
        draft.status = 'valid'
        draft.widgetId = ref.widgetId
        draft.definition = structuredClone(definition)
        draft.turns.push({revision: draft.revision, at: route.readAt, status: 'valid', problem: null, prompt: request.prompt})
        if (draft.revision === 2) {
          draft.definition.layout.margin = 'badge-above'
          draft.definition.layout.detour = 'highlight'
        }
        return draft
      case 'preview': return {...route, roadRevision}
      case 'publish':
        draft.publishedRevision = draft.revision
        draft.release = {
          ...ref, definition: draft.definition!, sequence: 1, ownerId: 'member', publishedAt: route.readAt,
          audience: {companyId: 'company', spaceId: blank.spaceId, environment: 'local'},
          app: {selected: false, withdrawn: false, generation: 1},
          widget: {selected: false, withdrawn: false, generation: 1},
        }
        return draft
      case 'select':
      case 'withdraw': {
        const target = draft.release![request.target]
        target.selected = request.action === 'select'
        target.withdrawn = request.action === 'withdraw'
        target.generation++
        draft.release!.sequence++
        return draft
      }
      default: throw new Error('Unexpected request')
    }
  }
  return {handle, calls, advance: () => roadRevision++}
}

it('holds a selected widget until the app can be discovered, even with a matching catalog entry', async () => {
  const api = authorEndpoint()
  const catalog = [
    {id: ref.appId, kind: 'app', revision: 1, digest: ref.appDigest, generation: 2, status: 'ready'},
    {id: ref.widgetId, kind: 'widget', revision: 1, digest: ref.digest, generation: 2, status: 'ready'},
  ]
  await show(<DispatchEditor {...renderer} />, api.handle, 1250, catalog)
  await click('create')
  await userEvent.fill(byId('prompt'), 'Create a route widget')
  await userEvent.keyboard('{Enter}')
  await userEvent.fill(byId('address'), 'Test road')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(byId('route')).toBeVisible()
  await click('publish')
  await expect.element(byId('status-widget')).toHaveTextContent('Private')

  const requests = vi.spyOn(globalThis, 'fetch')
  try {
    await click('select-widget')
    await expect.element(byId('status-widget')).toHaveTextContent('Waiting for app discovery')
    await expect.element(byId('status-app')).toHaveTextContent('Private')
    expect(requests.mock.calls.some(([url]) => url === '/api/address/catalog')).toBe(false)
    await click('select-app')
    await expect.element(byId('status-app')).toHaveTextContent('Ready')
    await expect.element(byId('status-widget')).toHaveTextContent('Ready')
    expect(requests.mock.calls.some(([url]) => url === '/api/address/catalog')).toBe(true)
    await click('withdraw-app')
    await userEvent.click(page.getByRole('button', {name: 'Confirm withdrawal'}))
    await expect.element(byId('status-app')).toHaveTextContent('Withdrawn')
    await expect.element(byId('status-widget')).toHaveTextContent('App withdrawn')
  } finally {
    requests.mockRestore()
  }
})

it('uses an independent pin, carries forward its preview, and separates release from each discovery choice', async () => {
  const api = authorEndpoint()
  const catalog = [
    {id: ref.appId, kind: 'app', revision: '1', digest: ref.appDigest, generation: 2, status: 'ready'},
    {id: ref.widgetId, kind: 'widget', revision: 1, digest: ref.digest, generation: 1, status: 'ready'},
    {id: ref.widgetId, kind: 'widget', revision: 1, digest: ref.appDigest, generation: 2, status: 'ready'},
    {id: ref.widgetId, kind: 'widget', revision: 2, digest: ref.digest, generation: 2, status: 'ready'},
  ]
  await show(<DispatchEditor {...renderer} />, api.handle, 1250, catalog)
  await click('create')
  await userEvent.fill(byId('prompt'), 'My first request')
  await userEvent.keyboard('{Enter}')
  await userEvent.fill(byId('address'), 'Test road')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(byId('route')).toMatchTextContent(/4 minutes early/)
  await click('pin')
  await expect.element(byId('pin')).toHaveAttribute('aria-pressed', 'true')
  await readable('pin')
  await readable('preview')
  await userEvent.hover(byId('preview'))
  await readable('pin')
  await readable('preview')
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}')
  await expect.element(byId('preview')).toHaveFocus()
  await readable('preview')
  expect(byId('route').query()).toBeNull()
  await click('preview')
  await expect.element(byId('route')).toBeVisible()
  await userEvent.fill(byId('prompt'), 'Update the layout')
  await click('send')
  await expect.element(byId('badge')).toMatchTextContent(/4 minutes early/)
  await expect.element(page.getByTestId('test-map')).toHaveTextContent('highlight')
  expect(api.calls.filter(call => call.action === 'preview').map(call => call.input)).toEqual([
    {address: 'Test road', departure: '12:00'},
    {savedPin: {id: 'pier', revision: '17', point: route.point}, departure: '12:00'},
    {savedPin: {id: 'pier', revision: '17', point: route.point}, departure: '12:00'},
  ])
  expect(byId('badge').element().getBoundingClientRect().top).toBeLessThan(
    page.getByTestId('test-map').element().getBoundingClientRect().top)
  await click('publish')
  await expect.element(byId('receipt')).toHaveAttribute('data-digest', ref.digest)
  await expect.element(byId('receipt')).toMatchTextContent(/Published 2027-04-30 13:00:00 UTC/)
  await expect.element(byId('route')).toMatchTextContent(/Checked 2027-04-30 13:00:00 UTC/)
  expect(byId('receipt').element().querySelector('time')?.dateTime).toBe(route.readAt)
  // Check date rollover when the incoming offset differs from that of the browser.
  expect(auditTimestamp('2027-04-30T20:15:02-07:00')).toBe('2027-05-01 03:15:02 UTC')
  expect(auditTimestamp('2027-05-01T03:15:02Z')).toBe('2027-05-01 03:15:02 UTC')
  expect(auditTimestamp('unavailable')).toBe('Time unavailable')
  expect(api.calls.filter(call => call.action === 'select')).toHaveLength(0)
  await click('select-app')
  await click('select-widget')
  expect(api.calls.flatMap(call => call.action === 'select' ? [call.target] : [])).toEqual(['app', 'widget'])
  await expect.element(byId('status-app')).toHaveTextContent('Ready')
  await expect.element(byId('status-widget')).toHaveTextContent('Waiting for index')
  catalog[1].generation = 2
  send({source: 'release', resourceId: ref.widgetId, type: 'change'})
  await expect.element(byId('status-widget')).toHaveTextContent('Ready')
  api.advance()
  send({type: 'change', source: 'roads', resourceId: 'other'})
  expect(api.calls.filter(call => call.action === 'preview')).toHaveLength(3)
  send({type: 'change', source: 'roads', resourceId: 'region'})
  await expect.element(byId('route')).toHaveAttribute('data-road-revision', '2')
  expect(api.calls.filter(call => call.action === 'author')).toHaveLength(2)
  await click('withdraw-widget')
  await userEvent.click(page.getByRole('button', {name: 'Confirm withdrawal'}))
  await expect.element(byId('receipt')).toMatchTextContent(/Withdrawn/)
  send({type: 'revoke', source: 'access'})
  await expect.element(byId('draft')).not.toBeInTheDocument()
  expect(api.calls.filter(call => call.action === 'preview')).toHaveLength(4)
  expect(document.body.innerText).not.toContain('My first request')
})

it('hides only the stale preview until an applied change and keeps the same saved pin', async () => {
  const api = authorEndpoint()
  const keys: string[] = []
  await show(<DispatchEditor {...renderer} />, api.handle, 1250, [], keys)
  await click('create')
  await userEvent.fill(byId('prompt'), 'My delivery route')
  await userEvent.keyboard('{Enter}')
  await click('pin')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(byId('route')).toMatchTextContent(/4 minutes early/)
  await expect.element(byId('publish')).toBeEnabled()
  expect(keys).toHaveLength(1)
  send({type: 'preview-pending', key: crypto.randomUUID()})
  send({type: 'preview-pending', key: keys[0]})
  await expect.element(byId('route-pending')).toHaveAttribute('role', 'status')
  expect(byId('route').query()).toBeNull()
  expect(page.getByTestId('test-map').query()).toBeNull()
  await expect.element(byId('publish')).toBeDisabled()
  await expect.element(byId('pin')).toHaveAttribute('aria-pressed', 'true')
  expect(keys).toHaveLength(1)
  api.advance()
  send({type: 'change', source: 'roads'})
  await expect.element(byId('route')).toHaveAttribute('data-road-revision', '2')
  await expect.element(byId('publish')).toBeEnabled()
  expect(keys).toHaveLength(2)
  expect(keys[1]).not.toBe(keys[0])
  send({type: 'preview-pending', key: keys[0]})
  await userEvent.tab()
  expect(byId('route-pending').query()).toBeNull()
  expect(api.calls.filter(call => call.action === 'preview').map(call => call.input))
    .toEqual(Array.from({length: 2}, () => ({savedPin: {id: 'pier', revision: '17', point: route.point}, departure: '12:00'})))
  expect(api.calls.filter(call => call.action === 'author')).toHaveLength(1)
  expect(api.calls.some(call => call.action === 'publish')).toBe(false)
})

it('checks again after a silent stream, even when that stream never closed', async () => {
  const api = authorEndpoint()
  const keys: string[] = []
  await show(<DispatchEditor {...renderer} />, api.handle, 1250, [], keys)
  await click('create')
  await userEvent.fill(byId('prompt'), 'Private trip')
  await userEvent.keyboard('{Enter}')
  await click('pin')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(byId('publish')).toBeEnabled()
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
  try {
    send({type: 'preview-current', key: keys[0]})
    vi.advanceTimersByTime(6000)
    send({type: 'preview-current', key: keys[0]})
    vi.advanceTimersByTime(7900)
    send({type: 'preview-current', key: crypto.randomUUID()})
    expect(byId('route').query()).not.toBeNull()
    vi.advanceTimersByTime(100)
  } finally {
    vi.useRealTimers()
  }
  await expect.element(byId('route-pending')).toMatchTextContent(/Live route checks paused/)
  expect(byId('route').query()).toBeNull()
  await expect.element(byId('publish')).toBeDisabled()
  expect(keys).toHaveLength(1)
  api.advance()
  send({type: 'preview-current', key: keys[0]})
  await expect.element(byId('route')).toHaveAttribute('data-road-revision', '2')
  await expect.element(byId('pin')).toHaveAttribute('aria-pressed', 'true')
  expect(keys).toHaveLength(2)
})

it('keeps a failed background check hidden until a matching change brings a fresh read', async () => {
  const api = authorEndpoint()
  const keys: string[] = []
  await show(<DispatchEditor {...renderer} />, request => {
    if (request.action === 'preview' && keys.length === 2)
      return Response.json({code: 'source_error'}, {status: 503})
    return api.handle(request)
  }, 1250, [], keys)
  await click('create')
  await userEvent.fill(byId('prompt'), 'Trip time')
  await userEvent.keyboard('{Enter}')
  await click('pin')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(byId('publish')).toBeEnabled()
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
  try {
    send({type: 'preview-current', key: keys[0]})
    vi.advanceTimersByTime(8000)
  } finally {
    vi.useRealTimers()
  }
  await expect.element(byId('route-pending')).toBeVisible()
  send({type: 'preview-current', key: keys[0]})
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not complete/)
  expect(byId('route').query()).toBeNull()
  expect(page.getByTestId('test-map').query()).toBeNull()
  await expect.element(byId('publish')).toBeDisabled()
  send({type: 'preview-current', key: keys[1]})
  send({type: 'change', source: 'visit', resourceId: 'someone-else'})
  await userEvent.tab()
  expect(keys).toHaveLength(2)
  api.advance()
  send({type: 'change', source: 'visit', resourceId: 'visit'})
  await expect.element(byId('route')).toHaveAttribute('data-road-revision', '2')
  expect(keys).toHaveLength(3)
  expect(new Set(keys).size).toBe(3)
  await expect.element(byId('publish')).toBeEnabled()
  expect(api.calls.filter(call => call.action === 'preview').map(call => call.input)).toEqual(
    Array.from({length: 2}, () => ({savedPin: {id: 'pier', revision: '17', point: route.point}, departure: '12:00'}))
  )
  expect(api.calls.filter(call => call.action === 'author')).toHaveLength(1)
  expect(api.calls.some(call => call.action === 'publish')).toBe(false)
})

it.each([[403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [409, 'CONFLICT'], [503, 'INVALID_ROUTE']] as const)(
  'never replays a denied or invalidated read after %i',
  async (status, code) => {
    const api = authorEndpoint()
    const keys: string[] = []
    await show(<DispatchEditor {...renderer} />, request =>
      request.action === 'preview' && keys.length === 2
        ? Response.json({code}, {status}) : api.handle(request), 1250, [], keys)
    await click('create')
    await userEvent.fill(byId('prompt'), 'Latest trip')
    await userEvent.keyboard('{Enter}')
    await click('pin')
    await userEvent.fill(byId('departure'), '12:00')
    await click('preview')
    await expect.element(byId('publish')).toBeEnabled()
    send({type: 'change', source: 'visit'})
    await expect.element(page.getByRole('alert')).toBeVisible()
    send({type: 'change', source: 'roads'})
    await userEvent.tab()
    expect(keys).toHaveLength(2)
    expect(byId('route').query()).toBeNull()
    await expect.element(byId('publish')).toBeDisabled()
  }
)

it('does not retry an unconfirmed address after an unavailable first lookup', async () => {
  const api = authorEndpoint()
  const keys: string[] = []
  await show(<DispatchEditor {...renderer} />, request =>
    request.action === 'preview' ? Response.json({code: 'source_error'}, {status: 503})
      : api.handle(request), 1250, [], keys)
  await click('create')
  await userEvent.fill(byId('prompt'), 'First trip')
  await userEvent.keyboard('{Enter}')
  await userEvent.fill(byId('address'), 'A new place')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(page.getByRole('alert')).toMatchTextContent(/could not complete/)
  send({type: 'change', source: 'visit'})
  await userEvent.tab()
  expect(keys).toHaveLength(1)
  expect(byId('route').query()).toBeNull()
  await expect.element(byId('publish')).toBeDisabled()
})

it('does not repaint a late answer after its own pending notice', async () => {
  const api = authorEndpoint()
  const keys: string[] = []
  let finish!: (route: RoutePreview) => void
  const pending = new Promise<RoutePreview>(resolve => { finish = resolve })
  await show(<DispatchEditor {...renderer} />, request =>
    request.action === 'preview' && keys.length === 1 ? pending : api.handle(request), 1250, [], keys)
  await click('create')
  await userEvent.fill(byId('prompt'), 'Trip time')
  await userEvent.keyboard('{Enter}')
  await userEvent.fill(byId('address'), 'Test road')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(byId('preview')).toBeDisabled()
  send({type: 'preview-pending', key: keys[0]})
  await expect.element(byId('route-pending')).toBeVisible()
  finish(route)
  await userEvent.tab()
  expect(byId('route').query()).toBeNull()
  await expect.element(byId('publish')).toBeDisabled()
  api.advance()
  await click('preview')
  await expect.element(byId('route')).toHaveAttribute('data-road-revision', '2')
  expect(byId('route-pending').query()).toBeNull()
})

it('clears even a private library listing on an access change before the fresh read completes', async () => {
  let denyRead!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { denyRead = resolve })
  let reads = 0
  await show(<DispatchEditor {...renderer} />, request => {
    if (request.action !== 'list') throw new Error('Unexpected request')
    return ++reads === 1 ? [{...blank, title: 'Restricted planning'}] : pending
  })
  await expect.element(page.getByText('Restricted planning')).toBeVisible()
  send({type: 'change', source: 'access'})
  await expect.element(page.getByText('Restricted planning')).not.toBeInTheDocument()
  expect(reads).toBe(2)
  denyRead(Response.json({code: 'FORBIDDEN'}, {status: 403}))
  await expect.element(page.getByRole('alert')).toMatchTextContent(/Access is unavailable/)
  expect(byId('create').element()).toHaveProperty('disabled', true)
})

it('disables publication for a failed map and removes the last valid preview after an invalid generation', async () => {
  const api = authorEndpoint()
  await show(<DispatchEditor {...renderer} RouteMap={offline} />, request => {
    if (request.action === 'author' && request.revision === 1) {
      return {...blank, revision: 2, status: 'invalid', turns: [
        {revision: 2, prompt: request.prompt, status: 'invalid', problem: 'INVALID_DEFINITION', at: route.readAt},
      ]}
    }
    return api.handle(request)
  })
  await click('create')
  await userEvent.fill(byId('prompt'), 'Build a route')
  await click('send')
  await userEvent.fill(byId('address'), 'Test road')
  await userEvent.fill(byId('departure'), '12:00')
  await click('preview')
  await expect.element(page.getByText('Map unavailable')).toBeVisible()
  await expect.element(byId('publish')).toBeDisabled()
  await userEvent.fill(byId('prompt'), 'Change the title')
  await click('send')
  await expect.element(byId('draft')).toHaveAttribute('data-state', 'invalid')
  await expect.element(page.getByText(/failed validation/)).toBeVisible()
  expect(byId('route').query()).toBeNull()
  expect(byId('publish').query()).toBeNull()
  expect(api.calls.filter(call => call.action === 'preview')).toHaveLength(1)
})

it('keeps the phone composer, preview and retained inputs usable and scopes styles to Workshop', async () => {
  const api = authorEndpoint()
  await show(<DispatchEditor {...renderer} />, api.handle, 375)
  await click('create')
  const prompt = byId('prompt')
  await expect.element(prompt).toBeVisible()
  const outside = document.createElement('div')
  outside.className = 'hidden'
  document.body.append(outside)
  expect(getComputedStyle(outside).display).not.toBe('none')
  outside.remove()
  await userEvent.fill(prompt, 'Build a timing display')
  await click('send')
  await expect.element(byId('address')).toBeVisible()
  await expect.element(prompt).not.toBeVisible()
  expect(mount.scrollWidth).toBeLessThanOrEqual(mount.clientWidth)
  await userEvent.fill(byId('address'), 'Memorable entry')
  await userEvent.click(page.getByRole('button', {name: 'Chat', exact: true}))
  await expect.element(prompt).toBeVisible()
  await userEvent.click(page.getByRole('button', {name: 'Preview', exact: true}))
  await expect.element(byId('address')).toHaveValue('Memorable entry')
  expect(byId('address').element().getBoundingClientRect().right).toBeLessThanOrEqual(375)
})

it('hides a route during a saved pin refresh and requires selection of the new revision', async () => {
  const saved = {id: route.locationId, label: 'Saved pier', point: route.point, revision: route.locationRevision}
  const next = {...saved, revision: '18'}
  let refresh!: (pins: typeof saved[]) => void
  const pending = new Promise<typeof saved[]>(resolve => { refresh = resolve })
  const inputs: WorkshopCommand[] = []
  let reads = 0
  await show(<PublishedApp {...renderer} reference={ref} />, request => {
    if (request.action === 'open') return {...ref, definition}
    if (request.action === 'readPins') return ++reads === 1 ? [saved] : pending
    if (request.action === 'run') {
      inputs.push(request)
      return {...route, locationRevision: request.input.savedPin?.revision}
    }
    throw new Error('Unexpected request')
  }, 320)
  await page.viewport(320, 480)
  await userEvent.fill(byId('departure'), '12:00')
  await click('pin')
  await expect.element(byId('preview')).toBeEnabled()
  await readable('preview')
  await click('preview')
  await expect.element(byId('route')).toBeVisible()
  await userEvent.keyboard('{Tab}')
  await expect.element(byId('pin')).toHaveFocus()
  send({source: 'location', resourceId: saved.id, type: 'change'})
  await expect.element(byId('pin')).toHaveAttribute('aria-disabled', 'true')
  await expect.element(byId('preview')).toBeDisabled()
  expect(byId('route').query()).toBeNull()
  refresh([next])
  await expect.element(page.getByText(/saved pin could not be verified/)).toBeVisible()
  await expect.element(byId('pin')).toHaveFocus()
  await expect.element(byId('pin')).toHaveAttribute('aria-pressed', 'false')
  await expect.element(byId('preview')).toBeDisabled()
  expect(byId('route').query()).toBeNull()
  expect(mount.scrollWidth).toBeLessThanOrEqual(320)
  await userEvent.keyboard('{Enter}')
  await expect.element(byId('pin')).toHaveAttribute('aria-pressed', 'true')
  await click('preview')
  await expect.element(byId('route')).toBeVisible()
  expect(inputs).toEqual([saved, saved, next].map(({id, point, revision}) => ({
    action: 'run', ref, input: {departure: '12:00', savedPin: {id, point, revision}},
  })))
})

it('lets a citation host recheck the release before opening a replacement', async () => {
  const opened: WorkshopCommand[] = []
  let changes = 0
  await show(<PublishedApp {...renderer} reference={ref} onReleaseChange={() => { changes++ }} />, request => {
    if (request.action === 'readPins') return []
    if (request.action === 'open') {
      opened.push(request)
      return {...ref, definition}
    }
    throw new Error('Unexpected request')
  })
  await expect.element(byId('view')).toHaveAttribute('data-digest', ref.digest)
  send({source: 'release', resourceId: 'other', type: 'change'})
  send({source: 'release', resourceId: ref.widgetId, type: 'change'})
  await expect.element(byId('view')).not.toBeInTheDocument()
  expect(changes).toBe(1)
  expect(opened).toEqual([{action: 'open', ref}])
})

it('checks the exact release and removes a revoked reader’s existing view', async () => {
  const opened: WorkshopCommand[] = []
  let allowed = true
  await show(<PublishedApp {...renderer} reference={ref} />, request => {
    if (request.action === 'readPins') return []
    if (request.action === 'open') {
      opened.push(request)
      return allowed ? {...ref, definition} : Response.json({code: 'WITHDRAWN'}, {status: 404})
    }
    throw new Error('Unexpected request')
  })
  await expect.element(byId('view')).toMatchTextContent(/Delivery time/)
  allowed = false
  send({source: 'release', resourceId: ref.widgetId, type: 'change'})
  await expect.element(page.getByRole('alert')).toMatchTextContent(/no longer shared/)
  expect(byId('view').query()).toBeNull()
  expect(opened).toEqual([{action: 'open', ref}, {action: 'open', ref}])
})

it('keeps an independently selected app available when its only child is withdrawn', async () => {
  const {appId, appDigest, version} = ref
  const app = {appId, appDigest, version}
  let selected = true
  const opened: WorkshopCommand[] = []
  await show(<PublishedApp {...renderer} reference={app} />, request => {
    if (request.action === 'openApp') {
      opened.push(request)
      return {...app, title: definition.appTitle, widget: selected ? ref : null}
    }
    if (request.action === 'readPins') return []
    if (request.action === 'open') {
      opened.push(request)
      return {...ref, definition}
    }
    throw new Error('Unexpected request')
  })
  await expect.element(byId('view')).toHaveAttribute('data-digest', ref.digest)
  selected = false
  send({source: 'release', resourceId: ref.widgetId, type: 'change'})
  await expect.element(byId('view')).toMatchTextContent(/no widgets available/)
  expect(byId('view').element().hasAttribute('data-widget-id')).toBe(false)
  expect(byId('view').element().textContent).not.toContain(ref.digest)
  expect(opened).toEqual([
    {action: 'openApp', ref: app}, {action: 'open', ref}, {action: 'openApp', ref: app},
  ])
})

it('requires a new read after a revision conflict and never automatically resubmits a road edit', async () => {
  const network: RoadNetwork = {
    networkId: 'region', revision: 1, jurisdictionId: 'zone', crs: 'EPSG:4326', readAt: route.readAt,
    edges: [{...route.segments[0], from: 'yard', to: 'pier', minutes: 6, closed: false, activeFrom: null, activeUntil: null}],
    open: {networkId: 'region', revision: 1}, digest: 'a'.repeat(64),
  }
  const writes: WorkshopCommand[] = []
  await show(<RoadEditor networkId="region" />, request => {
    if (request.action === 'roads') return network
    if (request.action === 'editRoad') {
      writes.push(request)
      if (writes.length === 1) {
        network.revision = 2
        return Response.json({code: 'CONFLICT'}, {status: 409})
      }
      network.revision++
      network.edges[0].closed = request.closed
      return network
    }
    throw new Error('Unexpected request')
  }, 400)
  const close = page.getByRole('button', {name: /Close segment/})
  await userEvent.click(close)
  await expect.element(page.getByRole('alert')).toMatchTextContent(/another session/)
  expect(writes).toHaveLength(1)
  await userEvent.click(page.getByRole('button', {name: 'Reload latest'}))
  await userEvent.click(close)
  const reopen = page.getByRole('button', {name: /Reopen segment/})
  await expect.element(reopen).toBeVisible()
  await userEvent.click(reopen)
  await expect.element(close).toBeVisible()
  expect(writes).toMatchObject([{revision: 1, closed: true}, {revision: 2, closed: true}, {revision: 3, closed: false}])
})
