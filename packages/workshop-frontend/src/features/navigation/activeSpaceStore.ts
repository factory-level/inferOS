import {
  legacy, navigationFor, readCompany, readIsCurrent, spaceHint,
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
  spaces: SpaceSummary[]
  /** The Space shown: the active one, or in legacy mode the page's `?space=`. */
  space?: SpaceSummary
  /** The Space shown is only this page's `?space=` (legacy mode). */
  forThisPage: boolean
  navigation?: CustomerSpaceNavigation
  switching: boolean
  /** The hand-off this page carried, once it is adopted, so the page can drop it from its URL. */
  handledHint?: string
}

type State = {
  company?: CompanyContext
  /** The active Space shown, and when InferOps says it last changed. */
  activeSpaceId: string | null
  shownAt: string | null
  error?: string
  notice?: string
  switching: boolean
  pageHint?: string
  pendingHint?: string
  handledHint?: string
}

const PUT_REFUSALS: Record<string, string> = {
  no_grant: "You don't have access to that Space.",
  ACTIVE_SPACE_PERSON_ONLY: "This sign-in can't choose a Space.",
}

const refusal = async (response: Response): Promise<string> => {
  const body: unknown = await response.json().catch(() => undefined)
  const code = body !== null && typeof body === 'object' ? (body as { code?: unknown }).code : undefined
  return (typeof code === 'string' && PUT_REFUSALS[code]) || `Could not switch Space (${response.status}).`
}

/**
 * The active Space for one person on one InferLab origin. Reads `/auth/company` on load, focus and
 * visibility, never writing on them; writes `PUT /auth/active-space` only for a hand-off or a
 * switch, and shows a Space only once InferOps has accepted it. Each request is numbered: a read
 * sent before the last accepted switch, or answering an older change, is dropped.
 */
export class ActiveSpaceStore {
  #state: State = { activeSpaceId: null, shownAt: null, switching: false }
  #view: ActiveSpaceView
  #listeners = new Set<() => void>()
  #sequence = 0
  #lastSwitch = 0
  #handled = new Set<string>()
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

  /** Reads the active Space from InferOps. */
  async read(): Promise<void> {
    const sequence = ++this.#sequence
    try {
      const response = await this.fetcher(new URL('/auth/company', this.origin), {
        credentials: 'include', cache: 'no-store', signal: this.#abort?.signal,
      })
      if (!response.ok) throw new Error('Could not verify your Space. Return to inferlab to sign in.')
      const company = readCompany(await response.json(), this.userId)
      if (sequence < this.#lastSwitch) return
      if (!legacy(company) && this.#state.company && !legacy(this.#state.company)
          && !readIsCurrent(this.#state.shownAt, company.activeSpaceUpdatedAt)) return
      this.#set({ company, error: undefined,
        activeSpaceId: company.activeSpaceId ?? null, shownAt: company.activeSpaceUpdatedAt })
      await this.#takeHint()
    } catch (error) {
      if (this.#abort?.signal.aborted) return
      this.#set({ error: error instanceof Error ? error.message : 'Could not verify your Space.' })
    }
  }

  /**
   * Offers this page's `?space=` hand-off, handled once per hint: in legacy mode it is shown for
   * this page only; otherwise it becomes the active Space only if InferOps accepts it.
   */
  offer(search: string): void {
    const hint = spaceHint(search)
    if (hint === null) return
    if ('error' in hint) {
      if (this.#state.notice !== hint.error) this.#set({ notice: hint.error })
      return
    }
    if (this.#handled.has(hint.spaceId) || this.#state.pendingHint === hint.spaceId) return
    this.#set({ pendingHint: hint.spaceId })
    if (this.#state.company) void this.#takeHint()
  }

  /** Makes `spaceId` the person's active Space in InferOps, and shows it once InferOps accepts. */
  async switchTo(spaceId: string): Promise<boolean> {
    if (this.#state.company && legacy(this.#state.company)) {
      throw new Error('This inferlab version has no active Space to switch.')
    }
    const sequence = ++this.#sequence
    this.#set({ switching: true, notice: undefined })
    try {
      const response = await this.fetcher(new URL('/auth/active-space', this.origin), {
        method: 'PUT', credentials: 'include', cache: 'no-store',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ spaceId }),
      })
      if (!response.ok) {
        this.#set({ switching: false, notice: await refusal(response) })
        return false
      }
      const body = await response.json() as { activeSpaceId?: unknown; activeSpaceUpdatedAt?: unknown }
      if (typeof body.activeSpaceId !== 'string') throw new Error('inferlab answered without a Space.')
      this.#lastSwitch = Math.max(this.#lastSwitch, sequence)
      this.#set({ switching: false, activeSpaceId: body.activeSpaceId,
        shownAt: typeof body.activeSpaceUpdatedAt === 'string' ? body.activeSpaceUpdatedAt : null })
      return true
    } catch (error) {
      this.#set({ switching: false, notice: error instanceof Error ? error.message : 'Could not switch Space.' })
      return false
    }
  }

  async #takeHint(): Promise<void> {
    const spaceId = this.#state.pendingHint
    const company = this.#state.company
    if (!spaceId || !company) return
    this.#handled.add(spaceId)
    this.#set({ pendingHint: undefined })
    if (legacy(company)) {
      this.#set({ pageHint: spaceId })
      return
    }
    if (spaceId === this.#state.activeSpaceId || await this.switchTo(spaceId)) {
      this.#set({ handledHint: spaceId })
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
    window.removeEventListener('focus', this.#onFocus)
    document.removeEventListener('visibilitychange', this.#onVisible)
  }

  #set(patch: Partial<State>): void {
    this.#state = { ...this.#state, ...patch }
    this.#view = this.#render()
    for (const listener of this.#listeners) listener()
  }

  #render(): ActiveSpaceView {
    const { company, error, notice, switching, handledHint } = this.#state
    if (!company) {
      return { status: error ? 'error' : 'loading', error, notice, legacy: false, spaces: [],
        forThisPage: false, switching }
    }
    const isLegacy = legacy(company)
    // Legacy mode shows the page's own hint, or the only Space; it never picks among several.
    const shownId = isLegacy
      ? this.#state.pageHint ?? (company.spaces.length === 1 ? company.spaces[0]!.spaceId : null)
      : this.#state.activeSpaceId
    let navigation: CustomerSpaceNavigation | undefined
    let shownError = error
    if (shownId) {
      try { navigation = navigationFor(company, shownId) } catch (cause) {
        shownError = cause instanceof Error ? cause.message : 'This Space is not available to your account.'
      }
    }
    return {
      status: shownError && !navigation ? 'error' : 'ready',
      error: shownError, notice, legacy: isLegacy, spaces: company.spaces,
      space: navigation && { spaceId: navigation.spaceId, spaceName: navigation.spaceName },
      forThisPage: isLegacy && navigation !== undefined && this.#state.pageHint === navigation.spaceId,
      navigation, switching, handledHint,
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
