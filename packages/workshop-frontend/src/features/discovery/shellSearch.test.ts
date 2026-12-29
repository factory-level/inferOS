import { describe, expect, it } from 'vitest'
import { parseDiscoveryAnswer, createShellSearch, type ShellSearchOptions } from './shellSearch'

const INFERLAB = 'http://localhost:3400'
const HERE = 'http://localhost:9187'
const WORK = 'http://localhost:5400'
const SPACE = '00000000-0000-4000-8000-00000000c100'
const ENTRY = '00000000-0000-4000-8000-000000000001'

const hit = (over: Record<string, unknown> = {}) => ({
  key: `discovery.entry:${ENTRY}`,
  kind: 'app',
  source: 'discovery.entry',
  origin: 'inferos',
  title: 'Site handover checklist',
  excerpt: 'Review outstanding checks before the crew leaves.',
  reasons: ['title'],
  rank: 1,
  target: { type: 'discovery_entry', id: ENTRY, revision: 2 },
  related: [],
  ...over,
})
const answer = (over: Record<string, unknown> = {}) => ({
  mode: 'keyword_fallback',
  reason: 'not_configured',
  partial: false,
  availability: [{ source: 'discovery.entry', status: 'keyword_only', reason: 'not_configured' }],
  hits: [hit()],
  k: 10,
  preview: false,
  ...over,
})

type Call = { url: URL; init: RequestInit }
/** A fake InferOps: `routes` maps a path to its answer; each call is recorded. */
const owner = (routes: Record<string, (url: URL) => Response | Promise<Response>>) => {
  const calls: Call[] = []
  const fetcher = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    calls.push({ url, init })
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    const route = routes[url.pathname]
    if (!route) throw new Error(`unexpected ${url.pathname}`)
    return route(url)
  }) as typeof fetch
  return { calls, fetcher }
}
const options = (fetcher: typeof fetch): ShellSearchOptions => ({
  origin: INFERLAB,
  spaceId: SPACE,
  here: HERE,
  trusted: [INFERLAB, WORK],
  fetcher,
})

