import { expect, it } from 'vitest'
import { groupWorkspaces, navigationFor, offersSpaceMove, readCompany, spaceHint, versionIsCurrent, withoutSpaceHint } from './customerSpace'

const user = 'subject~http%3A%2F%2Flocalhost%3A37780~owner'
const DRONE = '00000000-0000-4000-8000-000000000011'
const ELECTRICAL = '00000000-0000-4000-8000-000000000021'
const context = {
  principalId: 'owner',
  activeSpaceId: DRONE,
  activeSpaceVersion: '7',
  name: 'Acme Electrical',
  spaces: [{ spaceId: ELECTRICAL, spaceName: 'Electrical' }, { spaceId: DRONE, spaceName: 'Drone' }],
  pod: { inferlab: 'http://localhost:32700/mind?tab=pages#source', work: 'http://localhost:32704',
    workBySpace: { [ELECTRICAL]: 'http://localhost:32730', [DRONE]: 'http://localhost:32731' },
    crmBySpace: { [ELECTRICAL]: 'http://localhost:32701', [DRONE]: 'http://localhost:32741' } },
}

it('reads the active Space, and tells a deployment without one (legacy) from one with none chosen', () => {
  expect(readCompany(context, user)).toMatchObject({ activeSpaceId: DRONE, activeSpaceVersion: '7', companyName: 'Acme Electrical' })
  expect(readCompany({ ...context, activeSpaceVersion: 'x' }, user).activeSpaceVersion).toBeNull()
  expect(readCompany({ ...context, activeSpaceId: null }, user).activeSpaceId).toBeNull()
  const { activeSpaceId: _, ...legacy } = context
  expect(readCompany(legacy, user).activeSpaceId).toBeUndefined()
})

it('refuses a context for another account', () => {
  expect(() => readCompany({ ...context, principalId: 'other' }, user)).toThrow('accounts changed')
})

it('links each app for the Space with one canonical ?space=, Work and CRM by their instance for it', () => {
  expect(navigationFor(readCompany(context, user), DRONE)).toEqual({ spaceId: DRONE, spaceName: 'Drone',
    inferlab: `http://localhost:32700/mind?tab=pages&space=${DRONE}#source`,
    work: `http://localhost:32731/?space=${DRONE}`, crm: `http://localhost:32741/?space=${DRONE}` })
  // A configured URL carrying a stale or conflicting hint gets exactly one, for this Space.
  const stale = company({ inferlab: `http://localhost:32700/?workspace=${ELECTRICAL}&space=${ELECTRICAL}`,
    workBySpace: { [DRONE]: `http://localhost:32731/?workspace=${ELECTRICAL}` } })
  const links = navigationFor(stale, DRONE)
  for (const href of [links.inferlab, links.work!]) {
    const params = new URL(href).searchParams
    expect(params.getAll('space')).toEqual([DRONE])
    expect(params.has('workspace')).toBe(false)
  }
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

it('drops an answer older than the choice shown, by version as a bigint, and takes an equal one', () => {
  expect(versionIsCurrent(null, null)).toBe(true)
  expect(versionIsCurrent('9', '10')).toBe(true)
  expect(versionIsCurrent('10', '9')).toBe(false)
  expect(versionIsCurrent('10', '10')).toBe(true)
  expect(versionIsCurrent('9007199254740993', '9007199254740992')).toBe(false)
  expect(versionIsCurrent('3', null)).toBe(false)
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
  // With no Spaces left to open, the list still groups.
  expect(groupWorkspaces([{ id: 'b', spaceId: null }, { id: 'c', spaceId: DRONE }], [], null)
    .map(group => [group.label, group.items.map(w => w.id)]))
    .toEqual([['Not in a Space', ['b']], ["Spaces you can't open", ['c']]])
})

it('offers the owner a move whenever there is somewhere to go, and unlinking even with no Spaces', () => {
  expect(offersSpaceMove(true, context.spaces, null)).toBe(true)
  expect(offersSpaceMove(true, [], DRONE)).toBe(true)
  expect(offersSpaceMove(true, [], null)).toBe(false)
  expect(offersSpaceMove(false, context.spaces, DRONE)).toBe(false)
})
