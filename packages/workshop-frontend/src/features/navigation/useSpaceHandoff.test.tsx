// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
// FAC-438: once InferOps accepts a visit's `?space=` hand-off, the URL loses the hint and nothing
// else. Run through a real router, whose own navigation would parse the query and write it back
// (repeated keys as one JSON array).
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  RouterProvider, createMemoryHistory, createRootRoute, createRouter, useLocation,
} from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActiveSpaceStore } from './activeSpaceStore'
import { useSpaceHandoff } from './useActiveSpace'

const DRONE = '00000000-0000-4000-8000-00000000c200'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('useSpaceHandoff', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('drops only the hint from the URL: repeated keys, their order and the fragment stay as they were', async () => {
    const store = {
      offer: vi.fn<(search: string, occurrence: string) => void>(),
      acknowledge: vi.fn<(occurrence: string) => void>(),
    } as unknown as ActiveSpaceStore
    const Page = () => {
      const occurrence = useLocation().state?.__TSR_key ?? ''
      useSpaceHandoff(store, new Map([[occurrence, DRONE]]))
      return null
    }
    const history = createMemoryHistory({
      initialEntries: [`/?filter=a&space=${DRONE}&filter=b&tab=files#details`],
    })
    // The entry's own state, which dropping the hint must keep.
    history.replace(history.location.href, { ...history.location.state, sentinel: 'kept' } as never)
    const seen: string[] = []
    history.subscribe(({ location, action }) => seen.push(`${action.type} ${location.href}`))
    const router = createRouter({ routeTree: createRootRoute({ component: Page }), history })
    await act(async () => root.render(<RouterProvider router={router} />))
    await act(async () => { await router.load() })
    expect(store.acknowledge).toHaveBeenCalled()
    expect(history.location.search).toBe('?filter=a&filter=b&tab=files')
    expect(history.location.hash).toBe('#details')
    expect(seen).toEqual([`REPLACE /?filter=a&filter=b&tab=files#details`])
    expect((history.location.state as { sentinel?: string }).sentinel).toBe('kept')
  })
})
