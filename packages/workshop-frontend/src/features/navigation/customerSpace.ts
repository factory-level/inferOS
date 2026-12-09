// The InferLab Space (FAC-438): InferLab's business context, named by a UUID InferLab issues. It is
// not an InferOS workspace. InferOps keeps which Space a person has active; InferOS only reads it,
// asks InferOps to change it, and shows workspaces grouped by the Space each is in. None of this
// authorizes anything: the server checks a live grant for every Space operation.

export type SpaceSummary = { spaceId: string; spaceName: string }

export type CustomerSpaceNavigation = {
  spaceId: string
  spaceName: string
  inferlab: string
  work?: string
  crm?: string
}

/** `GET /auth/company`, as inferOS uses it. */
export type CompanyContext = {
  spaces: SpaceSummary[]
  /**
   * The person's active Space; null when none is chosen. Undefined when this InferOps predates the
   * active Space (FAC-439): inferOS then works in legacy mode (see `legacy`).
   */
  activeSpaceId: string | null | undefined
  /** When the active Space last changed (ISO time), for ordering reads; null when never. */
  activeSpaceUpdatedAt: string | null
  pod: Record<string, unknown> | undefined
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined

const safeUrl = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.username || url.password || (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return undefined
    return url.href
  } catch { return undefined }
}

/** Whether this InferOps answers without an active Space (before FAC-439). */
export const legacy = (company: CompanyContext): boolean => company.activeSpaceId === undefined

/**
 * Reads `/auth/company` for the signed-in InferOS user `nativeUserId`. Throws when it is for
 * another person, so one account's Spaces never show under another's sign-in.
 */
export const readCompany = (value: unknown, nativeUserId: string): CompanyContext => {
  const context = record(value)
  const subject = /^subject~[^~]+~([^~]+)$/.exec(nativeUserId)?.[1]
  if (!subject || decodeURIComponent(subject) !== context?.principalId)
    throw new Error('Your accounts changed. Reload to verify your sign-in.')
  const spaces = (Array.isArray(context.spaces) ? context.spaces : []).map(record).flatMap(space =>
    typeof space?.spaceId === 'string' && typeof space.spaceName === 'string'
      ? [{ spaceId: space.spaceId, spaceName: space.spaceName }] : [])
  const active = context.activeSpaceId
  const updatedAt = context.activeSpaceUpdatedAt
  return {
    spaces,
    activeSpaceId: !('activeSpaceId' in context) ? undefined : typeof active === 'string' ? active : null,
    activeSpaceUpdatedAt: typeof updatedAt === 'string' ? updatedAt : null,
    pod: record(context.pod),
  }
}

/**
 * The Space a link into inferOS hands off: `?space=` (canonical) or `?workspace=` (its alias,
 * until FAC-331). Null when there is none; an error when they name different Spaces.
 */
export const spaceHint = (search: string): { spaceId: string } | { error: string } | null => {
  const params = new URLSearchParams(search)
  const space = params.get('space')
  const alias = params.get('workspace')
  if (space !== null && alias !== null && space !== alias)
    return { error: 'This link names two different Spaces, so it was not used.' }
  const spaceId = space ?? alias
  return spaceId ? { spaceId } : null
}

/** Removes the Space hand-off from `search` once it has been handled. */
export const withoutSpaceHint = (search: string): string => {
  const params = new URLSearchParams(search)
  params.delete('space')
  params.delete('workspace')
  const rest = params.toString()
  return rest ? `?${rest}` : ''
}

/**
 * Where the apps are for Space `spaceId`: InferLab's link carries `?space=`; Work and CRM use the
 * instance mapped for that Space, never a generic one in its place. Throws when the person can't
 * open that Space.
 */
export const navigationFor = (company: CompanyContext, spaceId: string): CustomerSpaceNavigation => {
  const space = company.spaces.find(candidate => candidate.spaceId === spaceId)
  if (!space) throw new Error('This Space is not available to your account.')
  const lab = safeUrl(company.pod?.inferlab)
  if (!lab) throw new Error('The inferlab destination is unavailable.')
  const inferlab = new URL(lab)
  inferlab.searchParams.set('space', spaceId)
  const destination = (name: 'work' | 'crm') => {
    const mapping = company.pod?.[`${name}BySpace`]
    return safeUrl(mapping === undefined ? company.pod?.[name] : record(mapping)?.[spaceId])
  }
  return { spaceId, spaceName: space.spaceName, inferlab: inferlab.href,
    work: destination('work'), crm: destination('crm') }
}

/**
 * Whether a read answering `readAt` may replace what is shown, last changed at `shownAt`: not
 * when it is older. Orders reads across tabs and apps, since InferOps stamps each change.
 */
export const readIsCurrent = (shownAt: string | null, readAt: string | null): boolean =>
  shownAt === null || (readAt !== null && Date.parse(readAt) >= Date.parse(shownAt))

export type WorkspaceGroup<T> = {
  key: string
  /** `active`: the active Space; `space`: another Space the person can open; `none`: in no Space;
   *  `unavailable`: in Spaces the person can no longer open. */
  kind: 'active' | 'space' | 'none' | 'unavailable'
  label: string
  items: T[]
}

/**
 * Groups workspaces by their Space link, in order: the active Space, the other Spaces the person
 * can open (in InferLab's order), "Not in a Space", then "Spaces you can't open". Empty groups are
 * left out, except the active Space, which is always first. The grouping only orders the person's
 * own list; it shows and hides nothing.
 */
export const groupWorkspaces = <T extends { spaceId?: string | null }>(
  workspaces: readonly T[], spaces: readonly SpaceSummary[], activeSpaceId: string | null,
): WorkspaceGroup<T>[] => {
  const known = new Set(spaces.map(space => space.spaceId))
  const groups: WorkspaceGroup<T>[] = []
  const active = spaces.find(space => space.spaceId === activeSpaceId)
  if (active) {
    groups.push({ key: `space:${active.spaceId}`, kind: 'active', label: active.spaceName,
      items: workspaces.filter(workspace => workspace.spaceId === active.spaceId) })
  }
  for (const space of spaces) {
    if (space === active) continue
    const items = workspaces.filter(workspace => workspace.spaceId === space.spaceId)
    if (items.length) groups.push({ key: `space:${space.spaceId}`, kind: 'space', label: space.spaceName, items })
  }
  const none = workspaces.filter(workspace => !workspace.spaceId)
  if (none.length) groups.push({ key: 'none', kind: 'none', label: 'Not in a Space', items: none })
  const unavailable = workspaces.filter(workspace => workspace.spaceId && !known.has(workspace.spaceId))
  if (unavailable.length) {
    groups.push({ key: 'unavailable', kind: 'unavailable', label: "Spaces you can't open", items: unavailable })
  }
  return groups
}
