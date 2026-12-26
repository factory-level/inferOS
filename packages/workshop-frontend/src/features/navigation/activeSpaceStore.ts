import {
  legacy, navigationFor, readCompany, spaceHint, spaceVersion, versionIsCurrent,
  type CompanyContext, type CustomerSpaceNavigation, type SpaceSummary,
} from './customerSpace'

/** What inferOS shows of the person's InferLab Space (space-contract.md). */
export type ActiveSpaceView = {
  status: 'loading' | 'ready' | 'error'
  /** Why the Spaces could not be read. */
  error?: string
  /** A hand-off or switch that failed; what is shown stays the server's. */
  notice?: string
  /** This InferOps has no active Space (before FAC-439): no switcher, `?space=` for this page only. */
  legacy: boolean
  /** The company's name, for the "<company> · <Space>" header. */
  companyName?: string
  spaces: SpaceSummary[]
  /** The Space shown: the active one, or in legacy mode this page's own `?space=`. */
  space?: SpaceSummary
  /** The Space shown is only this page's `?space=` (legacy mode). */
  forThisPage: boolean
  navigation?: CustomerSpaceNavigation
  switching: boolean
  /**
   * The Space a new workspace is created in: the active Space InferOps holds, or null. Never a
   * legacy page hint, which is shown but persists nothing. Undefined until it is known.
   */
  creationSpaceId?: string | null
  /** Hand-offs InferOps accepted, by URL occurrence: the page drops each from its own URL. */
  accepted: ReadonlyMap<string, string>
}

type State = {
  company?: CompanyContext
  /** The active Space shown, and the version of the choice it came from. */
  activeSpaceId: string | null
  shownVersion: string | null
  error?: string
  notice?: string
  /** The sequence number of the switch whose answer is awaited, if any. */
  switching?: number
  /** Legacy mode only: the current URL's own `?space=`. */
  pageHint?: string
  accepted: ReadonlyMap<string, string>
}

const PUT_REFUSALS: Record<string, string> = {
  no_grant: "You don't have access to that Space.",
  ACTIVE_SPACE_PERSON_ONLY: "This sign-in can't choose a Space.",
}

const refusal = async (response: Response): Promise<string> => {
  const body: unknown = await response.json().catch(() => undefined)
  const envelope = body !== null && typeof body === 'object' ? (body as { code?: unknown; error?: { code?: unknown } }) : undefined
  const code = envelope?.error?.code ?? envelope?.code
  return (typeof code === 'string' && PUT_REFUSALS[code]) || `Could not switch Space (${response.status}).`
}

/**
 * The active Space for one person on one InferLab origin. Reads `/auth/company` on load, focus and
 * visibility, never writing on them; writes `PUT /auth/active-space` only for a hand-off or a
 * switch, and shows a Space only once InferOps has accepted it. Every answer, read or write, is
 * ordered by the choice's version: one older than what is shown is dropped. Only the latest switch
 * started may set the busy state or a notice.
 */
export class ActiveSpaceStore {
  #state: State = { activeSpaceId: null, shownVersion: null, accepted: new Map() }
  #view: ActiveSpaceView
  #listeners = new Set<() => void>()
  #sequence = 0
  #reading?: Promise<void>
  /** URL occurrences whose hand-off was taken, so each is PUT once, whatever Space it names. */
  #offered = new Set<string>()
  #pending: { occurrence: string; spaceId: string }[] = []
  /** Switches whose answer is awaited, hand-offs included. */
  #inflight = new Set<Promise<unknown>>()
  #abort?: AbortController

  constructor(private origin: string, private userId: string, private fetcher: typeof fetch = (...args) => fetch(...args)) {
    this.#view = this.#render()
  }

