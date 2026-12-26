import { useEffect, useRef, useState } from 'react'
import { ArrowUp, CheckCircle, ChatText, LockSimple, WarningCircle } from '@phosphor-icons/react'
import type { AuthorTurn, WorkshopState } from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton, WorkshopInputArea } from '../../components/WorkshopControls'
import { isImeComposing } from '../../keyboardEvent'

const errors: Record<NonNullable<AuthorTurn['problem']>, string> = {
  INVALID_DEFINITION: 'This draft failed validation. Describe the change again using public labels and read-only data.',
  UNSUPPORTED: 'That request is outside this renderer’s capabilities. Ask for a route, timing or presentation change.',
  MODEL_UNAVAILABLE: 'The model could not finish this draft. No new version was created.',
  INTERRUPTED: 'This generation was discarded.',
  UNCHANGED: 'The model returned the same design. Try describing the change more specifically.',
}

type Props = {
  draft: WorkshopState
  busy: boolean
  sending: boolean
  onSend: (prompt: string) => Promise<boolean>
  onDiscard: () => void
}

export const AuthorConversation = ({draft, busy, sending, onSend, onDiscard}: Props) => {
  const [text, setText] = useState('')
  const timeline = useRef<HTMLDivElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const blocked = busy || draft.status === 'generating'
  const { definition } = draft
  useEffect(() => {
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight
  }, [draft.revision, sending])
  return (
    <section aria-label="Private author conversation" className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-kumo-line px-5">
        <h2 className="inline-flex items-center gap-2 font-medium">
          <ChatText aria-hidden size={17} /> Conversation
        </h2>
        <span className="inline-flex items-center gap-1 text-xs text-kumo-subtle">
          <LockSimple aria-hidden /> Private
        </span>
      </div>
      <div ref={timeline} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5" role="log" aria-label="Draft history">
        {!draft.turns.length && !sending && (
          <div className="pt-3">
            <h3 className="text-lg font-semibold tracking-tight">What should this Gadget do?</h3>
            <p className="mt-2 leading-relaxed text-kumo-subtle">
              Describe the task, what someone should enter and what they need to see.
              You can refine the layout after your first preview.
            </p>
          </div>
        )}
        {draft.turns.map(turn => (
          <article key={turn.revision} className="space-y-3">
            <p className="ml-4 rounded-2xl rounded-tr-md bg-kumo-bubble-user px-4 py-3 leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
              {turn.prompt}
            </p>
            <div className="space-y-1.5 leading-5">
              <p className="flex items-center gap-1.5 text-xs font-medium text-kumo-subtle">
                {turn.status === 'valid' && <CheckCircle aria-hidden className="text-kumo-success" size={15} weight="fill" />}
                {turn.status === 'invalid' && <WarningCircle aria-hidden className="text-kumo-danger" size={15} />}
                Draft {turn.revision} · {turn.status === 'valid' ? 'Validated' : turn.status === 'invalid' ? 'Needs revision' : 'Generating'}
              </p>
              {turn.problem && <p className="rounded-md bg-kumo-danger-tint p-3">{errors[turn.problem]}</p>}
              {turn.revision === draft.revision && definition && (
                <>
                  <strong className="block font-medium">{definition.title}</strong>
                  <p>{definition.purpose}</p>
                  <p className="text-xs text-kumo-subtle">
                    {definition.layout.margin === 'inline' ? 'Inline timing' :
                      definition.layout.margin === 'badge-above' ? 'Timing badge above map' : 'Timing badge below map'}
                    {' · '}{definition.layout.detour === 'highlight' ? 'Highlighted detour' : 'Standard detour'}
                    {' · '}{definition.layout.mapHeight} map
                  </p>
                </>
              )}
            </div>
          </article>
        ))}
        {sending && <p role="status" className="font-medium">Generating and validating your draft…</p>}
        {draft.status === 'generating' && !sending && (
          <div className="space-y-3">
            <p>A generation was started. Reload to check its status or discard it before sending another turn.</p>
            <WorkshopButton disabled={busy} onClick={onDiscard}>Discard generation</WorkshopButton>
          </div>
        )}
      </div>
      <form ref={form} className="space-y-2 border-t border-kumo-line p-4" onSubmit={async event => {
        event.preventDefault()
        if (blocked || !text.trim()) return
        if (await onSend(text.trim())) setText('')
      }}>
        <label className="flex flex-col gap-2 text-xs font-medium">
          {draft.revision ? 'Describe your next change' : 'Describe your Gadget'}
          <WorkshopInputArea
            aria-label={draft.revision ? 'Describe your next change' : 'Describe your Gadget'}
            autoFocus autoComplete="off" data-testid="workshop-prompt" minRows={3} maxRows={8} autoResize
            placeholder={draft.revision ? 'What would you like to change?' : 'Write a request in your own words…'}
            value={text} onValueChange={setText} disabled={blocked} maxLength={2400}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
                event.preventDefault()
                form.current?.requestSubmit()
              }
            }}
            className="w-full !p-3 !text-base !leading-6 sm:!text-sm"
          />
        </label>
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-kumo-subtle">Shift + Enter for a new line</p>
          <WorkshopButton tone="primary" type="submit" data-testid="workshop-send"
            className="gap-1.5 !bg-none !bg-kumo-contrast !text-kumo-inverse" disabled={blocked || !text.trim()}>
            {draft.revision ? 'Update' : 'Create'} <ArrowUp aria-hidden weight="bold" />
          </WorkshopButton>
        </div>
      </form>
    </section>
  )
}