describe('shell search transport', () => {
  it('opens published Work template pages only on a trusted origin with the same target', async () => {
    const target = {type: 'widget_definition' as const, id: 'inferwork.widget:work/site'}
    const page = `${INFERLAB}/mind/widgets/template?${new URLSearchParams({...target, spaceId: SPACE})}`
    let next = page
    const fake = owner({'/knowledge/discovery-open': () => Response.json({kind: 'template', source: 'inferwork.widget', widget: 'work/site', title: 'Site', purpose: 'Inspect a site.', version: 1, page: next})})
    const search = createShellSearch(options(fake.fetcher))
    expect(await search.open(target)).toEqual({kind: 'external', href: page})
    next = page.replace(INFERLAB, 'https://untrusted.invalid')
    expect(await search.open(target)).toEqual({kind: 'denied'})
    next = page.replace('/mind/widgets/template', '/settings')
    expect(await search.open(target)).toEqual({kind: 'error'})
    next = page + '&id=other'
    expect(await search.open(target)).toEqual({kind: 'error'})
    search.dispose()
  })

  it('accepts bounded template metadata but refuses executable fields', async () => {
    const template = { kind: 'template', source: 'builtin', widget: 'project/board',
      title: 'Board', purpose: 'Review progress.', version: null }
    let opened: unknown = template
    const fake = owner({ '/knowledge/discovery-open': () => Response.json(opened) })
    const search = createShellSearch(options(fake.fetcher))
    const target = { type: 'widget' as const, id: 'project/board' }
    expect(await search.open(target)).toEqual(template)
    opened = { ...template, action: 'execute' }
    expect(await search.open(target)).toEqual({ kind: 'error' })
    expect(fake.calls.every(c => c.url.pathname === '/knowledge/discovery-open')).toBe(true)
    search.dispose()
  })
  it("searches the person's active Space with their own session, as InferOS, every kind", async () => {
    const fake = owner({ '/knowledge/discovery-search': () => Response.json(answer()) })
    const search = createShellSearch(options(fake.fetcher))
    await search.search('  handover ')
    const [{ url, init }] = fake.calls
    expect(url.origin).toBe(INFERLAB)
    expect(Object.fromEntries(url.searchParams)).toEqual({ query: 'handover', host: 'inferos', k: '10' })
    expect(init.credentials).toBe('include')
    expect(new Headers(init.headers).get('x-space-id')).toBe(SPACE)
    // Nothing that would widen scope: no owner, preview, branch or tenant.
    expect(url.searchParams.has('preview')).toBe(false)
  })

  it('labels keyword fallback and partial answers, keeping server rank and Work hits', async () => {
    const work = hit({
      key: 'discovery.entry:w', kind: 'form', origin: 'inferwork', title: 'Record a visit', rank: 2,
      target: { type: 'discovery_entry', id: '00000000-0000-4000-8000-000000000002', revision: 1 },
      related: [{ key: 'document:p', kind: 'document', title: 'Handover procedure',
        handle: { type: 'document', id: 'p', revision: null } }],
    })
    const fake = owner({
      '/knowledge/discovery-search': () => Response.json(answer({ partial: true, hits: [work, hit()] })),
    })
    const result = await createShellSearch(options(fake.fetcher)).search('visit')
    expect(result).toMatchObject({ kind: 'answer', keyword: true, partial: true })
    if (result?.kind !== 'answer') throw new Error('no answer')
    expect(result.hits.map((h) => [h.rank, h.title, h.kind, h.origin])).toEqual([
      [1, 'Site handover checklist', 'app', 'inferos'],
      [2, 'Record a visit', 'form', 'inferwork'],
    ])
    expect(result.hits[1]!.related).toEqual(['Handover procedure'])
  })

  it('is never an empty success when the owner fails, refuses, times out or answers malformed', async () => {
    const cases: [string, () => Response][] = [
      ['unavailable', () => new Response('boom', { status: 502 })],
      ['denied', () => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })],
      ['timeout', () => Response.json({ error: { code: 'SEARCH_TIMEOUT' } }, { status: 503 })],
      ['malformed', () => Response.json(answer({ hits: [hit({ kind: 'secret' })] }))],
      ['preview', () => Response.json(answer({ preview: true }))],
      ['extra field', () => Response.json({ ...answer(), owner: 'x' })],
    ]
    for (const [name, route] of cases) {
      const fake = owner({ '/knowledge/discovery-search': route })
      const result = await createShellSearch(options(fake.fetcher)).search('x')
      expect.soft(result, name).toEqual({ kind: 'error', timeout: name === 'timeout' })
    }
  })

  it('reports a Space with discovery switched off as disabled, not as no results', async () => {
    const fake = owner({
      '/knowledge/discovery-search': () =>
        Response.json({ error: { code: 'DISCOVERY_DISABLED' } }, { status: 403 }),
    })
    expect(await createShellSearch(options(fake.fetcher)).search('x')).toEqual({ kind: 'disabled' })
  })

  it('lets only the latest query answer, and answers nothing once disposed', async () => {
    const release: (() => void)[] = []
    const fake = owner({
      '/knowledge/discovery-search': (url) =>
        new Promise<Response>((resolve) =>
          release.push(() => resolve(Response.json(answer({ hits: [hit({ title: url.searchParams.get('query') })] })))),
        ),
    })
    const search = createShellSearch(options(fake.fetcher))
    const first = search.search('first')
    const second = search.search('second')
    expect(fake.calls[0]!.init.signal!.aborted).toBe(true)
    release.forEach((r) => r())
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ kind: 'answer', hits: [{ title: 'second' }] })

    const third = search.search('third')
    search.dispose()
    expect(fake.calls[2]!.init.signal!.aborted).toBe(true)
    release[2]!()
    expect(await third).toBeNull()
    expect(await search.search('later')).toBeNull()
    expect(fake.calls).toHaveLength(3)
  })
})

