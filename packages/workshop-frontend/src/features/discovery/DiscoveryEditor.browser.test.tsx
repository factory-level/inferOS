/* eslint-disable react/react-in-jsx-scope */
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { RpcStub } from 'capnweb'
import type { AiChatAuthorInfo, AuthenticatedApi, OutputSummary } from '@gadgets/workshop-shared/api'
import type { DiscoveryEditorAction, DiscoveryEditorReply } from '@gadgets/workshop-shared/discovery-editor'
import { AuthProvider, useAuthenticatedApi } from '../../AuthContext'
import { DiscoveryEditor } from './DiscoveryEditor'
import '../../styles.css'

// Only navigation and server replies are substitutes. AuthProvider, editor and Kumo are real.
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn<() => void>() }))
const output = {workspaceId: 'a'.repeat(64), workpieceId: 1, title: 'Native app', created: new Date()} as OutputSummary
const reply = (name: string): DiscoveryEditorReply => ({spaceId: `${name}-space`, environment: 'test', branch: 'main',
  entry: {id: name, title: `${name} private draft`, purpose: `${name} private purpose`, revision: 1,
    digest: 'a'.repeat(64), generation: 0, status: 'draft', requestedRevision: null, indexedRevision: null},
  results: [{id: name, title: `${name} private result`, purpose: `${name} result purpose`, revision: 1,
    workspaceId: output.workspaceId, workpieceId: 1}]})
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return {promise, resolve, reject}
}
const api = (name: string, handler: (action: DiscoveryEditorAction) => Promise<DiscoveryEditorReply> = async () => reply(name),
  identity: Promise<AiChatAuthorInfo> = Promise.resolve({type: 'user', id: name, name})) => {
  const discoveryEditor = vi.fn<AuthenticatedApi['discoveryEditor']>((_workspace: string, _workpiece: number, action: DiscoveryEditorAction) => handler(action))
  return {stub: {whoami: () => identity, amIAdmin: async () => false, discoveryEditor} as unknown as RpcStub<AuthenticatedApi>, discoveryEditor}
}
let root: Root | undefined, host: HTMLElement | undefined
let confirmed: string | undefined
const Identity = () => {
  const auth = useAuthenticatedApi()
  confirmed = auth.isCurrentUserConfirmed ? auth.currentUser?.id : undefined
  return null
}
const show = (client: ReturnType<typeof api>, searchOnly = false, target = output) => {
  if (!root) { host = document.body.appendChild(document.createElement('div')); root = createRoot(host) }
  flushSync(() => root!.render(<AuthProvider authenticatedApi={client.stub} onLogout={() => {}}>
    <Identity /><DiscoveryEditor output={target} searchOnly={searchOnly} onClose={() => {}} />
  </AuthProvider>))
}
const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
const title = () => page.getByLabelText('Search title', {exact: true})
const saveIndex = () => page.getByRole('button', {name: 'Save & index', exact: true})
const search = async () => {
  await userEvent.fill(page.getByLabelText('Keyword or title'), 'private')
  await userEvent.click(page.getByRole('button', {name: 'Search', exact: true}))
}
afterEach(() => { flushSync(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; confirmed = undefined })

it('clears old search metadata on mounted API replacement before the next identity confirms', async () => {
  const old = api('old'), who = deferred<AiChatAuthorInfo>(), next = api('next', undefined, who.promise)
  show(old, true); await search()
  await expect.element(page.getByText('old private result', {exact: true})).toBeVisible()
  show(next, true)
  expect(document.body.textContent).not.toContain('old private')
  expect(confirmed).toBeUndefined()
  expect(next.discoveryEditor).not.toHaveBeenCalled()
  who.resolve({type: 'user', id: 'next', name: 'Next'}); await settle()
  await expect.poll(() => confirmed).toBe('next')
  await expect.element(page.getByLabelText('Keyword or title')).toHaveValue('')
  expect(document.body.textContent).not.toContain('old private')
})

it('clears private draft immediately and leaves management disabled after replacement load denies', async () => {
  show(api('old')); await expect.element(title()).toHaveValue('old private draft')
  show(api('next', async () => { throw new Error('Denied') }))
  expect(document.body.textContent).not.toContain('old private')
  await expect.element(page.getByRole('alert')).toBeVisible()
  await expect.element(title()).toHaveValue('')
  await expect.element(saveIndex()).toBeDisabled()
  await expect.element(page.getByRole('button', {name: 'Save draft', exact: true})).toBeDisabled()
  await expect.element(page.getByRole('button', {name: 'Remove from search', exact: true})).toBeDisabled()
})

it('discards a late old search after replacement identity confirmation', async () => {
  const pending = deferred<DiscoveryEditorReply>()
  show(api('old', () => pending.promise), true); await search()
  show(api('next'), true); await settle(); await expect.poll(() => confirmed).toBe('next')
  pending.resolve(reply('old')); await settle()
  expect(document.body.textContent).not.toContain('old private')
  await expect.element(page.getByLabelText('Keyword or title')).toHaveValue('')
  expect(document.body.textContent).not.toContain('Open · revision')
})

it('does not continue from a stale save into index on either API', async () => {
  const saved = deferred<DiscoveryEditorReply>(), load = deferred<DiscoveryEditorReply>()
  const old = api('old', action => action.kind === 'save' ? saved.promise : Promise.resolve(reply('old')))
  const next = api('next', () => load.promise)
  show(old); await expect.element(title()).toHaveValue('old private draft')
  await userEvent.fill(title(), 'Authored revision'); await userEvent.click(saveIndex())
  expect(old.discoveryEditor.mock.calls.at(-1)?.[2].kind).toBe('save')
  show(next); await settle()
  saved.resolve(reply('old')); await settle()
  expect(old.discoveryEditor.mock.calls.some(call => call[2].kind === 'index')).toBe(false)
  expect(next.discoveryEditor.mock.calls.map(call => call[2].kind)).toEqual(['load'])
  await expect.element(saveIndex()).toBeDisabled()
  expect(document.body.textContent).not.toContain('old private')
  load.resolve(reply('next')); await settle()
  await expect.element(title()).toHaveValue('next private draft')
})

for (const kind of ['load', 'search', 'save', 'index', 'withdraw'] as const) {
  for (const outcome of ['resolve', 'reject'] as const) {
    it(`ignores late ${kind} ${outcome} and finally while the replacement management load is pending`, async () => {
      const pending = deferred<DiscoveryEditorReply>(), replacement = deferred<DiscoveryEditorReply>()
      const old = api('old', action => action.kind === kind ? pending.promise : Promise.resolve(reply('old')))
      show(old, kind === 'search')
      if (kind === 'search') await search()
      else if (kind !== 'load') {
        await vi.waitUntil(() => (document.querySelector('input') as HTMLInputElement | null)?.value === 'old private draft')
        if (kind === 'save') await userEvent.fill(title(), 'Changed title')
        await userEvent.click(kind === 'withdraw' ? page.getByRole('button', {name: 'Remove from search', exact: true}) : saveIndex())
      } else await settle()
      expect(old.discoveryEditor.mock.calls.some(call => call[2].kind === kind)).toBe(true)
      show(api('next', () => replacement.promise)); await settle()
      if (outcome === 'resolve') pending.resolve(reply('old'))
      else pending.reject(new Error('Old private failure'))
      await settle()
      await expect.element(title()).toHaveValue('')
      await expect.element(saveIndex()).toBeDisabled()
      expect(document.body.textContent).not.toContain('old private')
      expect(document.querySelector('[role="alert"]')).toBeNull()
      await expect.element(page.getByRole('status')).toHaveTextContent('Working…')
      replacement.resolve(reply('next')); await settle()
      await expect.element(title()).toHaveValue('next private draft')
    })
  }
}

it('resets on native target and mode changes but preserves edits on same-scope rerenders and saves', async () => {
  const client = api('same')
  show(client); await expect.element(title()).toHaveValue('same private draft')
  await userEvent.fill(title(), 'Unsaved authored text')
  show(client, false, {...output, title: 'Renamed native app'}); await settle()
  await expect.element(title()).toHaveValue('Unsaved authored text')
  expect(client.discoveryEditor.mock.calls.filter(call => call[2].kind === 'load')).toHaveLength(1)
  await userEvent.click(page.getByRole('button', {name: 'Save draft', exact: true})); await settle()
  await expect.element(title()).toHaveValue('Unsaved authored text')
  show(client, true); await search()
  await expect.element(page.getByText('same private result', {exact: true})).toBeVisible()
  show(client, true, {...output, workpieceId: 2})
  expect(document.body.textContent).not.toContain('same private result')
  await expect.element(page.getByLabelText('Keyword or title')).toHaveValue('')
})
