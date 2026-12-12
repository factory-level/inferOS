// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('ships the accessible seven-strand InferLab mark as the default Workshop favicon', () => {
  const parser = new DOMParser()
  const html = readFileSync(join(import.meta.dirname, '../index.html'), 'utf8')
  const link = parser.parseFromString(html, 'text/html').querySelector('link[rel~="icon"]')
  expect(link?.getAttribute('href')).toBe('/favicon.svg')
  expect(link?.getAttribute('type')).toBe('image/svg+xml')

  const source = readFileSync(join(import.meta.dirname, '../public/favicon.svg'), 'utf8')
  const icon = parser.parseFromString(source, 'image/svg+xml').documentElement
  expect(icon.localName).toBe('svg')
  expect(icon.getAttribute('role')).toBe('img')
  expect(icon.getAttribute('aria-label')).toBe('InferLab')
  expect(icon.getAttribute('viewBox')).toBe('0 0 100 100')
  expect(icon.querySelector('rect')?.getAttribute('fill')).toBe('#030208')
  expect(Array.from(icon.querySelectorAll('path'), path => path.getAttribute('stroke'))).toEqual([
    '#60a5fa', '#e879f9', '#a78bfa', '#22d3ee', '#f472b6', '#3b82f6', '#93c5fd',
  ])
})
