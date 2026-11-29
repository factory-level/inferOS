// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ServerConfigErrorContext } from '../../ServerConfigContext'
import { CustomerSessionBoundary } from './CustomerSessionBoundary'

vi.mock('../../RpcContext', () => ({ useRpcStub: () => ({}) }))

it('offers recovery after configuration failure without mounting authenticated content', async () => {
  const reload = vi.fn<() => void>()
  vi.stubGlobal('location', { href: 'http://localhost/gadget/example#share', reload })
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await React.act(async () => root.render(
      <ServerConfigErrorContext.Provider value={true}>
        <CustomerSessionBoundary><div>Authenticated router</div></CustomerSessionBoundary>
      </ServerConfigErrorContext.Provider>,
    ))
    expect(container.textContent).toContain('Could not load this app')
    expect(container.textContent).not.toContain('Authenticated router')
    const button = container.querySelector('button')
    expect(button?.textContent).toBe('Reload')
    await React.act(async () => button!.click())
    expect(reload).toHaveBeenCalledOnce()
  } finally {
    React.act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
