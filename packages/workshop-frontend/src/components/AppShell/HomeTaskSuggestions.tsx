import { useState } from 'react'
import { Button } from '@cloudflare/kumo'
import {
  AppWindow,
  ChartLineUp,
  FileText,
  Lightning,
  Presentation,
  type Icon,
} from '@phosphor-icons/react'

// A few example work tasks shown under the Home composer, so a new user immediately sees the kind
// of thing they can ask for. Picking one drops a starter prompt into the composer (it does not
// auto-send) so the user can tweak it before running.
type TaskSuggestion = {
  id: string
  label: string
  description: string
  prompt: string
  icon: Icon
}

// Formats are advertised by example rather than by a row of "Start with Docs" buttons, so the
// first move isn't "pick a file type". The formats themselves are in the composer's `+` menu.
const SUGGESTIONS: TaskSuggestion[] = [
  {
    id: 'one-on-one',
    label: 'Write a 1:1 pre-read',
    description: 'Capture progress and a question for your next meeting.',
    icon: FileText,
    prompt:
      'Create a document to prepare for my next 1:1 with a direct report: a current snapshot, a coaching frame, things to inspect, carryover items from last time, and one clear ask.',
  },
  {
    id: 'team-meeting',
    label: 'Build a team meeting deck',
    description: 'Turn progress, risks and decisions into slides.',
    icon: Presentation,
    prompt:
      'Create a slide deck for my next team meeting: where things stand, what shipped, risks and blockers, and the decisions I need from the room. Ask me what the team is working on first.',
  },
  {
    id: 'insights',
    label: 'Find insights in my data',
    description: 'Find trends in a spreadsheet or CSV.',
    icon: ChartLineUp,
    prompt:
      'Turn a dataset I will share (a spreadsheet, CSV, or pasted table) into a narrative analysis: key trends, anomalies, the "so what", and concrete recommendations.',
  },
  {
    id: 'workflow',
    label: 'Automate a workflow',
    description: 'Plan what happens when an email arrives.',
    icon: Lightning,
    prompt:
      'Create an agent workflow that runs automatically when a new email arrives: read the message, decide what to do, and take action or draft a reply. Ask me which inbox to watch and what it should handle.',
  },
  {
    id: 'app',
    label: 'Build a quick tool',
    description: 'Make a calculator or interactive dashboard.',
    icon: AppWindow,
    prompt:
      'Build a small interactive tool I can use right here — a calculator, dashboard, or explorer. Ask me what it should do, then create it.',
  },
]

// One row, shared by every suggestion so the list reads as one kind of offer.
function SuggestionRow({
  icon,
  label,
  description,
  onClick,
}: {
  icon: React.ReactNode
  label: string
  description: string
  onClick: () => void
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="press group flex h-full w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 text-left transition-colors hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-kumo-ring @2xl/home:flex-col @2xl/home:items-start @2xl/home:p-4"
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-kumo-tint text-kumo-default transition-colors group-hover:text-kumo-brand">
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-pretty text-sm font-semibold tracking-tight text-kumo-default">
            {label}
          </span>
          <span className="mt-1 block text-pretty text-sm leading-5 text-kumo-subtle">
            {description}
          </span>
        </span>
      </button>
    </li>
  )
}

// How many of the suggestions above to show at once. The list is longer than the page should be:
// four rows is inspiration, seven is a menu to read. Which three appear is chosen per visit, so the
// ones below the fold still get seen -- and so Home doesn't look like it only does one thing.
const VISIBLE_SUGGESTIONS = 3

function pickSuggestions(): TaskSuggestion[] {
  let shuffled = [...SUGGESTIONS]
  for (let i = shuffled.length - 1; i > 0; i--) {
    let j = Math.floor(Math.random() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

export default function HomeTaskSuggestions({
  onPick,
}: {
  onPick: (prompt: string) => void
}) {
  const [order] = useState(pickSuggestions)
  const [start, setStart] = useState(0)
  const visible = [...order, ...order].slice(start, start + VISIBLE_SUGGESTIONS)

  return (
    <section aria-label="Example tasks" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold tracking-tight text-kumo-default">
          Start with an idea
        </h2>
        <Button
          variant="secondary"
          aria-controls="example-tasks"
          onClick={() => setStart((index) => (index + VISIBLE_SUGGESTIONS) % order.length)}
        >
          More ideas
        </Button>
      </div>
      <ul id="example-tasks" aria-live="polite" className="grid min-w-0 gap-3 @2xl/home:grid-cols-3">
        {visible.map((suggestion) => (
          <SuggestionRow
            key={suggestion.id}
            icon={<suggestion.icon size={22} weight="duotone" />}
            label={suggestion.label}
            description={suggestion.description}
            onClick={() => onPick(suggestion.prompt)}
          />
        ))}
      </ul>
    </section>
  )
}
