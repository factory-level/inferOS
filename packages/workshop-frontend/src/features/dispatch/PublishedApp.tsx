import { useEffect, useState } from 'react'
import { Hexagon } from '@phosphor-icons/react'
import { widgetReference, type AppRef, type WidgetDefinition, type WidgetRef } from '@gadgets/workshop-shared/dispatch'
import { GadgetEditorBar } from '../gadget-editor/GadgetEditorBar'
import { WorkshopSurface, useWorkshopChanges } from './WorkshopSurface'
import { describeFailure, workshop, WorkshopFailure, type WorkshopHost } from './host'
import { usePreview } from './usePreview'
import { RoutePreview } from './RoutePreview'

type PublishedProps = WorkshopHost & {
  reference: WidgetRef | AppRef
  /** A citation host must resolve its own reference again before the reader may reopen it. */
  onReleaseChange?: () => void
}
type Content = {title: string; child: {ref: WidgetRef; definition: WidgetDefinition} | null}

const currentRelease = async (reference: WidgetRef | AppRef, signal: AbortSignal): Promise<Content> => {
  const {appId, version, appDigest} = reference
  const app = {appId, version, appDigest}
  let ref: WidgetRef
  let title: string | undefined
  if ('widgetId' in reference) {
    ref = widgetReference(reference)
  } else {
    const overview = await workshop({action: 'openApp', ref: app}, signal)
    if (overview.appId !== appId || overview.version !== version || overview.appDigest !== appDigest) {
      throw new WorkshopFailure('STALE')
    }
    title = overview.title
    if (!overview.widget) return {title, child: null}
    ref = widgetReference(overview.widget)
    if (ref.appId !== appId || ref.version !== version || ref.appDigest !== appDigest) throw new WorkshopFailure('STALE')
  }
  const current = await workshop({action: 'open', ref}, signal)
  if (Object.entries(ref).some(([key, value]) => current[key as keyof WidgetRef] !== value) ||
    (title !== undefined && current.definition.appTitle !== title)) throw new WorkshopFailure('STALE')
  return {title: current.definition.appTitle, child: {ref, definition: current.definition}}
}

const Reader = ({reference, onReleaseChange, ...host}: PublishedProps) => {
  const [content, setContent] = useState<Content | null>(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const preview = usePreview()
  useWorkshopChanges(({source, resourceId}) => {
    const childId = 'widgetId' in reference ? reference.widgetId : content?.child?.ref.widgetId
    if (source !== 'release' || (resourceId && childId && resourceId !== childId)) return
    preview.clear()
    setContent(null)
    if (onReleaseChange) onReleaseChange()
    else setRefresh(value => value + 1)
  })
  useEffect(() => {
    const controller = new AbortController()
    void currentRelease(reference, controller.signal).then(current => {
      if (controller.signal.aborted) return
      setError('')
      setContent(current)
    }).catch(reason => {
      if (!controller.signal.aborted) setError(describeFailure(reason))
    })
    return () => controller.abort()
  }, [reference, refresh])
  if (error) return <p className="m-auto p-6" role="alert">{error}</p>
  if (!content) return <p className="m-auto p-6" role="status">Checking the published version…</p>
  const {child} = content
  return (
    <>
      <GadgetEditorBar>
        <h1 className="flex min-w-0 items-center gap-2 font-semibold">
          <Hexagon aria-hidden className="shrink-0 text-kumo-brand" size={22} />
          <span className="truncate">{content.title}</span>
        </h1>
        <span className="shrink-0 text-xs text-kumo-subtle">Published · v{reference.version}</span>
      </GadgetEditorBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <main className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6 md:px-8" data-testid="workshop-view"
          data-app-id={reference.appId} data-revision={reference.version} data-app-digest={reference.appDigest}
          data-widget-id={child?.ref.widgetId} data-digest={child?.ref.digest}>
          {child ? (
            <RoutePreview {...host} definition={child.definition} source={{action: 'run', ref: child.ref}} preview={preview} />
          ) : <p role="status">There are no widgets available to you in this version.</p>}
          <p className="break-all text-xs text-kumo-subtle">App SHA-256 · {reference.appDigest}</p>
          {child && <p className="break-all text-xs text-kumo-subtle">Widget SHA-256 · {child.ref.digest}</p>}
        </main>
      </div>
    </>
  )
}

export const PublishedApp = (props: PublishedProps) => (
  <WorkshopSurface>
    <Reader key={JSON.stringify(props.reference)} {...props} />
  </WorkshopSurface>
)
