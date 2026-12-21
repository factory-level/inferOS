import { AppWindow } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import type { ShellHit, ShellSearch, ShellPreview } from './shellSearch'

export const DiscoveryReferencePreview = ({ hit, preview }: {
  hit: ShellHit
  preview: ShellSearch['preview'] | undefined
}) => {
  const [value, setValue] = useState<ShellPreview | null>(null)
  const { type, id } = hit.target
  useEffect(() => {
    const controller = new AbortController()
    if (preview) void preview({ type, id }, controller.signal).then(result => {
      if (!controller.signal.aborted) setValue(result)
    })
    return () => controller.abort()
  }, [preview, type, id])
  if (value?.kind === 'summary') return <figure data-reference-summary className="mb-3 rounded-lg border border-kumo-line bg-kumo-tint p-4">
    <div className="mb-3 flex items-center gap-3 text-kumo-subtle">
      <AppWindow size={28} aria-hidden="true" />
      <span className="text-xs">{hit.kind} · {hit.origin}</span>
    </div>
    <p className="mb-2 font-medium text-kumo-default">{hit.title}</p>
    <dl className="mb-3 text-sm text-kumo-subtle">
      <dt className="font-medium">Purpose</dt><dd className="mb-2">{value.summary?.purpose || hit.excerpt || 'Not published'}</dd>
      <dt className="font-medium">Inputs</dt><dd className="mb-2">{value.summary ? value.summary.inputs.join(', ') || 'None required' : 'Not published'}</dd>
      <dt className="font-medium">Capabilities</dt><dd>{value.summary ? value.summary.capabilities.join(', ') || 'None declared' : 'Not published'}</dd>
    </dl>
    <figcaption className="text-xs text-kumo-subtle">Reference summary · no published image</figcaption>
  </figure>
  if (value?.kind === 'html') return <figure className="mb-3">
    <iframe title={`Example preview of ${hit.title}`} sandbox="" referrerPolicy="no-referrer" tabIndex={-1} inert
      className="pointer-events-none h-56 w-full border-0"
      srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer">${value.html}`} />
    <figcaption className="text-xs text-kumo-subtle">Template preview · example data</figcaption>
  </figure>
  return value?.kind === 'image' ? <figure className="mb-3">
    <img src={value.src} alt={`Preview of ${hit.title}`} className="max-h-48 w-full rounded-lg object-contain"
      onError={() => setValue(null)} />
    <figcaption className="text-xs text-kumo-subtle">Published template preview</figcaption>
  </figure> : <div className="mb-3 flex items-center gap-3 rounded-lg bg-kumo-tint p-3 text-kumo-subtle">
    <AppWindow size={32} aria-hidden="true" />
    <span className="text-sm">Preview unavailable</span>
  </div>
}