describe('shell search with an owner that did not answer (FAC-487 finding 10)', () => {
  it('keeps the answering owner and reads the named missing one as partial', async () => {
    const availability = [
      { source: 'discovery.entry', status: 'keyword_only', reason: 'not_configured' },
      { source: 'discovery.entry', status: 'unavailable', reason: 'timeout', origin: 'inferos' },
      { source: 'knowledge.document', status: 'keyword_only', reason: 'not_configured' },
      { source: 'widget.registry', status: 'keyword_only', reason: 'not_configured' },
      { source: 'widget.definition', status: 'keyword_only', reason: 'not_configured' },
      { source: 'knowledge.mention', status: 'keyword_only' },
    ]
    const fake = owner({
      '/knowledge/discovery-search': () => Response.json(answer({ partial: true, availability })),
    })
    const result = await createShellSearch(options(fake.fetcher)).search('handover')
    expect(result).toMatchObject({ kind: 'answer', partial: true })
  })

  it('reads availability it does not know as a generic partial, never as a broken answer', async () => {
    // A newer InferOps may name owners, sources or fields this build has never seen.
    const rows = [
      { source: 'discovery.entry', status: 'keyword_only', reason: 'not_configured', detail: 'x' },
      { source: 'discovery.entry', status: 'unavailable', reason: 'timeout', origin: 'elsewhere' },
      { source: 'discovery.entry', status: 'keyword_only', origin: 'inferos' },
      { source: 'discovery.entry', status: 'degraded', origin: { owner: 'future' } },
      { source: 'discovery.future', status: 'semantic' },
      ...Array.from({ length: 8 }, () => ({ source: 'discovery.entry', status: 'unavailable', origin: 'next' })),
    ]
    const read = async (availability: unknown, partial = false) => {
      const fake = owner({
        '/knowledge/discovery-search': () => Response.json(answer({ partial, availability })),
      })
      return createShellSearch(options(fake.fetcher)).search('handover')
    }
    for (const availability of [rows, [rows[1]], [rows[3]], [rows[4]]])
      expect(await read(availability)).toMatchObject({ kind: 'answer', partial: true })
    expect(await read([rows[0]])).toMatchObject({ kind: 'answer', partial: false })
    for (const availability of [{}, ['row'], [null]])
      expect(await read(availability, true)).toEqual({ kind: 'error', timeout: false })
  })
})

describe('shell search availability', () => {
  it('hides search where the probe says it would not serve, and keeps it on a failed probe', async () => {
    const answers: [() => Response, string][] = [
      [() => Response.json({ available: true }), 'available'],
      [() => Response.json({ available: false, reason: 'disabled' }), 'unavailable'],
      [() => Response.json({ available: false, reason: 'service_identity' }), 'unavailable'],
      [() => new Response('down', { status: 502 }), 'error'],
      [() => Response.json({ available: 'yes' }), 'error'],
    ]
    for (const [route, expected] of answers) {
      const fake = owner({ '/knowledge/discovery-availability': route })
      expect(await createShellSearch(options(fake.fetcher)).availability()).toBe(expected)
      expect(new Headers(fake.calls[0]!.init.headers).get('x-space-id')).toBe(SPACE)
    }
  })
})

const resolved = (href: string) => () =>
  Response.json({ v: 1, descriptor: { kind: 'inferos/gadget' }, destination: 'gadget', href })
const address = (destination: string) => () =>
  Response.json({ kind: 'address', address: 'inferops://acme.electrical/inferos/gadget/x.1', destination, revision: 2 })
const target = { type: 'discovery_entry' as const, id: ENTRY }
/** What a page hit opens when the resolver answers `href`. */
const openAt = async (href: string) => {
  const fake = owner({ '/knowledge/discovery-open': address('page'), '/resources/resolve': resolved(href) })
  return createShellSearch(options(fake.fetcher)).open(target)
}

