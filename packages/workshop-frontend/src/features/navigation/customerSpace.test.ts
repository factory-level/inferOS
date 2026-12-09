import { expect, it } from 'vitest'
import { groupWorkspaces, navigationFor, readCompany, readIsCurrent, spaceHint, withoutSpaceHint } from './customerSpace'

const user = 'subject~http%3A%2F%2Flocalhost%3A37780~owner'
const DRONE = '00000000-0000-4000-8000-000000000011'
const ELECTRICAL = '00000000-0000-4000-8000-000000000021'
const context = {
  principalId: 'owner',
  activeSpaceId: DRONE,
  activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z',
  spaces: [{ spaceId: ELECTRICAL, spaceName: 'Electrical' }, { spaceId: DRONE, spaceName: 'Drone' }],
  pod: { inferlab: 'http://localhost:32700/mind?tab=pages#source', work: 'http://localhost:32704',
    workBySpace: { [ELECTRICAL]: 'http://localhost:32730', [DRONE]: 'http://localhost:32731' },
    crmBySpace: { [ELECTRICAL]: 'http://localhost:32701', [DRONE]: 'http://localhost:32741' } },
}

it('reads the active Space, and tells a deployment without one (legacy) from one with none chosen', () => {
  expect(readCompany(context, user)).toMatchObject({ activeSpaceId: DRONE, activeSpaceUpdatedAt: '2026-12-09T10:00:00.000Z' })
  expect(readCompany({ ...context, activeSpaceId: null }, user).activeSpaceId).toBeNull()
  const { activeSpaceId: _, ...legacy } = context
  expect(readCompany(legacy, user).activeSpaceId).toBeUndefined()
})

it('refuses a context for another account', () => {
  expect(() => readCompany({ ...context, principalId: 'other' }, user)).toThrow('accounts changed')
})

it('links each app for the Space: inferlab by ?space=, Work and CRM by their instance for it', () => {
  expect(navigationFor(readCompany(context, user), DRONE)).toEqual({ spaceId: DRONE, spaceName: 'Drone',
    inferlab: `http://localhost:32700/mind?tab=pages&space=${DRONE}#source`,
    work: 'http://localhost:32731/', crm: 'http://localhost:32741/' })
  expect(() => navigationFor(readCompany(context, user), 'foreign')).toThrow('not available')
})

const company = (pod: object) => readCompany({ ...context, pod: { ...context.pod, ...pod } }, user)

it('never falls back to generic Work for a missing or unsafe scoped destination', () => {
  expect(navigationFor(company({ workBySpace: {} }), DRONE).work).toBeUndefined()
  expect(navigationFor(company({ workBySpace: { [DRONE]: 'javascript:alert(1)' } }), DRONE).work).toBeUndefined()
})

it('takes ?space=, accepts ?workspace= as its alias, and refuses two different Spaces', () => {
  expect(spaceHint(`?space=${DRONE}`)).toEqual({ spaceId: DRONE })
  expect(spaceHint(`?workspace=${DRONE}`)).toEqual({ spaceId: DRONE })
  expect(spaceHint(`?space=${DRONE}&workspace=${DRONE}`)).toEqual({ spaceId: DRONE })
  expect(spaceHint(`?space=${DRONE}&workspace=${ELECTRICAL}`)).toEqual({ error: expect.stringContaining('two different Spaces') })
  expect(spaceHint('?tab=chat')).toBeNull()
  expect(withoutSpaceHint(`?tab=chat&space=${DRONE}&workspace=${DRONE}`)).toBe('?tab=chat')
  expect(withoutSpaceHint(`?space=${DRONE}`)).toBe('')
})

it('drops a read older than the change shown', () => {
  expect(readIsCurrent(null, null)).toBe(true)
  expect(readIsCurrent('2026-12-09T10:00:00.000Z', '2026-12-09T10:00:01.000Z')).toBe(true)
  expect(readIsCurrent('2026-12-09T10:00:00.000Z', '2026-12-09T09:59:59.000Z')).toBe(false)
  expect(readIsCurrent('2026-12-09T10:00:00.000Z', null)).toBe(false)
})

it('groups workspaces: the active Space, other Spaces, none, then Spaces no longer open', () => {
  const spaces = context.spaces
  const workspaces = [
    { id: 'a', spaceId: ELECTRICAL }, { id: 'b', spaceId: null }, { id: 'c', spaceId: DRONE },
    { id: 'd', spaceId: '00000000-0000-4000-8000-0000000000ff' }, { id: 'e' },
  ]
  expect(groupWorkspaces(workspaces, spaces, DRONE).map(group => [group.kind, group.label, group.items.map(w => w.id)]))
    .toEqual([
      ['active', 'Drone', ['c']],
      ['space', 'Electrical', ['a']],
      ['none', 'Not in a Space', ['b', 'e']],
      ['unavailable', "Spaces you can't open", ['d']],
    ])
  expect(groupWorkspaces([{ id: 'b', spaceId: null }], spaces, ELECTRICAL).map(group => [group.kind, group.items.length]))
    .toEqual([['active', 0], ['none', 1]])
  expect(groupWorkspaces([{ id: 'c', spaceId: DRONE }], spaces, null).map(group => group.kind)).toEqual(['space'])
})
