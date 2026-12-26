import { CustomerAppSwitcher } from '../../features/navigation/CustomerAppSwitcher'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { List, MagnifyingGlass, X } from '@phosphor-icons/react'
import TopBarNotice from '../../TopBarNotice'
import ReconnectingChip from '../ReconnectingChip'
import { useConnectionLost } from '../../RpcContext'
import Sidebar from './Sidebar'
import CommandPalette from './CommandPalette'
import { OPEN_COMMAND_PALETTE_EVENT } from './commandPaletteBus'

const STORAGE_KEY_COLLAPSED = 'gadgets:sidebar-collapsed'

// Read synchronously for the initial state so the rail doesn't flash open then collapse.
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY_COLLAPSED) === '1'
  } catch {
    return false
  }
}

/**
 * The authenticated, non-fullscreen application chrome: a persistent left rail + a thin top notice
 * strip + the routed content. Replaces the old <Header /> on these routes. Chat and Gadget editor
 * pages are still rendered fullscreen by __root.tsx without this shell.
 *
 * Mobile: below `md` the rail collapses to an overlay drawer triggered by a hamburger button in a
 * minimal top bar. We don't try to gracefully shrink the rail at narrow widths; the overlay model
 * is simpler and matches how the rest of the app handles small screens.
 */
export default function AppShell({ children }: { children: React.ReactNode }) {
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed)
  const [desktop] = useState(() => window.matchMedia?.('(min-width: 48rem)'))
  const [showSidebar, setShowSidebar] = useState(desktop?.matches ?? true)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const drawerRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const connectionLost = useConnectionLost()

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev
      try { localStorage.setItem(STORAGE_KEY_COLLAPSED, next ? '1' : '0') } catch {}
      return next
    })
  }, [])

  useEffect(() => {
    if (!desktop) return
    const sync = () => {
      setShowSidebar(desktop.matches)
      if (desktop.matches) setMobileOpen(false)
    }
    desktop.addEventListener('change', sync)
    sync()
    return () => desktop.removeEventListener('change', sync)
  }, [desktop])

  // Close mobile drawer when escape is pressed.
  useEffect(() => {
    if (!mobileOpen) return
    const previousFocus = menuButtonRef.current
    drawerRef.current?.focus()
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileOpen(false)
        return
      }
      if (e.key !== 'Tab' || !drawerRef.current) return
      const focusable = [...drawerRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )]
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (e.shiftKey && (document.activeElement === first || document.activeElement === drawerRef.current)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handler)
    return () => {
      document.removeEventListener('keydown', handler)
      if (!desktop?.matches) window.setTimeout(() => previousFocus?.focus({ preventScroll: true }), 0)
    }
  }, [mobileOpen, desktop])

  const locationKey = useRouterState({ select: (s) => s.location.href })
  useEffect(() => {
    setMobileOpen(false)
  }, [locationKey])

  // Global ⌘K / Ctrl+K opens the command palette; the rail's search button opens it via a custom
  // event so it doesn't have to prop-drill into the palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        setMobileOpen(false)
        setPaletteOpen((o) => !o)
      }
    }
    const onOpen = () => {
      setMobileOpen(false)
      setPaletteOpen(true)
    }
    document.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen)
    return () => {
      document.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen)
    }
  }, [])

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-kumo-base">
      {/* Desktop sidebar — hidden on mobile in favor of the drawer. */}
      {showSidebar && (
        <div className="hidden h-full md:flex">
          <Sidebar collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />
        </div>
      )}

      {/* Mobile drawer */}
      {mobileOpen && (
        <>
          <div
            className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[1px] md:hidden"
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Primary navigation"
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest('a[href]') && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
                setMobileOpen(false)
              }
            }}
            tabIndex={-1}
            className="fixed inset-y-0 left-0 z-50 outline-none md:hidden"
          >
            <Sidebar drawer collapsed={false} onToggleCollapsed={() => setMobileOpen(false)} />
          </div>
        </>
      )}

      {/* Main column */}
      <div
        className="flex min-w-0 flex-1 flex-col"
        inert={mobileOpen ? true : undefined}
        aria-hidden={mobileOpen ? true : undefined}
      >
        <header className="relative flex h-14 shrink-0 items-center justify-between border-b border-kumo-line bg-kumo-base px-2 sm:px-3">
          <button
            type="button"
            ref={menuButtonRef}
            aria-expanded={mobileOpen}
            aria-haspopup="dialog"
            onClick={() => setMobileOpen((o) => !o)}
            aria-label={mobileOpen ? 'Close menu' : 'Open menu'}
            className="flex h-11 w-11 items-center justify-center rounded-md text-kumo-default transition-colors hover:bg-kumo-tint md:hidden"
          >
            {mobileOpen ? <X size={16} /> : <List size={16} />}
          </button>
          {!showSidebar && !mobileOpen && <div className="min-w-0 md:hidden"><CustomerAppSwitcher /></div>}
          <TopBarNotice />
          <div className="ml-auto flex items-center gap-2">
            {connectionLost && <ReconnectingChip />}
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Search"
              className="flex size-11 shrink-0 items-center justify-center gap-2 rounded-lg text-sm text-kumo-default transition-colors hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-kumo-ring md:h-9 md:w-auto md:border md:border-kumo-line md:px-3 xl:min-w-48 xl:justify-start"
            >
              <MagnifyingGlass size={18} />
              <span className="hidden md:block">Search</span>
            </button>
          </div>
        </header>

        {/* Routed content. Flat enterprise canvas — no texture. */}
        <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
      </div>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  )
}
