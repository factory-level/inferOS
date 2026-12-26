import { CheckCircle, LockSimple, ShareNetwork } from '@phosphor-icons/react'
import type { WorkshopState } from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton } from '../../components/WorkshopControls'
import type { PreviewController } from './usePreview'
import { ReleaseReceipt, type Choice } from './ReleaseReceipt'

const capabilities = {
  'location.resolve': 'Resolve an address or saved pin',
  'visit.read': 'Read the scheduled visit',
  'roads.read': 'Check current road access',
  'route.compute': 'Compute the fastest open route',
  'map.tile': 'Display the labelled basemap',
}

export const ReleasePanel = ({draft, preview, busy, onPublish, onChoice}: {
  draft: WorkshopState
  preview: PreviewController
  busy: boolean
  onPublish: () => void
  onChoice: Choice
}) => {
  const {definition, release} = draft
  const hasTrip = preview.result.status === 'ready'
  const ready = preview.result.status === 'ready' && preview.result.map === 'ready'
  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h2 className="inline-flex items-center gap-2 font-semibold">
          <ShareNetwork aria-hidden size={18} /> Publication &amp; discovery
        </h2>
        <p className="break-all text-xs text-kumo-subtle">Audience · authorized Space members · {draft.spaceId}</p>
      </div>
      {definition && draft.publishedRevision !== draft.revision && (
        <section aria-label="Review requested access" className="space-y-3">
          <h3 className="text-sm font-medium">Requested reads</h3>
          <ul className="space-y-2">
            {definition.reads.map(read => {
              const checked = read === 'map.tile' ? ready : hasTrip
              return (
                <li key={read} className="flex items-start gap-2">
                  {checked ? <CheckCircle className="mt-0.5 shrink-0 text-kumo-success" weight="fill" size={15} aria-label="Verified" />
                    : <LockSimple className="mt-0.5 shrink-0 text-kumo-subtle" size={15} aria-label="Unverified" />}
                  <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-2">
                    <span>{capabilities[read]}</span>
                    <code className="text-xs text-kumo-subtle">{read}</code>
                  </div>
                </li>
              )
            })}
          </ul>
          <p className="text-xs leading-5 text-kumo-subtle">
            {ready ? 'All reads verified in this preview.' : 'Preview the current draft and load its map before publishing.'}
            {' '}The widget cannot edit records, access contacts or send messages.
          </p>
          <WorkshopButton tone="primary" data-testid="workshop-publish" disabled={busy || !ready} onClick={onPublish}
            className="!bg-none !bg-kumo-contrast !text-kumo-inverse">
            Publish app and widget
          </WorkshopButton>
          <p className="text-xs leading-5 text-kumo-subtle">
            Publishing creates a fixed version. Discovery is off until you enable it below.
          </p>
        </section>
      )}
      {release && <ReleaseReceipt key={release.sequence} release={release} busy={busy} onChoice={onChoice} />}
    </div>
  )
}