  get view(): ActiveSpaceView { return this.#view }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    if (this.#listeners.size === 1) this.#start()
    return () => {
      this.#listeners.delete(listener)
      if (this.#listeners.size === 0) this.#stop()
    }
  }

  /**
   * Reads the active Space from InferOps. Concurrent calls share one request, until the store is
   * stopped: a read the stop aborted is never shared with a later subscriber, who reads anew.
   */
  read(): Promise<void> {
    if (this.#reading) return this.#reading
    const reading: Promise<void> = this.#read(this.#abort).finally(() => {
      if (this.#reading === reading) this.#reading = undefined
    })
    this.#reading = reading
    return reading
  }

  async #read(abort: AbortController | undefined): Promise<void> {
    try {
      const response = await this.fetcher(new URL('/auth/company', this.origin), {
        credentials: 'include', cache: 'no-store', signal: abort?.signal,
      })
      if (!response.ok) throw new Error('Could not verify your Space. Return to inferlab to sign in.')
      const body: unknown = await response.json()
      // Stopped while the body was read: a later subscriber reads anew, so this answer shows nothing.
      if (abort?.signal.aborted) return
      const company = readCompany(body, this.userId)
      if (!legacy(company) && !versionIsCurrent(this.#state.shownVersion, company.activeSpaceVersion)) {
        // An older choice than the one shown: keep showing that one, with this read's Space list.
        this.#set({ company: { ...company, activeSpaceId: this.#state.activeSpaceId,
          activeSpaceVersion: this.#state.shownVersion }, error: undefined })
      } else {
        this.#set({ company, error: undefined,
          activeSpaceId: company.activeSpaceId ?? null, shownVersion: company.activeSpaceVersion })
      }
      this.#takeHandoffs()
    } catch (error) {
      // This read's own stop, not a later one's: an abort is never shown as an error.
      if (abort?.signal.aborted) return
      this.#set({ error: error instanceof Error ? error.message : 'Could not verify your Space.' })
    }
  }

  dismissNotice(): void {
    if (this.#state.notice) this.#set({ notice: undefined })
  }

  /**
   * Offers the `?space=` hand-off of URL occurrence `occurrence` (one visit to one history entry),
   * once. In legacy mode it is shown for this page only; otherwise it is PUT, even when it names
   * the Space already shown, and becomes the active Space only if InferOps accepts it.
   */
  offer(search: string, occurrence: string): void {
    const hint = spaceHint(search)
    const pageHint = hint && 'spaceId' in hint ? hint.spaceId : undefined
    if (pageHint !== this.#state.pageHint) this.#set({ pageHint })
    if (hint === null) return
    if ('error' in hint) {
      if (this.#state.notice !== hint.error) this.#set({ notice: hint.error })
      return
    }
    if (this.#offered.has(occurrence)) return
    this.#offered.add(occurrence)
    this.#pending.push({ occurrence, spaceId: hint.spaceId })
    if (this.#state.company) this.#takeHandoffs()
  }

  /**
   * Resolves once the Space shown is settled: the first read is answered, and no switch or hand-off
   * is still waiting for InferOps. A creation committed then uses the Space the person last chose.
   */
  async settled(): Promise<void> {
    if (!this.#state.company && !this.#state.error) await this.read()
    while (this.#inflight.size > 0) await Promise.allSettled(this.#inflight)
  }

  /** Makes `spaceId` the person's active Space in InferOps, and shows it once InferOps accepts. */
  switchTo(spaceId: string): Promise<boolean> {
    const switched = this.#switch(spaceId)
    this.#track(switched)
    return switched
  }

  #track(promise: Promise<unknown>): void {
    this.#inflight.add(promise)
    // then(done, done), not finally: finally's promise rejects again with the switch, and nobody holds it.
    const done = () => { this.#inflight.delete(promise) }
    void promise.then(done, done)
  }

  async #switch(spaceId: string): Promise<boolean> {
    if (this.#state.company && legacy(this.#state.company)) {
      throw new Error('This inferlab version has no active Space to switch.')
    }
    const sequence = ++this.#sequence
    const latest = () => this.#state.switching === sequence
    this.#set({ switching: sequence, notice: undefined })
    try {
      const response = await this.fetcher(new URL('/auth/active-space', this.origin), {
        method: 'PUT', credentials: 'include', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spaceId }),
      })
      if (!response.ok) {
        const notice = await refusal(response)
        if (latest()) this.#set({ switching: undefined, notice })
        return false
      }
      const body = await response.json() as { activeSpaceId?: unknown; activeSpaceVersion?: unknown }
      if (typeof body.activeSpaceId !== 'string') throw new Error('inferlab answered without a Space.')
      const version = spaceVersion(body.activeSpaceVersion)
      // Shown only if no newer choice is: an older answer landing last never replaces a newer one.
      const patch: Partial<State> = versionIsCurrent(this.#state.shownVersion, version)
        ? { activeSpaceId: body.activeSpaceId, shownVersion: version } : {}
      this.#set(latest() ? { ...patch, switching: undefined } : patch)
      return true
    } catch (error) {
      if (latest()) {
        this.#set({ switching: undefined, notice: error instanceof Error ? error.message : 'Could not switch Space.' })
      }
      return false
    }
  }

  /** Forgets an accepted hand-off once the page has dropped it from its URL. */
  acknowledge(occurrence: string): void {
    if (!this.#state.accepted.has(occurrence)) return
    const accepted = new Map(this.#state.accepted)
    accepted.delete(occurrence)
    this.#set({ accepted })
  }

  #takeHandoffs(): void {
    const company = this.#state.company
    if (!company) return
    const pending = this.#pending.splice(0)
    // Legacy mode persists nothing: the hint is only shown, while the page's URL carries it.
    if (legacy(company)) return
    for (const { occurrence, spaceId } of pending) {
      this.#track(this.switchTo(spaceId).then(ok => {
        if (ok) this.#set({ accepted: new Map(this.#state.accepted).set(occurrence, spaceId) })
      }))
    }
  }

  #onFocus = () => { void this.read() }
  #onVisible = () => { if (document.visibilityState === 'visible') void this.read() }

  #start(): void {
    this.#abort = new AbortController()
    window.addEventListener('focus', this.#onFocus)
    document.addEventListener('visibilitychange', this.#onVisible)
    void this.read()
  }

  #stop(): void {
    this.#abort?.abort()
    this.#reading = undefined
    window.removeEventListener('focus', this.#onFocus)
    document.removeEventListener('visibilitychange', this.#onVisible)
  }

  #set(patch: Partial<State>): void {
    this.#state = { ...this.#state, ...patch }
    this.#view = this.#render()
    for (const listener of this.#listeners) listener()
  }

  #render(): ActiveSpaceView {
    const { company, error, notice, accepted } = this.#state
    const switching = this.#state.switching !== undefined
    if (!company) {
      return { status: error ? 'error' : 'loading', error, notice, legacy: false, spaces: [],
        forThisPage: false, switching, accepted }
    }
    const isLegacy = legacy(company)
    // Legacy mode shows only the page's own hint: it never picks a Space for the person.
    const shownId = isLegacy ? this.#state.pageHint ?? null : this.#state.activeSpaceId
    let navigation: CustomerSpaceNavigation | undefined
    let shownError = error
    if (shownId) {
      try { navigation = navigationFor(company, shownId) } catch (cause) {
        shownError = cause instanceof Error ? cause.message : 'This Space is not available to your account.'
      }
    }
    return {
      status: shownError && !navigation ? 'error' : 'ready',
      error: shownError, notice, legacy: isLegacy, companyName: company.companyName, spaces: company.spaces,
      space: navigation && { spaceId: navigation.spaceId, spaceName: navigation.spaceName },
      forThisPage: isLegacy && navigation !== undefined,
      navigation, switching, accepted,
      creationSpaceId: isLegacy ? null : navigation?.spaceId ?? null,
    }
  }
}

const stores = new Map<string, ActiveSpaceStore>()

/** The one store for this person on this InferLab origin, shared by every component of the page. */
export const activeSpaceStore = (origin: string, userId: string): ActiveSpaceStore => {
  const key = `${origin}\u0000${userId}`
  let store = stores.get(key)
  if (!store) {
    store = new ActiveSpaceStore(origin, userId)
    stores.set(key, store)
  }
  return store
}
