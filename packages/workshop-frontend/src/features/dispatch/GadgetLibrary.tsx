import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Hexagon, LockSimple, Plus } from '@phosphor-icons/react'
import type { WorkshopGadget, WorkshopState } from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton } from '../../components/WorkshopControls'
import { GadgetEditorBar } from '../gadget-editor/GadgetEditorBar'
import { describeFailure, workshop } from './host'

export const GadgetLibrary = ({onOpen}: {onOpen: (draft: WorkshopState) => void}) => {
  const [gadgets, setGadgets] = useState<WorkshopGadget[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const live = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    live.current = controller
    void workshop({action: 'list'}, controller.signal)
      .then(items => { if (!controller.signal.aborted) setGadgets(items) })
      .catch(reason => { if (!controller.signal.aborted) setError(describeFailure(reason)) })
    return () => controller.abort()
  }, [])
  const open = async (appId?: string) => {
    if (busy || !live.current) return
    const {signal} = live.current
    setBusy(true)
    setError('')
    try {
      const draft = await workshop(appId ? {action: 'state', appId} : {action: 'create'}, signal)
      if (!signal.aborted) onOpen(draft)
    } catch (reason) {
      if (signal.aborted) return
      setError(describeFailure(reason))
      setBusy(false)
    }
  }
  return (
    <>
      <GadgetEditorBar>
        <h1 className="flex items-center gap-2 font-semibold"><Hexagon aria-hidden size={22} className="text-kumo-brand" /> Workshop</h1>
        <span className="inline-flex items-center gap-1 text-xs text-kumo-subtle"><LockSimple aria-hidden /> Your Gadgets</span>
      </GadgetEditorBar>
      <div className="min-h-0 flex-1 overflow-auto">
        <main className="mx-auto max-w-3xl space-y-8 px-5 py-12 md:py-20">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">Build a Gadget</h2>
              <p className="mt-2 max-w-sm leading-5 text-kumo-subtle">Start with a conversation. Preview with your own access and choose when to share.</p>
            </div>
            <WorkshopButton tone="primary" data-testid="workshop-create" disabled={busy || !gadgets}
              onClick={() => void open()} className="gap-2 !h-10 !bg-none !bg-kumo-contrast !text-kumo-inverse">
              <Plus aria-hidden size={16} weight="bold" /> New blank Gadget
            </WorkshopButton>
          </div>
          {error && <p role="alert" className="rounded-lg bg-kumo-danger-tint p-4">{error}</p>}
          {!error && !gadgets && <p role="status">Opening your workspace…</p>}
          {gadgets && (
            <section aria-label="Existing Gadgets" className="space-y-3">
              <h3 className="text-sm font-medium">Your Gadgets · {gadgets.length}</h3>
              {!gadgets.length && <p className="border-t border-kumo-line pt-5 text-kumo-subtle">No Gadgets yet.</p>}
              {gadgets.map(gadget => (
                <WorkshopButton key={gadget.appId} className="!h-auto w-full !justify-start gap-3 !p-4"
                  disabled={busy} onClick={() => void open(gadget.appId)}>
                  <Hexagon aria-hidden size={20} />
                  <span className="truncate">{gadget.title}</span>
                  <span className="ml-auto text-xs text-kumo-subtle">Draft {gadget.revision}</span>
                  <ArrowRight aria-hidden />
                </WorkshopButton>
              ))}
            </section>
          )}
        </main>
      </div>
    </>
  )
}
