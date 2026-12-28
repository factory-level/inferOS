// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AdminUnlistedGatekeeper } from '@gadgets/workshop-shared/api'
import { AdminGatekeeperSummary } from './AdminGatekeeperSummary'

const render = (configurable: number, unlisted?: AdminUnlistedGatekeeper[]) => {
  const element = document.createElement('div')
  element.innerHTML = renderToStaticMarkup(
    <AdminGatekeeperSummary configurable={configurable} unlisted={unlisted} />,
  )
  return element
}

describe('Admin gatekeeper inventory', () => {
  it('counts every binding and explains missing controls without offering a toggle', () => {
    const result = render(2, [
      { vendorId: 'sign-in', reason: 'no-resources', disabled: false },
      { vendorId: 'maps', reason: 'unavailable', disabled: true },
    ])
    expect(result.textContent).toContain('4 gatekeepers are bound to this deployment.')
    expect(result.textContent).toContain('2 have settings here.')
    const items = result.querySelectorAll('li')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('sign-in')
    expect(items[0].textContent).toContain('No resource types were returned for your account.')
    expect(items[0].textContent).not.toContain('Disabled')
    expect(items[1].textContent).toContain('maps')
    expect(items[1].textContent).toContain('Could not load service details.')
    expect(items[1].textContent).toContain('Disabled in settings.')
    expect(result.querySelector('button,input,[role="switch"]')).toBeNull()
  })

  it('distinguishes a failed lookup from no bound gatekeepers and escapes the binding name', () => {
    const result = render(0, [
      { vendorId: '<script>example</script>', reason: 'unavailable', disabled: false },
    ])
    expect(result.textContent).toContain('1 gatekeeper is bound to this deployment.')
    expect(result.textContent).toContain('0 have settings here.')
    expect(result.querySelector('li')?.textContent).toContain('<script>example</script>')
    expect(result.querySelector('script')).toBeNull()
    expect(render(0, []).textContent).toBe('No gatekeepers are bound to this deployment.')
  })

  it('includes configurable services exactly once without an empty list', () => {
    const result = render(1, [])
    expect(result.textContent).toBe('1 gatekeeper is bound to this deployment. 1 has settings here.')
    expect(result.querySelector('ul')).toBeNull()
  })

  it('does not claim a total when an older server omits the inventory', () => {
    expect(render(0).textContent).toBe('No configurable gatekeepers were reported.')
    expect(render(3).textContent).toBe('')
  })
})
