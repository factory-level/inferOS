/**
 * Native InferOS shell search over InferOps' shared `discovery.search` (FAC-487).
 *
 * It runs on the person's own InferLab connection: the same origin, cookie session and active Space
 * the Space switcher uses (`activeSpaceStore`), so InferOps derives every scope from that session
 * and nothing here can widen it. Results are what the reader may find in that Space now: explicitly
 * indexed InferOS apps and Blueprints, InferWork pages and forms, handbook procedures and widgets.
 *
 * - **A failure is never an empty list.** Refusals, timeouts and malformed answers are `error`;
 *   "nothing matched" is only ever the owner's own answer.
 * - **The last query wins.** A new query aborts the one in flight; `dispose()` (the Space or the
 *   sign-in changed) aborts it and answers nothing more.
 * - **Opening asks again.** A hit carries only an opaque handle; `open()` asks the owner what it
 *   opens now, then the resolver for a link built from trusted origins, and still refuses a link to
 *   any origin this deployment did not name.
 */

import {
  isWorkRecordAddress, readWorkRecordLink, WORK_RECORD_RESOLVE_PATH,
} from '@gadgets/workshop-shared/work-record-link'

/** What a hit is, as InferOps names it. An app and its template stay distinct. */
export type ShellHitKind =
  | 'app'
  | 'blueprint'
  | 'page'
  | 'form'
  | 'report'
  | 'workflow'
  | 'document'
  | 'widget'
  | 'widget_definition'
/** Where a hit lives, for its label. */
export type ShellHitOrigin = 'inferos' | 'inferwork' | 'infermind' | 'inferops'
/** The opaque handle `open()` takes; never a route or a URL. */
export type ShellHitTarget = {
  type: 'discovery_entry' | 'document' | 'widget' | 'widget_definition'
  id: string
}

export type ShellHit = {
  /** Stable across requests for the same target. */
  key: string
  kind: ShellHitKind
  origin: ShellHitOrigin
  /** Display text only. */
  title: string
  /** Display text only. */
  excerpt: string
  /** Server rank, 1-based. */
  rank: number
  target: ShellHitTarget
  /** Titles of visible related references, such as a procedure that mentions it. */
  related: string[]
}

export type ShellSearchResult =
  | {
      kind: 'answer'
      hits: ShellHit[]
      /** Every answering source matched on words only. */
      keyword: boolean
      /** A requested source did not answer: the list may be incomplete. */
      partial: boolean
    }
  /** Search could not answer; nothing from it is shown. */
  | { kind: 'error'; timeout: boolean }
  /** Discovery is switched off for this Space. */
  | { kind: 'disabled' }

/** What a selected hit opens now. */
export type ShellOpening =
  | ShellTemplate
  /** A path on this InferOS origin; its own route checks access again. */
  | { kind: 'route'; path: string }
  /** A link on another origin this deployment trusts. */
  | { kind: 'external'; href: string }
  /** A built-in widget, which InferOS has no place to show. */
  | { kind: 'widget' }
  /** Withdrawn, revoked, deleted or hidden: indistinguishable on purpose. */
  | { kind: 'gone' }
  /** The resolver named an origin this deployment does not trust. */
  | { kind: 'denied' }
  /** Could not be answered now; retryable. */
  | { kind: 'error' }

export type ShellTemplate = {
  kind: 'template'
  source: 'builtin' | 'inferwork.widget'
  widget: string
  title: string
  purpose: string
  version: number | null
}

/** Whether the shell should offer search here, from InferOps' cheap probe. */
export type ShellAvailability = 'available' | 'unavailable' | 'error'

export type ShellSearchOptions = {
  /** The InferLab origin (`customerApps.pod.inferlab`), which serves the API with the session. */
  origin: string
  /** The active Space InferOps holds for this person. */
  spaceId: string
  /** This page's own origin. */
  here: string
  /** The other origins this deployment names (InferLab, Work, CRM). */
  trusted: readonly string[]
  /** The active Space's own Work origin. A different trusted app cannot serve a record. */
  workOrigin?: string | undefined
  fetcher?: typeof fetch
}

export type ShellPreview = { kind: 'image'; src: string } | { kind: 'html'; html: string } | { kind: 'summary'; summary?: { purpose: string; inputs: string[]; capabilities: string[] } }