describe('opening a shell search hit', () => {

  it('asks the owner again, then the resolver, and opens a native link inside InferOS', async () => {
    const fake = owner({
      '/knowledge/discovery-open': address('gadget'),
      '/resources/resolve': resolved(`${HERE}/open/gadget?ref=inferops%3A%2F%2Facme.electrical%2Finferos%2Fgadget%2Fx.1`),
    })
    const opening = await createShellSearch(options(fake.fetcher)).open(target)
    expect(opening).toEqual({
      kind: 'route',
      path: '/open/gadget?ref=inferops%3A%2F%2Facme.electrical%2Finferos%2Fgadget%2Fx.1',
    })
    expect(fake.calls.map((c) => c.url.pathname + c.url.search)).toEqual([
      `/knowledge/discovery-open?type=discovery_entry&id=${ENTRY}`,
      '/resources/resolve?address=inferops%3A%2F%2Facme.electrical%2Finferos%2Fgadget%2Fx.1&destination=gadget',
    ])
  })

  it('hands off to a trusted origin and refuses any other', async () => {
    expect(await openAt(`${WORK}/visits/new?ref=x`)).toEqual({ kind: 'external', href: `${WORK}/visits/new?ref=x` })
    expect(await openAt('https://evil.example/visits')).toEqual({ kind: 'denied' })
    expect(await openAt('javascript:alert(1)')).toEqual({ kind: 'denied' })
    expect(await openAt(`${WORK}.evil.example/x`)).toEqual({ kind: 'denied' })
  })

  it('treats withdrawn, revoked and hidden results alike, and failures as retryable', async () => {
    const gone = owner({ '/knowledge/discovery-open': () => new Response(null, { status: 404 }) })
    expect(await createShellSearch(options(gone.fetcher)).open(target)).toEqual({ kind: 'gone' })
    const revoked = owner({
      '/knowledge/discovery-open': address('gadget'),
      '/resources/resolve': () => new Response(null, { status: 403 }),
    })
    expect(await createShellSearch(options(revoked.fetcher)).open(target)).toEqual({ kind: 'gone' })
    const broken = owner({ '/knowledge/discovery-open': () => new Response('x', { status: 500 }) })
    expect(await createShellSearch(options(broken.fetcher)).open(target)).toEqual({ kind: 'error' })
  })

  it('names a built-in widget without inventing a place to open it', async () => {
    const fake = owner({
      '/knowledge/discovery-open': () => Response.json({ kind: 'widget', widget: 'knowledge/handbook' }),
    })
    expect(await createShellSearch(options(fake.fetcher)).open({ type: 'widget', id: 'knowledge/handbook' }))
      .toEqual({ kind: 'widget' })
  })
})


