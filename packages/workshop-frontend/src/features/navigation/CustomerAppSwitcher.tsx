import { Button, Dialog, DropdownMenu, Tooltip } from '@cloudflare/kumo'
import { CaretDown, SquaresFour, X } from '@phosphor-icons/react'
import { useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useServerConfig } from '../../ServerConfigContext'
import { MENU_CONTENT, MENU_ITEM, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import { useActiveSpace, useSpaceHandoff } from './useActiveSpace'

export const CustomerAppSwitcher = ({ collapsed = false, vertical = false, fallback = null }: {
  collapsed?: boolean
  vertical?: boolean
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
    <div className={vertical ? 'flex shrink-0 flex-col items-center gap-1' : 'flex shrink-0 items-center gap-1'}>
      <Link to="/" aria-label="Home" className="flex shrink-0 items-center gap-2 rounded-md p-1 hover:bg-kumo-tint focus-visible:outline focus-visible:outline-2 focus-visible:outline-kumo-ring">
        <img src="/inferlab-animated.svg" width={24} height={24} alt="" />
        {!collapsed && <span className="hidden md:inline">inferlab</span>}
      </Link>
      <SpaceSwitcher context={context} collapsed={collapsed} />
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Tooltip content="Apps" asChild>
      <Dialog.Trigger render={props => (
        <Button {...props} variant="ghost" aria-label="Apps">
          <SquaresFour size={18} />
          {!collapsed && <span className="hidden md:inline">Apps</span>}
        </Button>
      )} />
      </Tooltip>
      <Dialog size="base" className="p-6">
        <div className="mb-6 flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <img src="/inferlab-animated.svg" width={36} height={36} alt="" />
            <div>
              <Dialog.Title className="text-lg font-medium text-kumo-default">Apps</Dialog.Title>
              <Dialog.Description className="text-sm text-kumo-subtle">{spaceHeading(context) ?? apps.name}</Dialog.Description>
            </div>
          </div>
          <Dialog.Close render={props => <Button {...props} variant="ghost" aria-label="Close"><X size={18} /></Button>} />
        </div>
        {!context.navigation && <p role="status" className="mb-4 text-sm text-kumo-subtle">{spaceStatus(context)}</p>}
        <nav aria-label="Customer apps" className="grid gap-2">
          {destinations.map(app => (
            <a key={app.name} href={app.href} className="flex items-center gap-3 rounded-md p-3 text-kumo-default hover:bg-kumo-tint focus-visible:outline focus-visible:outline-2 focus-visible:outline-kumo-ring">
              <img src="/inferlab-animated.svg" width={28} height={28} alt="" />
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
const SpaceSwitcher = ({ context, collapsed }: { context: ReturnType<typeof useActiveSpace>; collapsed: boolean }) => {
  if (!context.store) return null
  const label = context.space ? context.space.spaceName : spaceStatus(context)
  const company = context.companyName && !collapsed &&
    <span className="hidden truncate text-sm text-kumo-subtle md:inline" data-testid="company-name">{`${context.companyName} · `}</span>
  const notice = context.notice && <span role="alert" className="text-xs text-kumo-danger">{context.notice}</span>
  if (context.legacy || context.status !== 'ready' || context.spaces.length === 0) {
    return (
      <span className="flex min-w-0 items-center gap-1 text-sm text-kumo-subtle" data-testid="active-space">
        {company}
        <span className={collapsed ? 'sr-only' : 'truncate'}>{label}</span>
        {context.forThisPage && !collapsed && <span className="text-xs">(for this page)</span>}
        {notice}
      </span>
    )
  }
  const store = context.store
  return (
    <span className="flex min-w-0 items-center gap-1" data-testid="active-space">
      {company}
      <DropdownMenu>
        <DropdownMenu.Trigger render={
          <Button variant="ghost" aria-label={`Space: ${label}`} disabled={context.switching}>
            <span className={collapsed ? 'sr-only' : 'max-w-40 truncate'}>{label}</span>
            <CaretDown size={12} />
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
      {notice}
    </span>
  )
}