export type ShellSearch = {
  availability(): Promise<ShellAvailability>
  /** The answer for `query`, or null when superseded or disposed: show nothing from it. */
  search(query: string): Promise<ShellSearchResult | null>
  open(target: ShellHitTarget): Promise<ShellOpening>
  /** Read an authorized publisher image or inert example markup; never a model-supplied URL. */
  preview(target: ShellHitTarget, signal: AbortSignal): Promise<ShellPreview | null>
  /** Abort the request in flight and answer nothing more. */
  dispose(): void
}

const SEARCH_PATH = '/knowledge/discovery-search'
const OPEN_PATH = '/knowledge/discovery-open'
const AVAILABILITY_PATH = '/knowledge/discovery-availability'
const RESOLVE_PATH = '/resources/resolve'
const QUERY_MAX = 200
const K = 10

const KINDS = new Set<string>([
  'app', 'blueprint', 'page', 'form', 'report', 'workflow', 'document', 'widget', 'widget_definition',
])
const SOURCES = new Set<string>([
  'discovery.entry', 'knowledge.document', 'widget.registry', 'widget.definition', 'knowledge.mention',
])
const ORIGINS = new Set<string>(['inferos', 'inferwork', 'infermind', 'inferops'])
const TARGETS = new Set<string>(['discovery_entry', 'document', 'widget', 'widget_definition'])
const REASONS = new Set<string>(['title', 'alias', 'lexical', 'semantic'])
const STATUSES = new Set<string>(['semantic', 'keyword_only', 'unavailable'])

/** A bound on availability rows, generous so a newer InferOps naming more owners still reads. */
const AVAILABILITY_ROWS_MAX = 32
class Malformed extends Error {}
const record = (v: unknown, keys: readonly string[], optional: readonly string[] = []) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Malformed()
  const row = v as Record<string, unknown>
  if (!keys.every((k) => Object.hasOwn(row, k)) || !Object.keys(row).every((k) => keys.includes(k) || optional.includes(k)))
    throw new Malformed()
  return row
}
const text = (v: unknown, max: number, empty = false) => {
  if (typeof v !== 'string' || v.length > max || (!empty && !v)) throw new Malformed()
  return v
}
const list = (v: unknown, max: number) => {
  if (!Array.isArray(v) || v.length > max) throw new Malformed()
  return v as unknown[]
}
const member = <T extends string>(v: unknown, set: Set<string>) => {
  if (typeof v !== 'string' || !set.has(v)) throw new Malformed()
  return v as T
}
const whole = (v: unknown, min: number) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw new Malformed()
  return v
}

const handle = (v: unknown): ShellHitTarget => {
  const t = record(v, ['type', 'id', 'revision'])
  if (t.revision !== null) whole(t.revision, 0)
  return { type: member(t.type, TARGETS), id: text(t.id, 300) }
}

const hitOf = (v: unknown): ShellHit => {
  const h = record(
    v,
    ['key', 'kind', 'source', 'origin', 'title', 'excerpt', 'reasons', 'rank', 'target', 'related'],
    ['indexed_revision'],
  )
  member(h.source, SOURCES)
  const reasons = list(h.reasons, REASONS.size)
  if (!reasons.length) throw new Malformed()
  reasons.forEach((r) => member(r, REASONS))
  return {
    key: text(h.key, 300),
    kind: member(h.kind, KINDS),
    origin: member(h.origin, ORIGINS),
    title: text(h.title, 120),
    excerpt: text(h.excerpt, 2000, true),
    rank: whole(h.rank, 1),
    target: handle(h.target),
    related: list(h.related, 5).map((r) => {
      const row = record(r, ['key', 'kind', 'title', 'handle'])
      if (row.kind !== 'document') throw new Malformed()
      handle(row.handle)
      text(row.key, 300)
      return text(row.title, 120, true)
    }).filter(Boolean),
  }
}