describe('chat discovery results', () => {
  it('keeps opaque references and fallback status, never a URL or executable action', () => {
    expect(parseDiscoveryAnswer(JSON.stringify(answer()))).toMatchObject({
      kind: 'answer', keyword: true, hits: [{ target: { type: 'discovery_entry', id: ENTRY } }],
    })
    for (const extra of [{ url: 'https://example.test' }, { action: { tool: 'run' } }, { approval: 'approved' }]) {
      expect(parseDiscoveryAnswer(JSON.stringify(answer({ hits: [hit(extra)] })))).toBeNull()
    }
    expect(parseDiscoveryAnswer(JSON.stringify(answer({ preview: true })))).toBeNull()
    expect(parseDiscoveryAnswer('{"hits":')).toBeNull()
    expect(parseDiscoveryAnswer(' '.repeat(65537))).toBeNull()
  })
})

 describe('authorized template previews', () => {
  it('uses the current session and rejects unsafe image content', async () => {
    let mimeType = 'image/png'
    const fake = owner({ '/knowledge/discovery-preview': () => Response.json({
      kind: 'image', mimeType, base64: 'aGVsbG8=', label: 'Published template preview',
    }) })
    const search = createShellSearch(options(fake.fetcher))
    const target = { type: 'widget_definition' as const, id: 'inferos.blueprint:test' }
    expect(await search.preview(target, new AbortController().signal)).toEqual({kind: 'image', src: 'data:image/png;base64,aGVsbG8='})
    expect(fake.calls[0].init.credentials).toBe('include')
    expect(new Headers(fake.calls[0].init.headers).get('x-space-id')).toBe(SPACE)
    expect(Object.fromEntries(fake.calls[0].url.searchParams)).toEqual(target)
    mimeType = 'image/svg+xml'
    expect(await search.preview(target, new AbortController().signal)).toBeNull()
    search.dispose()
    expect(await search.preview(target, new AbortController().signal)).toBeNull()
  })
  it('accepts bounded example markup and rejects mixed or oversized responses', async () => {
    let body: unknown = { kind: 'html', html: '<div inert>Example</div>', label: 'Template preview · example data' }
    const fake = owner({ '/knowledge/discovery-preview': () => Response.json(body) })
    const search = createShellSearch(options(fake.fetcher))
    const target = { type: 'widget' as const, id: 'project/board-summary' }
    expect(await search.preview(target, new AbortController().signal)).toEqual({ kind: 'html', html: '<div inert>Example</div>' })
    body = { kind: 'html', html: 'x'.repeat(524289), label: 'Template preview · example data' }
    expect(await search.preview(target, new AbortController().signal)).toBeNull()
    body = { kind: 'html', html: '<div>Example</div>', label: 'Template preview · example data', mimeType: 'text/html' }
    expect(await search.preview(target, new AbortController().signal)).toBeNull()
    search.dispose()
  })
  it('permits a summary only for an authorized absent preview, never an outage or malformed response', async () => {
    let body: unknown = { kind: 'unavailable', reason: 'not_published' }
    let status = 200
    const fake = owner({ '/knowledge/discovery-preview': () => Response.json(body, { status }) })
    const search = createShellSearch(options(fake.fetcher))
    const summaryTarget = { type: 'widget' as const, id: 'project/board' }
    for (const reason of ['not_published', 'not_supported']) {
      body = { kind: 'unavailable', reason }
      expect(await search.preview(summaryTarget, new AbortController().signal)).toEqual({ kind: 'summary' })
    }
    for (const value of [
      { kind: 'unavailable', reason: 'source_unavailable' },
      { kind: 'unavailable', reason: 'not_published', html: '<script>private()</script>' },
      { kind: 'unavailable', reason: 'unknown' },
    ]) {
      body = value
      expect(await search.preview(summaryTarget, new AbortController().signal)).toBeNull()
    }
    const summary = { purpose: 'Inspect a site', inputs: ['Location'], capabilities: ['Read a location'] }
    body = { kind: 'unavailable', reason: 'not_published', summary }
    expect(await search.preview(summaryTarget, new AbortController().signal)).toEqual({ kind: 'summary', summary })
    for (const invalid of [{ ...summary, inputs: ['x'.repeat(81)] }, { ...summary, capabilities: 'execute' }, { ...summary, url: 'https://untrusted.test' }]) {
      body = { kind: 'unavailable', reason: 'not_published', summary: invalid }
      expect(await search.preview(summaryTarget, new AbortController().signal)).toBeNull()
    }
    body = { kind: 'unavailable', reason: 'not_published' }
    status = 403
    expect(await search.preview(summaryTarget, new AbortController().signal)).toBeNull()
    search.dispose()
  })
  it('discards an image arriving after its card is removed', async () => {
    let finish!: (response: Response) => void
    const fake = owner({ '/knowledge/discovery-preview': () => new Promise(resolve => { finish = resolve }) })
    const search = createShellSearch(options(fake.fetcher))
    const controller = new AbortController()
    const pending = search.preview({ type: 'widget', id: 'test' }, controller.signal)
    controller.abort()
    finish(Response.json({ kind: 'image', mimeType: 'image/png', base64: 'aGVsbG8=', label: 'Published template preview' }))
    expect(await pending).toBeNull()
    expect(fake.calls[0].init.signal?.aborted).toBe(true)
  })
})

