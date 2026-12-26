import { Button, Dialog, DropdownMenu, Tooltip } from '@cloudflare/kumo'
import { CaretDown, SquaresFour, WarningCircle, X } from '@phosphor-icons/react'
import { useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useServerConfig } from '../../ServerConfigContext'
import { MENU_CONTENT, MENU_ITEM, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { useActiveSpace, useSpaceHandoff } from './useActiveSpace'

export const CustomerAppSwitcher = ({ collapsed = false, vertical = false, compact = false, fallback = null }: {
  collapsed?: boolean
  vertical?: boolean
  /** Show the active Space between icon buttons in the narrow app sidebar. */
  compact?: boolean
  fallback?: ReactNode
}) => {
  const apps = useServerConfig()?.customerApps
  const [open, setOpen] = useState(false)
  const context = useActiveSpace()
  useSpaceHandoff(context.store, context.accepted)
  if (!apps) return fallback
  const destinations = [
    { name: 'inferlab', description: 'Knowledge and operations', href: context.navigation?.inferlab ?? (context.error ? apps.pod.inferlab : undefined) },
    { name: 'Work', description: 'Projects and field work', href: context.navigation?.work },
    { name: 'CRM', description: 'Customers and relationships', href: context.navigation?.crm },
  ].filter(app => app.href)
  return (
    <div className={vertical ? 'flex shrink-0 flex-col items-center gap-1' : collapsed ? 'flex shrink-0 items-center gap-1' : 'flex min-w-0 items-center gap-1'}>
      <Link to="/" aria-label="Home" className="flex shrink-0 items-center gap-2 rounded-md p-1 hover:bg-kumo-tint focus-visible:outline focus-visible:outline-2 focus-visible:outline-kumo-ring">
        <img src="/inferlab-animated.svg" width={24} height={24} alt="" className="rounded-md ring-1 ring-kumo-line" />
        {!collapsed && !compact && <span className="hidden md:inline">inferlab</span>}
      </Link>
      <SpaceSwitcher context={context} collapsed={collapsed} compact={compact} />
      {!open && context.notice && (
        <div className="fixed inset-x-3 top-16 z-30 mx-auto flex max-w-md items-center gap-2 rounded-xl border border-kumo-line bg-kumo-base px-3 py-2 text-sm text-kumo-default shadow-md">
          <WarningCircle size={20} className="shrink-0 text-kumo-danger" aria-hidden />
          <span role="alert" className="min-w-0 flex-1 [overflow-wrap:anywhere]">{context.notice}</span>
          <Button variant="ghost" aria-label="Dismiss Space notice" onClick={() => context.store?.dismissNotice()}>
            <X size={16} />
          </Button>
        </div>
      )}
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Tooltip content="Apps" asChild>
      <Dialog.Trigger render={props => (
        <Button {...props} variant="ghost" className="shrink-0" aria-label="Apps">
          <SquaresFour size={18} />
          {!collapsed && !compact && <span className="hidden md:inline">Apps</span>}
        </Button>
      )} />
      </Tooltip>
      <Dialog size="base" className="flex max-h-[calc(100dvh-4rem)] flex-col p-6 [@media(max-height:420px)]:p-3">
        <div className="mb-6 flex shrink-0 items-start justify-between gap-4 [@media(max-height:420px)]:mb-2">
          <div className="flex items-center gap-3">
            <img src="/inferlab-animated.svg" width={36} height={36} alt="" className="rounded-lg ring-1 ring-kumo-line" />
            <div>
              <Dialog.Title className="text-lg font-medium text-kumo-default">Apps</Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">{spaceHeading(context) ?? apps.name}</Dialog.Description>
            </div>
          </div>
          <Dialog.Close render={props => <Button {...props} variant="ghost" aria-label="Close"><X size={18} /></Button>} />
        </div>
        {context.notice && (
          <p role="alert" className="mb-3 flex items-center gap-2 rounded-lg bg-kumo-tint p-3 text-sm text-kumo-default">
            <WarningCircle size={20} className="shrink-0 text-kumo-danger" aria-hidden />
            {context.notice}
          </p>
        )}
        {!context.navigation && spaceStatus(context) !== context.notice && <p role="status" className="mb-4 text-sm text-kumo-subtle">{spaceStatus(context)}</p>}
        <nav aria-label="Customer apps" className="grid min-h-0 gap-2 overflow-y-auto [@media(max-height:420px)]:gap-0">
          {destinations.map(app => (
            <a key={app.name} href={app.href} className="flex items-center gap-3 rounded-md p-3 text-kumo-default [@media(max-height:420px)]:py-1 hover:bg-kumo-tint focus-visible:outline focus-visible:outline-2 focus-visible:outline-kumo-ring">
              <img
                src={app.name === 'Work' ? '/apps/work.svg' : app.name === 'CRM' ? '/apps/crm.svg' : '/inferlab-animated.svg'}
                width={40}
                height={40}
                alt=""
                className="shrink-0 rounded-xl ring-1 ring-kumo-line"
              />
              <span className="grid gap-1"><span className="font-medium">{app.name}</span><span className="text-sm text-kumo-subtle">{app.description}</span></span>
            </a>
          ))}
        </nav>
      </Dialog>
    </Dialog.Root>
    </div>
  )
}

/** "<company> · <Space name>", or the company alone while no Space is shown. */
const spaceHeading = (context: ReturnType<typeof useActiveSpace>): string | undefined =>
  context.companyName && context.space ? `${context.companyName} · ${context.space.spaceName}`
    : context.space?.spaceName ?? context.companyName

const spaceStatus = (context: ReturnType<typeof useActiveSpace>): string =>
  context.error ?? (context.status === 'loading' ? 'Checking your Space…'
    : context.legacy ? 'Choose a Space in inferlab.' : 'Choose a Space.')

/**
 * The Space this page works in, and a menu to change it: InferOps keeps the choice, and the page
 * shows a Space only once InferOps has accepted it. In legacy mode the Space is this page's own
 * `?space=`, labelled so, with nothing to switch.
 */
const SpaceSwitcher = ({ context, collapsed, compact }: { context: ReturnType<typeof useActiveSpace>; collapsed: boolean; compact: boolean }) => {
  if (!context.store) return null
  const label = context.space ? context.space.spaceName : spaceStatus(context)
  const company = context.companyName && !collapsed && !compact &&
    <span className="hidden truncate text-sm text-kumo-subtle md:inline" data-testid="company-name">{`${context.companyName} · `}</span>
  if (context.legacy || context.status !== 'ready' || context.spaces.length === 0) {
    return (
      <span
        className={`flex min-w-0 items-center gap-1 text-sm text-kumo-subtle ${context.forThisPage && !compact ? 'flex-wrap justify-center' : ''}`}
        data-testid="active-space"
      >
        {company}
        <span className={collapsed ? 'sr-only' : 'truncate'}>{label}</span>
        {context.forThisPage && !collapsed && <span className="text-xs">(for this page)</span>}
      </span>
    )
  }
  const store = context.store
  return (
    <span className={collapsed ? 'flex shrink-0 items-center' : 'flex min-w-0 items-center gap-1'} data-testid="active-space">
      {company}
      <DropdownMenu>
        <DropdownMenu.Trigger render={
          <Button
            variant="ghost"
            className={collapsed ? 'h-9 w-9 shrink-0 px-0' : compact ? 'min-w-0 max-w-full shrink gap-0.5 px-1 text-sm' : 'min-w-0 max-w-full shrink'}
            aria-label={`Space: ${label}`}
            disabled={context.switching}
          >
            <span title={spaceHeading(context)} className={collapsed ? 'sr-only' : 'line-clamp-2 max-w-40 text-left leading-4 whitespace-normal [overflow-wrap:anywhere]'}>{label}</span>
            <CaretDown size={collapsed ? 16 : 12} className="shrink-0" />
          </Button>
        } />
        <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
          <DropdownMenu.RadioGroup value={context.space?.spaceId ?? ''}
            onValueChange={(spaceId: string) => { if (spaceId !== context.space?.spaceId) void store.switchTo(spaceId) }}>
            {context.spaces.map(space => (
              <DropdownMenu.RadioItem key={space.spaceId} value={space.spaceId} closeOnClick className={MENU_ITEM}>
                {space.spaceName}
                <DropdownMenu.RadioItemIndicator />
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu>
    </span>
  )
}