/** Parse a shared (never preview) `discovery.search` answer. */
const answerOf = (v: unknown): ShellSearchResult => {
  const m = record(v, ['mode', 'partial', 'availability', 'hits', 'k', 'preview'], ['reason'])
  if (m.preview !== false || typeof m.partial !== 'boolean') throw new Malformed()
  if (m.mode !== 'semantic' && m.mode !== 'keyword_fallback') throw new Malformed()
  if (m.reason !== undefined) text(m.reason, 40)
  whole(m.k, 1)
  // Forward-compatible (FAC-487 lane Y): a newer InferOps may send more rows, more fields, owners
  // or sources this build doesn't know. Unknown fields are ignored. A row naming an owner (`origin`)
  // reports one that did not answer, and a row this build can't read may be one too: either only
  // makes the answer partial, so the hits that came back still show.
  let partial = m.partial
  for (const a of list(m.availability, AVAILABILITY_ROWS_MAX)) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Malformed()
    const row = a as Record<string, unknown>
    const known =
      typeof row.source === 'string' &&
      SOURCES.has(row.source) &&
      typeof row.status === 'string' &&
      STATUSES.has(row.status)
    if (row.origin !== undefined || !known) partial = true
  }
  const hits = list(m.hits, 20).map(hitOf).toSorted((a, b) => a.rank - b.rank)
  return { kind: 'answer', hits, keyword: m.mode === 'keyword_fallback', partial }
}

/** Read a bounded discovery result copied into an agent answer; malformed data stays text. */
export const parseDiscoveryAnswer = (raw: string): Extract<ShellSearchResult, { kind: 'answer' }> | null => {
  if (raw.length > 64 * 1024) return null
  try {
    const result = answerOf(JSON.parse(raw))
    return result.kind === 'answer' ? result : null
  } catch {
    return null
  }
}

const errorCode = async (response: Response): Promise<string | null> => {
  try {
    const body = (await response.json()) as { error?: { code?: unknown } } | null
    return typeof body?.error?.code === 'string' ? body.error.code : null
  } catch {
    return null
  }
}

