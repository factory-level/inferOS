/* eslint-disable react/react-in-jsx-scope */

import { Toasty, TooltipProvider } from '@cloudflare/kumo'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import OnboardingWizard from './OnboardingWizard'
import './styles.css'

vi.mock('./features/navigation/CustomerAppSwitcher', () => ({ CustomerAppSwitcher: () => null }))
vi.mock('./ThemeContext', () => ({ useTheme: () => ({ resolvedThemeMode: 'light' }) }))
vi.mock('./AuthContext', () => {
  const suffix = '.example'
  const vendor = (name: string, id: string) => ({
    id,
    description: {
      displayName: name,
      url: 'https://' + id + suffix,
      tagline: 'Run workspace tasks on a schedule',
    },
    supportedResources: [],
  })
  const auth = {
    currentUser: { id: 'test-member', name: 'Test Member' },
    authenticatedApi: {
      listModels: async () => [{ id: 'local', name: 'Local development model', description: 'Test subscription' }],
      getAiConfig: async () => ({ enabled: false }),
      listGatekeeperVendors: async () =>
        Array.from({ length: 12 }, (_, i) => vendor('Customer operations ' + (i + 10), 'service' + i)),
      listAddableGatekeepers: async () => [vendor('Scheduled Tasks', 'scheduler')],
      subscribeConnectedAccounts: () =>
        Object.assign(new Promise<never>(() => {}), { [Symbol.dispose]() {} }),
    },
  }
  return { useAuthenticatedApi: () => auth, useOptionalAuthenticatedApi: () => null }
})

const inView = (element: Element) => {
  const r = element.getBoundingClientRect()
  return r.left >= -1 && r.right <= innerWidth + 1 &&
    element.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
}

const advance = async (button: string, heading: string) => {
  await userEvent.click(page.getByRole('button', { name: button, exact: true }))
  const target = page.getByRole('heading', { name: heading })
  await expect.element(target).toHaveFocus()
  await expect.poll(() => inView(target.element())).toBe(true)
}

it('keeps service labels, keyboard focus and navigation visible with large text', async () => {
  const original = { width: innerWidth, height: innerHeight, font: document.documentElement.style.fontSize }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await page.viewport(320, 640)
    document.documentElement.style.fontSize = '200%'
    flushSync(() => root.render(
      <TooltipProvider><Toasty><OnboardingWizard onComplete={() => {}} /></Toasty></TooltipProvider>,
    ))
    await advance('Next', 'Choose your model')
    await advance('Next', 'Connect your services')
    const all = page.getByRole('button', { name: /Customer operations/ })
    await expect.poll(() => all.elements().length).toBe(12)
    for (const [width, height, scale] of [[320, 640, 200], [393, 851, 100], [1440, 900, 100]]) {
      await page.viewport(width, height)
      document.documentElement.style.fontSize = scale + '%'
      await document.fonts.ready
      const services = all.elements()
      const checklist = page.getByRole('switch', { name: 'Scheduled Tasks' }).element().closest('li')
      if (!checklist) throw new Error('Scheduled Tasks row is missing')
      for (const card of [...services, checklist]) {
        for (const label of card.querySelectorAll('p')) {
          expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1)
        }
      }
      const first = services[0]
      if (!(first instanceof HTMLButtonElement)) throw new Error('Expected a service button')
      first.focus()
      for (const button of services.slice(1)) {
        await userEvent.keyboard('{Tab}')
        await expect.poll(() => document.activeElement === button && inView(button)).toBe(true)
      }
    }
    await advance('Next', "You're all set")
    await advance('Back', 'Connect your services')
  } finally {
    root.unmount()
    host.remove()
    document.documentElement.style.fontSize = original.font
    await page.viewport(original.width, original.height)
  }
}, 25_000)
