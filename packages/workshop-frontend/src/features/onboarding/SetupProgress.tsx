import { Check } from '@phosphor-icons/react'

export const SetupProgress = ({ step, connections }: { step: number; connections: boolean }) => {
  const steps = connections
    ? ['Profile', 'AI model', 'Services and tools', 'Finish']
    : ['Profile', 'AI model', 'Finish']

  return (
    <div className="min-w-0 lg:pb-8">
      <img
        alt=""
        src="/apps/studio.svg"
        width="1000"
        height="480"
        className={`w-full rounded-xl object-cover lg:block lg:rounded-none ${step === 0 ? 'block max-h-44 [@media(max-height:680px)]:max-h-28 lg:max-h-none' : 'hidden'} [@media(max-height:520px)]:hidden`}
      />
      <div className="pt-4 lg:px-8 lg:pt-6">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <h1 className="text-lg font-semibold tracking-tight text-kumo-default sm:text-xl lg:text-2xl">
            Set up your workspace
          </h1>
          <span className="text-sm tabular-nums text-kumo-subtle lg:sr-only" aria-live="polite">
            Step {step + 1} of {steps.length}
          </span>
        </div>
        <ol aria-label="Setup steps" className="mt-3 flex gap-2 lg:mt-5 lg:flex-col lg:gap-3">
          {steps.map((label, index) => (
            <li key={label} aria-current={step === index ? 'step' : undefined}
              className={`flex flex-1 items-center gap-3 text-sm ${index === step ? 'font-semibold text-kumo-default' : 'text-kumo-subtle'}`}>
              <span aria-hidden className={`flex h-1.5 w-full items-center justify-center rounded-full lg:size-7 ${
                index === step ? 'bg-kumo-contrast text-kumo-inverse'
                : index < step ? 'bg-kumo-brand lg:bg-kumo-base lg:text-kumo-default'
                : 'bg-kumo-line lg:bg-kumo-base'
              }`}>
                <span className="hidden text-xs font-medium tabular-nums lg:block">
                  {index < step ? <Check size={15} weight="bold" /> : index + 1}
                </span>
              </span>
              <span className="sr-only lg:not-sr-only">{label}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  )
}