/** One person's shell search in one Space. Build a new one when either changes. */
export const createShellSearch = ({
  origin,
  spaceId,
  here,
  trusted,
  workOrigin,
  fetcher = fetch,
}: ShellSearchOptions): ShellSearch => {
  const lifetime = new AbortController()
  let inFlight: AbortController | null = null
  let disposed = false
  const get = (path: string, params: Record<string, string>, signal: AbortSignal = lifetime.signal) => {
    if (disposed) throw new Error('Discovery session ended')
    const url = new URL(path, origin)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return fetcher(url, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'x-space-id': spaceId },
      signal,
    })
  }
  const allowed = new Set([here, ...trusted].map((o) => new URL(o).origin))

  return {
    async availability() {
      try {
        const response = await get(AVAILABILITY_PATH, {})
        if (!response.ok) return 'error'
        const body = record(await response.json(), ['available'], ['reason'])
        if (typeof body.available !== 'boolean') return 'error'
        return body.available ? 'available' : 'unavailable'
      } catch {
        return 'error'
      }
    },

    async search(query) {
      inFlight?.abort()
      inFlight = null
      const q = query.trim().slice(0, QUERY_MAX)
      if (disposed || !q) return null
      const ctrl = new AbortController()
      inFlight = ctrl
      const moot = () => ctrl.signal.aborted || disposed
      try {
        const response = await get(SEARCH_PATH, { query: q, host: 'inferos', k: String(K) }, ctrl.signal)
        if (moot()) return null
        if (!response.ok) {
          const code = await errorCode(response)
          if (moot()) return null
          if (code === 'DISCOVERY_DISABLED') return { kind: 'disabled' }
          return { kind: 'error', timeout: code === 'SEARCH_TIMEOUT' }
        }
        const body: unknown = await response.json()
        if (moot()) return null
        return answerOf(body)
      } catch {
        return moot() ? null : { kind: 'error', timeout: false }
      } finally {
        if (inFlight === ctrl) inFlight = null
      }
    },

    async preview(target, signal) {
      try {
        const response = await get('/knowledge/discovery-preview', { type: target.type, id: target.id },
          AbortSignal.any([signal, lifetime.signal]))
        if (!response.ok) return null
        const raw = await response.json()
        if (disposed || signal.aborted) return null
        const variant = record(raw, ['kind'], ['label', 'html', 'mimeType', 'base64', 'reason', 'summary'])
        if (variant.kind === 'unavailable') {
          const body = record(raw, ['kind', 'reason'], ['summary'])
          if (body.reason !== 'not_supported' && body.reason !== 'not_published') return null
          if (body.summary === undefined) return { kind: 'summary' }
          const summary = record(body.summary, ['purpose', 'inputs', 'capabilities'])
          const labels = (value: unknown, max: number, length: number) => {
            if (!Array.isArray(value) || value.length > max) throw new Malformed()
            return value.map(item => text(item, length))
          }
          return { kind: 'summary', summary: {
            purpose: text(summary.purpose, 2000, true),
            inputs: labels(summary.inputs, 16, 80),
            capabilities: labels(summary.capabilities, 12, 120),
          } }
        }
        if (variant.kind === 'html') {
          const body = record(raw, ['kind', 'html', 'label'])
          if (body.label !== 'Template preview · example data') return null
          return { kind: 'html', html: text(body.html, 524288) }
        }
        const body = record(raw, ['kind', 'mimeType', 'base64', 'label'])
        if (body.kind !== 'image' || body.label !== 'Published template preview') return null
        const mime = member(body.mimeType, new Set(['image/png', 'image/jpeg']))
        const bytes = text(body.base64, 1398104)
        if (bytes.length < 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(bytes)) return null
        return { kind: 'image', src: `data:${mime};base64,${bytes}` }
      } catch {
        return null
      }
    },

    async open(target) {
      try {
        const opened = await get(OPEN_PATH, { type: target.type, id: target.id })
        if (opened.status === 404 || opened.status === 403) return { kind: 'gone' }
        if (!opened.ok) return { kind: 'error' }
        const answer = (await opened.json()) as Record<string, unknown>
        if (disposed) return { kind: 'error' }
        if (answer?.kind === 'template') {
          const template = record(answer, ['kind', 'source', 'widget', 'title', 'purpose', 'version'], ['page'])
          const widget = text(template.widget, 300)
          if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(widget)) return { kind: 'error' }
          const details: ShellTemplate = {
            kind: 'template',
            source: member(template.source, new Set(['builtin', 'inferwork.widget'])),
            widget,
            title: text(template.title, 120),
            purpose: text(template.purpose, 2000, true),
            version: template.version === null ? null : whole(template.version, 0),
          }
          if (template.page === undefined) return details
          const page = new URL(text(template.page, 2048))
          if (!['http:', 'https:'].includes(page.protocol) || page.username || page.password || !allowed.has(page.origin)) return { kind: 'denied' }
          if (page.pathname !== '/mind/widgets/template' || page.hash || page.searchParams.size !== 3 || page.searchParams.get('type') !== target.type || page.searchParams.get('id') !== target.id || !/^[0-9a-f-]{36}$/i.test(page.searchParams.get('spaceId') ?? '')) return { kind: 'error' }
          return page.origin === new URL(here).origin
            ? { kind: 'route', path: `${page.pathname}${page.search}` }
            : { kind: 'external', href: page.href }

        }
        if (answer?.kind === 'widget') {
          record(answer, ['kind', 'widget'])
          return { kind: 'widget' }
        }
        const address = record(answer, ['kind', 'address', 'destination', 'revision'])
        if (address.kind !== 'address' || !text(address.address, 400).startsWith('inferops://'))
          return { kind: 'error' }
        const workRecord = isWorkRecordAddress(address.address as string)
        if (workRecord && (address.destination !== 'page' || !workOrigin || !allowed.has(workOrigin)))
          return { kind: 'denied' }
        const resolved = await get(workRecord ? WORK_RECORD_RESOLVE_PATH : RESOLVE_PATH, {
          address: address.address as string,
          destination: member(address.destination, new Set(['page', 'gadget', 'blueprint'])),
        })
        if (resolved.status === 404 || resolved.status === 403) return { kind: 'gone' }
        if (!resolved.ok) return { kind: 'error' }
        const body: unknown = await resolved.json()
        if (disposed) return { kind: 'error' }
        if (workRecord) {
          const href = readWorkRecordLink(body, address.address as string)
          if (!href) return { kind: 'error' }
          return href.origin === workOrigin ? { kind: 'external', href: href.href } : { kind: 'denied' }
        }
        const resolution = record(body, ['v', 'descriptor', 'destination', 'href'], ['back'])
        if (resolution.v !== 1) return { kind: 'error' }
        let href: URL
        try {
          href = new URL(text(resolution.href, 2048))
        } catch {
          return { kind: 'denied' }
        }
        if ((href.protocol !== 'https:' && href.protocol !== 'http:') || !allowed.has(href.origin))
          return { kind: 'denied' }
        return href.origin === new URL(here).origin
          ? { kind: 'route', path: `${href.pathname}${href.search}${href.hash}` }
          : { kind: 'external', href: href.href }
      } catch {
        return { kind: 'error' }
      }
    },

    dispose() {
      disposed = true
      lifetime.abort()
      inFlight?.abort()
      inFlight = null
    },
  }
}
