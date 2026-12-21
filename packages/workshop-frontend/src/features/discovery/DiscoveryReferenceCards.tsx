import { Button } from '@cloudflare/kumo'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { DiscoveryReferencePreview } from './DiscoveryReferencePreview'
import { DiscoveryTemplateDialog } from './DiscoveryTemplateDialog'
import { handOff } from './handOff'
import type { ShellHit, ShellOpening, ShellSearch, ShellSearchResult, ShellTemplate } from './shellSearch'
import { useShellSearch } from './useShellSearch'

type Answer = Extract<ShellSearchResult, { kind: 'answer' }>

const ReferenceList = ({ answer, openHit, preview }: {
  answer: Answer
  preview: ShellSearch['preview'] | undefined
  openHit: (hit: ShellHit) => Promise<ShellOpening>
}) => {
  const router = useRouter()
  const live = useRef(false)
  const pending = useRef(false)
  const [opening, setOpening] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [template, setTemplate] = useState<ShellTemplate | null>(null)
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  const open = async (hit: ShellHit) => {
    if (pending.current) return
    pending.current = true
    setOpening(hit.key)
    setFailure(null)
    try {
      const result = await openHit(hit)
      if (!live.current) return
      if (result.kind === 'route') router.history.push(result.path)
      else if (result.kind === 'external') handOff(result.href)
      else if (result.kind === 'template') setTemplate(result)
      else setFailure({ key: hit.key, message:
        result.kind === 'gone' ? 'This reference is no longer available.' :
        result.kind === 'widget' ? 'This widget has no opening destination yet.' :
        result.kind === 'denied' ? 'This destination is not trusted by this deployment.' :
        'The reference could not be opened. Try again.',
      })
    } finally {
      if (live.current) { pending.current = false; setOpening(null) }
    }
  }
  return <div className="space-y-3" aria-label="Discovered references">
    {template && <DiscoveryTemplateDialog template={template} onClose={() => setTemplate(null)} />}
    {answer.keyword && <p className="text-sm text-kumo-subtle">Matched by keywords</p>}
    {answer.partial && <p className="text-sm text-kumo-subtle">Some sources could not answer.</p>}
    {answer.hits.map(hit => <section key={hit.key} aria-label={hit.title}
      className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base p-4 [&:has([data-reference-summary])>[data-reference-copy]]:hidden">
      <DiscoveryReferencePreview key={hit.target.type + hit.target.id} hit={hit} preview={preview} />
      <p data-reference-copy className="text-xs text-kumo-subtle">{hit.origin} · {hit.kind}</p>
      <h3 data-reference-copy className="font-medium text-kumo-default">{hit.title}</h3>
      <p data-reference-copy className="mb-3 text-sm text-kumo-subtle">{hit.excerpt}</p>
      <Button disabled={opening !== null} loading={opening === hit.key} onClick={() => void open(hit)}>
        {hit.kind === 'widget_definition' || hit.kind === 'widget' ? 'Open template' : 'Open'}
      </Button>
      {failure?.key === hit.key && <p role="alert" className="mt-2 text-sm text-kumo-danger">{failure.message}</p>}
    </section>)}
    {!answer.hits.length && <p className="text-sm text-kumo-subtle">No matching references.</p>}
  </div>
}

/** Discovery metadata is display-only; opening uses the viewer's current Space and resolver. */
export const DiscoveryReferenceCards = ({ answer }: { answer: Answer }) => {
  const { scope, openHit, preview } = useShellSearch(true, '')
  if (!scope) return <p className="text-sm text-kumo-subtle">Connect to a Space to open these references.</p>
  return <ReferenceList key={scope} answer={answer} openHit={openHit} preview={preview} />
}
