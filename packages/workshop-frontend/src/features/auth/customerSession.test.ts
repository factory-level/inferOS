// @vitest-environment jsdom
import type { RpcStub } from 'capnweb'
import type { PublicApi, ServerConfig } from '@gadgets/workshop-shared/api'
import { beforeEach, expect, it } from 'vitest'
import { prepareCustomerSession } from './customerSession'

const api = {} as RpcStub<PublicApi>
const config = { customerApps: { name: 'FieldOps', pod: { inferlab: 'http://localhost:3000' } } } as ServerConfig

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  history.replaceState(null, '', '/?inferlabSignIn=manual')
})

it('preserves a deep link and share fragment when silent sign-in falls back to manual login', async () => {
  localStorage.setItem('authToken', 'stale-native-account')
  sessionStorage.setItem('inferlab.redirectLogin', JSON.stringify({ returnTo: '/gadget/example?mode=view#share-capability' }))
  expect(await prepareCustomerSession(api, config)).toBe(true)
  expect(location.pathname + location.search + location.hash).toBe('/gadget/example?mode=view#share-capability')
  expect(localStorage.getItem('authToken')).toBeNull()
  expect(sessionStorage.getItem('inferlab.redirectLogin')).toBeNull()
})

it.each(['https://outside.example/path', '//outside.example/path', '/connect/handoff#ticket', '/\\outside.example/path'])(
  'rejects an unsafe fallback destination %s', async returnTo => {
    sessionStorage.setItem('inferlab.redirectLogin', JSON.stringify({ returnTo }))
    expect(await prepareCustomerSession(api, config)).toBe(true)
    expect(location.pathname + location.search + location.hash).toBe('/')
  },
)

it('allows manual sign-in without a saved flow and removes only its control parameter', async () => {
  history.replaceState(null, '', '/gadget/example?mode=view&inferlabSignIn=manual#share-capability')
  expect(await prepareCustomerSession(api, config)).toBe(true)
  expect(location.pathname + location.search + location.hash).toBe('/gadget/example?mode=view#share-capability')
})

it('does not alter native authentication in deployments without customer apps', async () => {
  localStorage.setItem('authToken', 'native-account')
  expect(await prepareCustomerSession(api, {} as ServerConfig)).toBe(true)
  expect(localStorage.getItem('authToken')).toBe('native-account')
})
