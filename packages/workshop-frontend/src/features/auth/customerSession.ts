import type { RpcStub } from 'capnweb'
import type { PublicApi, ServerConfig } from '@gadgets/workshop-shared/api'
import { HANDOFF_PATH, ticketFromHandoffFragment } from '../../connectHandoff'
import { clearChooseAccountNext } from './chooseAccount'

const FLOW_KEY = 'inferlab.redirectLogin'
const BOOT_KEY = 'inferlab.completedLogin'
const LIFETIME = 5 * 60_000

const readOnce = (key: string): Record<string, unknown> | null => {
  const raw = sessionStorage.getItem(key)
  sessionStorage.removeItem(key)
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch { return null }
}

const safePath = (value: unknown): string => {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/'
  const url = new URL(value, location.origin)
  return url.origin === location.origin && url.pathname !== HANDOFF_PATH
    ? url.pathname + url.search + url.hash : '/'
}

const tokenHash = async (token: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Checks the central browser identity before any customer-pod authenticated UI mounts. */
export const prepareCustomerSession = async (api: RpcStub<PublicApi>, config: ServerConfig): Promise<boolean> => {
  if (!config.customerApps) return true
  const path = location.pathname + location.search + location.hash
  if (location.pathname === HANDOFF_PATH) {
    if (!sessionStorage.getItem(FLOW_KEY)) return true // Existing connect/login popup handoff.
    const ticket = ticketFromHandoffFragment(location.hash)
    history.replaceState(history.state, '', HANDOFF_PATH)
    const flow = readOnce(FLOW_KEY)
    if (!ticket || typeof flow?.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(flow.nonce) ||
        typeof flow.createdAt !== 'number' || Date.now() - flow.createdAt < 0 || Date.now() - flow.createdAt > LIFETIME) {
      throw new Error('This sign-in has expired. Return to inferlab and try again.')
    }
    const token = await api.completeRedirectLogin(ticket, flow.nonce)
    const returnTo = safePath(flow.returnTo)
    localStorage.setItem('authToken', token)
    clearChooseAccountNext()
    sessionStorage.setItem(BOOT_KEY, JSON.stringify({ digest: await tokenHash(token), returnTo, createdAt: Date.now() }))
    location.replace(returnTo)
    return false
  }
  const boot = readOnce(BOOT_KEY)
  const token = localStorage.getItem('authToken')
  if (boot && token && boot.returnTo === path && typeof boot.createdAt === 'number' &&
      Date.now() >= boot.createdAt && Date.now() - boot.createdAt < 30_000 && boot.digest === await tokenHash(token)) return true

  // Discard only the native browser credential. Global sign-out would revoke the central identity
  // we are about to reuse. The router has not mounted, so no old authenticated RPC exists here.
  localStorage.removeItem('authToken')
  const search = new URLSearchParams(location.search)
  if (search.get('inferlabSignIn') === 'manual') {
    search.delete('inferlabSignIn')
    const flow = readOnce(FLOW_KEY)
    const returnTo = flow ? safePath(flow.returnTo) : location.pathname + (search.size ? `?${search}` : '') + location.hash
    history.replaceState(history.state, '', returnTo)
    return true
  }
  if (!config.authVendors.some(vendor => vendor.vendorId === 'inferlab')) {
    throw new Error('Central sign-in is unavailable for this customer.')
  }
  const { url, nonce, attempt } = await api.startGatekeeperLogin('inferlab', { chooseAccount: false, silentOnly: true })
  try {
    sessionStorage.setItem(FLOW_KEY, JSON.stringify({ nonce, returnTo: safePath(path), createdAt: Date.now() }))
    location.replace(url)
    return false
  } finally {
    attempt[Symbol.dispose]()
  }
}