describe('v2 issue and contact pages', () => {
  for (const kind of ['project/issue', 'contact/contact']) {
    const address = `inferops://acme.electrical/${kind}/${ENTRY}`
    const start = () => Response.json({ kind: 'address', address, destination: 'page', revision: 2 })
    const link = (origin = WORK) => `${origin}/r?${new URLSearchParams({ ref: address })}`
    const ref = { v: 2, tenantId: '00000000-0000-4000-8000-000000000012', kind, id: ENTRY }
    const descriptor = { v: 2, ref, destinations: ['page'], label: 'Test' }
    const result = { v: 2, descriptor, destination: 'page', href: link() }
    const server = (response: () => Response) => owner({
      '/knowledge/discovery-open': start,
      '/resources/resolve/v2': response,
    })
    const open = (value: unknown) => {
      const fake = server(() => Response.json(value))
      return createShellSearch({ ...options(fake.fetcher), workOrigin: WORK }).open(target)
    }
    it(`asks for the exact ${kind} again on every open, with the reader's own Space`, async () => {
      let status = 200
      const fake = server(() => status === 200 ? Response.json(result) : new Response(null, { status }))
      const search = createShellSearch({ ...options(fake.fetcher), workOrigin: WORK })
      expect(await search.open(target)).toEqual({ kind: 'external', href: link() })
      for (status of [403, 404]) expect(await search.open(target)).toEqual({ kind: 'gone' })
      const calls = fake.calls.filter(c => c.url.pathname === '/resources/resolve/v2')
      expect(calls).toHaveLength(3)
      for (const c of calls) {
        expect(c.url.searchParams.get('address')).toBe(address)
        expect(c.url.searchParams.get('destination')).toBe('page')
        expect(c.init.credentials).toBe('include')
        expect(new Headers(c.init.headers).get('x-space-id')).toBe(SPACE)
      }
    })
    it(`rejects a mismatched ${kind} page, version, record or route`, async () => {
      for (const over of [
        { v: 1 }, { v: 3 }, { descriptor: { ...descriptor, v: 1 } },
        { descriptor: { ...descriptor, ref: { ...ref, v: 1 } } },
        { descriptor: { ...descriptor, ref: { ...ref, id: SPACE } } },
        { descriptor: { ...descriptor, ref: { ...ref, kind: 'project/project' } } },
        { descriptor: { ...descriptor, destinations: [] } }, { destination: 'embed' },
        { href: link() + '&extra=yes' }, { href: link() + '#fragment' }, { href: link().replace('/r?', '/embed?') },
        { href: link().replace('acme.', 'elsewhere.') }, { href: link().replace('//', '//name@') },
      ]) expect(await open({ ...result, ...over })).toEqual({ kind: 'error' })
      for (const origin of [INFERLAB, HERE, 'https://other.example.test'])
        expect(await open({ ...result, href: link(origin) })).toEqual({ kind: 'denied' })
      const fake = server(() => Response.json(result))
      expect(await createShellSearch(options(fake.fetcher)).open(target)).toEqual({ kind: 'denied' })
      expect(fake.calls).toHaveLength(1)
    })
    // InferOS ships before InferOps serves v2 (inferops#3244): refused, and never asked of version 1.
    it(`an InferOps without the v2 resolver can't open ${kind}`, async () => {
      const fake = server(() => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }))
      expect(await createShellSearch({ ...options(fake.fetcher), workOrigin: WORK }).open(target)).toEqual({ kind: 'gone' })
      expect(fake.calls.map(c => c.url.pathname)).toEqual(['/knowledge/discovery-open', '/resources/resolve/v2'])
    })
  }
  it('every older kind stays on the version 1 resolver', async () => {
    for (const [kind, destination] of [
      ['project/project', 'page'], ['project/location', 'page'], ['crm/customer', 'page'],
      ['knowledge/page', 'page'], ['inferwork/target', 'page'],
      ['inferos/gadget', 'gadget'], ['inferos/blueprint', 'blueprint'],
    ]) {
      const address = `inferops://acme.electrical/${kind}/${ENTRY}`
      const href = `${WORK}/r?${new URLSearchParams({ ref: address })}`
      const fake = owner({
        '/knowledge/discovery-open': () => Response.json({ kind: 'address', address, destination, revision: 2 }),
        '/resources/resolve': () => Response.json({ v: 1, descriptor: {}, destination, href }),
      })
      expect(await createShellSearch({ ...options(fake.fetcher), workOrigin: WORK }).open(target)).toEqual({ kind: 'external', href })
      expect(fake.calls.map(c => c.url.pathname)).toEqual(['/knowledge/discovery-open', '/resources/resolve'])
    }
  })
})
