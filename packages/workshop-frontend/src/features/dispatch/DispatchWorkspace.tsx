import { useEffect, useRef, useState } from 'react'
import { Badge } from '@cloudflare/kumo'
import { ArrowLeft, Hexagon, SquaresFour } from '@phosphor-icons/react'
import {
  widgetReference, type WorkshopCommand, type WorkshopState,
} from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton } from '../../components/WorkshopControls'
import { GadgetEditorBar } from '../gadget-editor/GadgetEditorBar'
import { GadgetEditorPanes } from '../gadget-editor/GadgetEditorPanes'
import { PaneTab } from '../gadget-editor/PaneTab'
import { AuthorConversation } from './AuthorConversation'
import { describeFailure, workshop, WorkshopFailure, type WorkshopHost } from './host'
import { ReleasePanel } from './ReleasePanel'
import { RoutePreview } from './RoutePreview'
import { usePreview } from './usePreview'
import { useWorkshopChanges } from './WorkshopSurface'

type Edit = Extract<WorkshopCommand, {action: 'author' | 'discard' | 'publish' | 'select' | 'withdraw'}>
type View = 'Chat' | 'Preview' | 'Discovery'

export const DispatchWorkspace = ({initial, onClose, ...host}: WorkshopHost & {
  initial: WorkshopState
  onClose: () => void
}) => {
  const [draft, setDraft] = useState(initial)
  const [working, setWorking] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [view, setView] = useState<View>(draft.definition ? 'Preview' : 'Chat')
  const outlet = useRef<HTMLDivElement>(null)
  const discovery = useRef<HTMLDivElement>(null)
  const inFlight = useRef<AbortController | null>(null)
  const preview = usePreview()
  const {appId, revision, commitId, release} = draft
  const busy = working !== null
  const sending = working === 'author'
  useEffect(() => () => inFlight.current?.abort(), [])

  const navigate = (next: View) => {
    setView(next)
    if (next === 'Chat') return
    requestAnimationFrame(() => {
      const panel = next === 'Preview' ? outlet.current : discovery.current
      panel?.focus({preventScroll: true})
      if (outlet.current) outlet.current.scrollTop = next === 'Preview' ? 0 : discovery.current?.offsetTop ?? 0
    })
  }

  const update = async (command: Edit | {action: 'state'; appId: string}) => {
    if (inFlight.current) return false
    const controller = new AbortController()
    inFlight.current = controller
    setWorking(command.action)
    setError('')
    const last = preview.lastInput()
    if (command.action === 'author') preview.clear()
    try {
      const next = await workshop(command, controller.signal)
      if (controller.signal.aborted) return false
      setDraft(next)
      if (next.revision !== revision && command.action !== 'author') preview.clear()
      if (command.action === 'author' && next.definition) {
        navigate('Preview')
        if (last) void preview.show({action: 'preview', appId, revision: next.revision}, last)
      } else if (command.action === 'publish') navigate('Discovery')
      return true
    } catch (reason) {
      if (controller.signal.aborted) return false
      if (reason instanceof WorkshopFailure && reason.code === 'FORBIDDEN') {
        onClose()
      } else {
        setError(describeFailure(reason))
      }
      return false
    } finally {
      if (!controller.signal.aborted) {
        inFlight.current = null
        setWorking(null)
      }
    }
  }

  useWorkshopChanges(({source, resourceId}) => {
    if (source === 'release' && (!resourceId || resourceId === draft.widgetId)) void update({action: 'state', appId})
  })

  const draftState = sending ? 'generating' : draft.status
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="workshop-draft"
      data-state={draftState} data-revision={revision} data-app-id={appId}>
      <GadgetEditorBar>
        <div className="flex min-w-0 items-center gap-2">
          <WorkshopButton disabled={busy} onClick={onClose} aria-label="Back to Gadgets" className="gap-1">
            <ArrowLeft aria-hidden /><span className="hidden sm:inline">Gadgets</span>
          </WorkshopButton>
          <Hexagon aria-hidden size={20} weight="bold" className="shrink-0 text-kumo-brand" />
          <h1 className="truncate font-medium">{draft.title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="hidden sm:inline">
            <Badge variant="secondary">
              {release && revision === draft.publishedRevision ? `Published v${release.version}` : 'Private draft'}
            </Badge>
          </span>
          <WorkshopButton onClick={() => navigate('Discovery')} className="hidden md:flex">
            Manage discovery
          </WorkshopButton>
        </div>
      </GadgetEditorBar>
      <nav aria-label="Gadget views" className="flex h-12 shrink-0 items-center justify-evenly border-b border-kumo-line md:hidden">
        {(['Chat', 'Preview', 'Discovery'] as const).map(label => (
          <PaneTab key={label} active={view === label} label={label} onClick={() => navigate(label)} />
        ))}
      </nav>
      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 bg-kumo-danger-tint px-5 py-2">
          <p>{error}</p>
          <WorkshopButton disabled={busy} onClick={() => void update({action: 'state', appId})}>Reload latest</WorkshopButton>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <GadgetEditorPanes
          chatWidth="clamp(19rem, 35%, 27rem)" expanded mobileChat={view === 'Chat'}
          divider={<div className="w-px shrink-0 bg-kumo-line max-md:hidden" />}
          chat={<AuthorConversation
            draft={draft} busy={busy} sending={sending}
            onSend={prompt => update({action: 'author', appId, revision, prompt})}
            onDiscard={() => void update({action: 'discard', appId, revision})}
          />}
        >
          <div className="hidden h-12 shrink-0 items-center justify-between border-b border-kumo-line px-5 md:flex">
            <div className="flex items-center gap-2 font-medium">
              <SquaresFour aria-hidden size={17} />
              Gadget preview
              {revision > 0 && <span className="text-xs text-kumo-subtle">· Draft {revision}</span>}
            </div>
            <div className="flex items-center rounded-lg border border-kumo-line p-0.5">
              <PaneTab label="Preview" active={view !== 'Discovery'} onClick={() => navigate('Preview')} />
              <PaneTab label="Discovery" active={view === 'Discovery'} onClick={() => navigate('Discovery')} />
            </div>
          </div>
          <div ref={outlet} tabIndex={-1} className="relative min-h-0 flex-1 overflow-y-auto bg-kumo-elevated focus:outline-none">
            <div className="mx-auto w-full max-w-4xl space-y-5 p-4 sm:p-6">
              <div className="rounded-2xl border border-kumo-line bg-kumo-base p-4 shadow-sm sm:p-6">
                {sending && <p className="py-10 text-center" role="status">Building the next draft…</p>}
                {draft.definition ? (
                  <div hidden={sending}>
                    <RoutePreview {...host} definition={draft.definition} source={{action: 'preview', appId, revision}} preview={preview} />
                  </div>
                ) : !sending && (
                  <div className="mx-auto flex min-h-52 max-w-sm flex-col items-center justify-center gap-2 py-10 text-center">
                    <Hexagon aria-hidden size={38} className="mb-2 text-kumo-subtle" />
                    <h2 className="text-lg font-semibold">
                      {draft.status === 'blank' ? 'Blank Gadget' : draft.status === 'invalid' ? 'Draft needs revision' : 'Generating draft'}
                    </h2>
                    <p className="leading-5 text-kumo-subtle">
                      {draft.status === 'blank' ? 'Your first request creates a private preview here.'
                        : 'Only a validated draft can be previewed or published.'}
                    </p>
                  </div>
                )}
              </div>
              <div ref={discovery} tabIndex={-1} className="rounded-2xl border border-kumo-line bg-kumo-base p-4 focus:outline-none sm:p-6">
                <ReleasePanel
                  draft={draft} preview={preview} busy={busy}
                  onPublish={() => void update({action: 'publish', appId, revision, commitId})}
                  onChoice={(action, target) => {
                    if (!release) return
                    void update({action, target, ref: widgetReference(release), generation: release[target].generation})
                  }}
                />
              </div>
            </div>
          </div>
        </GadgetEditorPanes>
      </div>
    </div>
  )
}
