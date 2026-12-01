export type CustomerSpaceNavigation = {
  spaceId: string
  spaceName: string
  inferlab: string
  work?: string
  crm?: string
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

export const resolveCustomerSpace = (
  value: unknown, nativeUserId: string, requested: string | null,
): CustomerSpaceNavigation => {
  const context = record(value)
  const subject = /^subject~[^~]+~([^~]+)$/.exec(nativeUserId)?.[1]
  if (!subject || decodeURIComponent(subject) !== context?.principalId)
    throw new Error('Your accounts changed. Reload to verify your sign-in.')
  const spaces = Array.isArray(context.spaces) ? context.spaces.map(record).filter(space =>
    typeof space?.spaceId === 'string' && typeof space.spaceName === 'string') : []
  const space = requested ? spaces.find(space => space?.spaceId === requested)
    : spaces.length === 1 ? spaces[0] : undefined
  if (!space) throw new Error(requested ? 'This Space is not available to your account.' : 'Choose a Space in inferlab.')
  const spaceId = space.spaceId as string
  const pod = record(context.pod)
  const lab = safeUrl(pod?.inferlab)
  if (!lab) throw new Error('The inferlab destination is unavailable.')
  const inferlab = new URL(lab)
  inferlab.searchParams.set('workspace', spaceId)
  const destination = (name: 'work' | 'crm') => {
    const mapping = pod?.[`${name}BySpace`]
    return safeUrl(mapping === undefined ? pod?.[name] : record(mapping)?.[spaceId])
  }
  return { spaceId, spaceName: space.spaceName as string, inferlab: inferlab.href,
    work: destination('work'), crm: destination('crm') }
}
