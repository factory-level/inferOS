import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Badge } from '@cloudflare/kumo'
import { ArrowRight, CheckCircle, Clock, MapPin, Path, WarningCircle } from '@phosphor-icons/react'
import type { Point, SavedPin, WidgetDefinition } from '@gadgets/workshop-shared/dispatch'
import { WorkshopButton, WorkshopInput } from '../../components/WorkshopControls'
import { auditTimestamp, workshop, type WorkshopHost } from './host'
import type { PreviewController, PreviewSource } from './usePreview'
import { useWorkshopChanges } from './WorkshopSurface'

type Selection = SavedPin | { label: string; point: Point }
const matchesPin = (choice: Selection | null, item: SavedPin) =>
  !!choice && 'id' in choice && choice.id === item.id && choice.revision === item.revision &&
  choice.point[0] === item.point[0] && choice.point[1] === item.point[1]

const marginText = (minutes: number) => {
  if (minutes === 0) return 'On time'
  const amount = Math.abs(minutes)
  return `${amount} ${amount === 1 ? 'minute' : 'minutes'} ${minutes > 0 ? 'early' : 'late'}`
}

type Props = WorkshopHost & {
  definition: WidgetDefinition
  source: PreviewSource
  preview: PreviewController
}

export const RoutePreview = ({definition, source, preview, formatTime, RouteMap}: Props) => {
  const [address, setAddress] = useState('')
  const [pin, setPin] = useState<Selection | null>(null)
  const [pinEpoch, setPinEpoch] = useState(0)
  const [lostPin, setLostPin] = useState(false)
  const [checkingPins, setCheckingPins] = useState(false)
  const pinGroup = useRef<HTMLDivElement>(null)
  const pinNotice = useRef<HTMLParagraphElement>(null)
  const focusedPin = useRef<HTMLButtonElement | null>(null)
  const [departure, setDeparture] = useState('')
  const [pins, setPins] = useState<SavedPin[] | null>(null)
  const { result, show, setMapState, clear } = preview
  const appId = source.action === 'preview' ? source.appId : undefined
  const ref = source.action === 'run' ? source.ref : undefined
  useWorkshopChanges(event => {
    if (event.source !== 'location') return
    const selected = pinGroup.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
    focusedPin.current = selected && document.activeElement === selected ? selected : null
    setCheckingPins(true)
    setPinEpoch(n => n + 1)
  })
  const acceptPins = useEffectEvent((next: SavedPin[]) => {
    setCheckingPins(false)
    setPins(next)
    if (pin && 'id' in pin && !next.some(item => matchesPin(pin, item))) {
      clear()
      setPin(null)
      setLostPin(true)
    }
  })
  useEffect(() => {
    const controller = new AbortController()
    const action = ref ? {action: 'readPins' as const, ref} : {action: 'pins' as const, appId: appId!}
    void workshop(action, controller.signal).then(data => {
      if (!controller.signal.aborted) acceptPins(data)
    }).catch(() => {
      if (!controller.signal.aborted) acceptPins([])
    })
    return () => controller.abort()
  }, [appId, ref, pinEpoch])

  // Keep the same button focused during an update. Reveal only a lost selection
  // when the user is still on that button and it remains in view.
  useEffect(() => {
    const button = focusedPin.current
    if (!lostPin || !button || !document.hasFocus() || document.activeElement !== button) return
    const box = button.getBoundingClientRect()
    if (!button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) return
    pinNotice.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  }, [lostPin])

  const changePin = (selection: Selection) => {
    clear()
    setLostPin(false)
    setPin(selection)
    setAddress('')
  }
  const trip = result.status === 'ready' && (!pin || !('id' in pin) || !checkingPins) ? result.data : null
  const { layout } = definition
  const margin = trip && (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-kumo-subtle">{layout.marginLabel}</span>
      {layout.margin === 'inline' ? (
        <strong className="font-semibold tabular-nums">{marginText(trip.marginMinutes)}</strong>
      ) : (
        <span data-testid="workshop-badge">
          <Badge variant={trip.marginMinutes < 0 ? 'warning' : 'success'} className="!px-3 !py-1 !text-sm tabular-nums">
            {marginText(trip.marginMinutes)}
          </Badge>
        </span>
      )}
    </div>
  )

  return (
    <section aria-label={definition.title} className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-balance">{definition.title}</h2>
        <p className="mt-1 max-w-prose text-sm leading-5 text-kumo-subtle">{definition.purpose}</p>
      </div>
      <form
        className="space-y-3 rounded-xl border border-kumo-line bg-kumo-elevated p-4"
        onSubmit={event => {
          event.preventDefault()
          if ((!address.trim() && !pin) || !departure || result.status === 'loading') return
          if (pin && 'id' in pin) {
            if (checkingPins || !pins?.some(item => matchesPin(pin, item))) return
            const { id, revision, point } = pin
            void show(source, { savedPin: { id, revision, point }, departure })
          } else {
            void show(source, pin ? { point: pin.point, departure } : { address: address.trim(), departure })
          }
        }}
      >
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex min-w-0 grow basis-48 flex-col gap-1.5 text-xs font-medium">
            Street address
            <WorkshopInput
              data-testid="workshop-address" aria-label="Street address" type="text" autoComplete="off" maxLength={180}
              value={address} placeholder="Street, city and region" required={!pin}
              className="!h-10 min-w-0 !text-base sm:!text-sm"
              onChange={event => {
                clear()
                setPin(null)
                setLostPin(false)
                setAddress(event.target.value)
              }}
            />
          </label>
          <label className="flex max-w-full grow basis-32 flex-col gap-1.5 text-xs font-medium">
            Departure tomorrow
            <WorkshopInput
              data-testid="workshop-departure" aria-label="Departure tomorrow" type="time" required step={60}
              value={departure} className="!h-10 !text-base sm:!text-sm"
              onChange={event => {
                clear()
                setDeparture(event.target.value)
              }}
            />
          </label>
          <WorkshopButton
            type="submit" data-testid="workshop-preview"
            className="!h-10 gap-2 !bg-kumo-contrast !text-kumo-inverse"
            disabled={result.status === 'loading' || !departure || (!pin && !address.trim()) ||
              !!(pin && 'id' in pin && checkingPins)}
          >
            {source.action === 'preview' ? 'Preview route' : 'Find route'} <ArrowRight aria-hidden />
          </WorkshopButton>
        </div>
        <div ref={pinGroup} className="flex flex-wrap items-center gap-2" role="group" aria-label="Saved pins">
          <span className="text-xs text-kumo-subtle">Or choose a saved pin</span>
          {pins === null ? <span role="status" className="text-xs">Loading…</span>
            : !pins.length ? <span className="text-xs">No pins available</span>
              : pins.map(item => (
                <WorkshopButton key={item.id} type="button" data-testid="workshop-pin"
                  aria-pressed={matchesPin(pin, item)}
                  className="gap-1.5 !h-9 aria-pressed:!bg-kumo-contrast aria-pressed:!text-kumo-inverse"
                  aria-disabled={checkingPins} onClick={() => { if (!checkingPins) changePin(item) }}>
                  {matchesPin(pin, item)
                    ? <CheckCircle aria-hidden size={15} weight="fill" />
                    : <MapPin aria-hidden size={15} weight="fill" />} {checkingPins ? 'Checking…' : item.label}
                </WorkshopButton>
              ))}
        </div>
        {pin && (!('id' in pin) || !checkingPins) && <p className="text-xs" role="status">Using {pin.label} as the destination.</p>}
        {lostPin && <p ref={pinNotice} className="text-xs" role="status">The saved pin could not be verified. Choose a current pin or enter a street address.</p>}
      </form>

      {result.status === 'loading' && <p role="status">Checking the Location, appointment and open roads…</p>}
      {result.status === 'pending' && (
        <p role="status" data-testid="workshop-route-pending">
          {result.reason === 'silent' ? 'Live route checks paused.' : 'The route or appointment changed.'}{' '}
          Waiting for a verified update. You can check the route again now.
        </p>
      )}
      {result.status === 'error' && (
        <p role="alert" className="flex items-center gap-2 rounded-lg bg-kumo-danger-tint p-3 text-sm">
          <WarningCircle aria-hidden size={18} /> {result.message}
        </p>
      )}
      {trip && (
        <div data-testid="workshop-route" data-road-revision={trip.roadRevision}
          data-visit-revision={trip.visitRevision} className="space-y-3">
          <div role="status" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <p className="mb-1 flex items-center gap-1.5 text-xs text-kumo-subtle">
                <Path aria-hidden size={16} /> {layout.routeLabel}
              </p>
              <h3 className="text-base font-semibold">{trip.name} · {trip.durationMinutes} min</h3>
              <p className="text-xs text-kumo-subtle">{trip.originName} to {trip.locationName}</p>
            </div>
            <dl className="flex flex-wrap gap-x-5 gap-y-2">
              {[
                ['Departure', trip.departure], ['Arrival', trip.arrival], ['Appointment', trip.appointment],
              ].map(([label, timestamp]) => (
                <div key={label}>
                  <dt className="text-xs text-kumo-subtle">{label}</dt>
                  <dd className="mt-0.5 text-lg font-semibold tabular-nums">
                    <time dateTime={timestamp}>{formatTime(timestamp, trip.zone)}</time>
                  </dd>
                </div>
              ))}
            </dl>
            {layout.margin === 'inline' && margin}
          </div>
          {layout.margin === 'badge-above' && margin}
          <RouteMap
            preview={trip}
            layout={layout}
            onState={setMapState}
            onPin={point => {
              changePin({label: 'a dropped pin', point})
              if (departure) void show(source, {departure, point})
            }}
          />
          {layout.margin === 'badge-below' && margin}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-kumo-subtle">
            <span className="inline-flex items-center gap-1"><Clock aria-hidden /> {trip.zone}</span>
            <span>Roads v{trip.roadRevision}</span>
            <span>Visit v{trip.visitRevision}</span>
            <span>Checked <time dateTime={trip.readAt}>{auditTimestamp(trip.readAt)}</time></span>
          </div>
        </div>
      )}
    </section>
  )
}
