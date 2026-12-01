import { expect, it } from 'vitest'
import { resolveCustomerSpace } from './customerSpace'

const user = 'subject~http%3A%2F%2Flocalhost%3A37780~owner'
const context = {
  principalId: 'owner',
  spaces: [{ spaceId: 'electrical', spaceName: 'Electrical' }, { spaceId: 'drone', spaceName: 'Drone' }],
  pod: { inferlab: 'http://localhost:32700/mind?tab=pages#source', work: 'http://localhost:32704',
    workBySpace: { electrical: 'http://localhost:32730', drone: 'http://localhost:32731' },
    crmBySpace: { electrical: 'http://localhost:32701', drone: 'http://localhost:32741' } },
}
it('preserves the selected Space in lab and selects its corresponding app instances', () => {
  expect(resolveCustomerSpace(context, user, 'drone')).toEqual({ spaceId: 'drone', spaceName: 'Drone',
    inferlab: 'http://localhost:32700/mind?tab=pages&workspace=drone#source',
    work: 'http://localhost:32731/', crm: 'http://localhost:32741/' })
})
it('refuses revoked, foreign, ambiguous and changed-account contexts', () => {
  expect(() => resolveCustomerSpace(context, user, 'foreign')).toThrow('not available')
  expect(() => resolveCustomerSpace(context, user, null)).toThrow('Choose a Space')
  expect(() => resolveCustomerSpace({ ...context, spaces: [] }, user, 'drone')).toThrow('not available')
  expect(() => resolveCustomerSpace({ ...context, principalId: 'other' }, user, 'drone')).toThrow('accounts changed')
})
it('never falls back to generic Work for a missing or unsafe scoped destination', () => {
  expect(resolveCustomerSpace({ ...context, pod: { ...context.pod, workBySpace: {} } }, user, 'drone').work).toBeUndefined()
  expect(resolveCustomerSpace({ ...context, pod: { ...context.pod, workBySpace: { drone: 'javascript:alert(1)' } } }, user, 'drone').work).toBeUndefined()
})
it('can select the only live Space without a hint', () => {
  expect(resolveCustomerSpace({ ...context, spaces: context.spaces.slice(1) }, user, null).spaceId).toBe('drone')
})
