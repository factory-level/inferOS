import { Button, Dialog, Tooltip } from '@cloudflare/kumo'
import { SquaresFour, X } from '@phosphor-icons/react'
import { useState, type ReactNode } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { useServerConfig } from '../../ServerConfigContext'
import { useCustomerSpace } from './useCustomerSpace'

export const CustomerAppSwitcher = ({ collapsed = false, vertical = false, fallback = null }: {
  collapsed?: boolean
  vertical?: boolean
  fallback?: ReactNode
}) => {
  const apps = useServerConfig()?.customerApps
  const [open, setOpen] = useState(false)
  const search = useLocation({ select: location => location.searchStr })
  const context = useCustomerSpace(apps?.pod.inferlab, open, search)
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
              <Dialog.Description className="text-sm text-kumo-subtle">{context.navigation ? `${apps.name} · ${context.navigation.spaceName}` : apps.name}</Dialog.Description>
            </div>
          </div>
          <Dialog.Close render={props => <Button {...props} variant="ghost" aria-label="Close"><X size={18} /></Button>} />
        </div>
        {!context.navigation && <p role="status" className="mb-4 text-sm text-kumo-subtle">{context.error ?? 'Checking your Space…'}</p>}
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
