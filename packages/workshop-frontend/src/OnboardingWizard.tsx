import { SetupProgress } from './features/onboarding/SetupProgress'
import { CustomerAppSwitcher } from './features/navigation/CustomerAppSwitcher'
import { logRpcFailure } from './rpcErrors'
import { useState, useEffect, useRef, useCallback, useLayoutEffect, type FocusEvent } from 'react'
import { Switch, useKumoToastManager } from '@cloudflare/kumo'
import { useAuthenticatedApi } from './AuthContext'
import {
  AiChatAuthorInfo,
  AiGatewayInfo,
  GatekeeperVendorInfo,
} from '@gadgets/workshop-shared/api'
import {
  VendorDescription,
} from '@gadgets/workshop-shared/gatekeeper'
import {
  Camera,
  ArrowRight,
  Check,
  Plus,
  PlugsConnected,
  Sparkle,
  UsersThree,
  Key,
  Plugs,
  Hexagon,
} from '@phosphor-icons/react'
import AddModelModal from './AddModelModal'
import { cacheSelectedModel } from './modelSelection'
import { logoComponents } from './components/ConnectionLogos'
import { getVendorIconBackground } from './components/vendorColors'
import { GatekeeperIcon } from './components/GatekeeperIcon'
import { refreshGatekeeperApps } from './useGatekeeperApps'
import { compressAvatar, avatarBlobUrl } from './avatarUtils'
import { invalidateAvatarCache } from './useAvatar'
import { useTheme } from './ThemeContext'
import { useSiteName } from './ServerConfigContext'
import SiteLogo from './components/SiteLogo'
import { useDocumentTitle } from './useDocumentTitle'
import { AccountsSubscriberAdapter } from './accountsSubscriber'
import { openConnectWindow } from './connectHandoff'
import { AuthPopupCancelledError } from './features/native-app/authPopup'

// ─── constants ──────────────────────────────────────────────────────────────────

const TOTAL_STEPS_WITH_CONNECTIONS = 4
const CONNECTIONS_STEP = 2

// Maps RPC vendor IDs to logo keys in our logoComponents map
const VENDOR_LOGO_MAP: Record<string, string> = {
  slack: 'slack',
  discord: 'discord',
  jira: 'jira',
  google: 'google',
  github: 'github',
  notion: 'notion',
  linear: 'linear',
  figma: 'figma',
}

interface VendorEntry {
  id: string
  description: VendorDescription
  logoKey: string
}

// ─── component ──────────────────────────────────────────────────────────────────

const revealChoice = (event: FocusEvent<HTMLButtonElement>) => {
  if (event.currentTarget.matches(':focus-visible')) {
    event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

export default function OnboardingWizard({
  onComplete,
}: {
  onComplete: () => void
}) {
  const { authenticatedApi, currentUser } = useAuthenticatedApi()
  const { resolvedThemeMode } = useTheme()
  const toasts = useKumoToastManager()
  const siteName = useSiteName()
  useDocumentTitle('Setup')

  // Wizard state
  const [step, setStep] = useState(0) // 0 = avatar, 1 = model, 2 = connections
  const [finishing, setFinishing] = useState(false)

  // Profile state
  const [displayName, setDisplayName] = useState('')
  const [originalDisplayName, setOriginalDisplayName] = useState('')
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null)
  const [avatarData, setAvatarData] = useState<Uint8Array | null>(null)
  const [avatarProcessing, setAvatarProcessing] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Model state
  const [models, setModels] = useState<AiChatAuthorInfo[]>([])
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null)
  const [aiConfig, setAiConfig] = useState<AiGatewayInfo | null>(null)
  const [addModelOpen, setAddModelOpen] = useState(false)
  const [modelsLoading, setModelsLoading] = useState(true)
  // False only on an AI Gateway deployment whose administrator turned adding models off.
  const canAddModels = aiConfig?.enabled !== true || aiConfig.userModelsEnabled

  // Connections state
  const [vendors, setVendors] = useState<VendorEntry[]>([])
  const [connectedVendorIds, setConnectedVendorIds] = useState<Set<string>>(new Set())
  const [vendorsLoading, setVendorsLoading] = useState(true)
  const [connectingVendorId, setConnectingVendorId] = useState<string | null>(null)

  // Ambient gatekeepers the user can opt into. Each is on unless the user switches it off.
  const [ambientVendors, setAmbientVendors] = useState<GatekeeperVendorInfo[]>([])
  const [ambientLoading, setAmbientLoading] = useState(true)
  const [switchedOffAmbientIds, setSwitchedOffAmbientIds] = useState<ReadonlySet<string>>(new Set())

  // Revoke avatar blob URL on unmount to prevent memory leak
  useEffect(() => {
    return () => {
      if (avatarPreview) URL.revokeObjectURL(avatarPreview)
    }
  }, [avatarPreview])

  // Populate display name from currentUser (fetched once in AuthContext)
  useEffect(() => {
    if (currentUser) {
      setDisplayName(currentUser.name)
      setOriginalDisplayName(currentUser.name)
    }
  }, [currentUser])

  // Load models + AI config
  const fetchModels = useCallback(async () => {
    try {
      const [modelList, cfg] = await Promise.all([
        authenticatedApi.listModels(),
        authenticatedApi.getAiConfig(),
      ])
      setModels(modelList)
      setAiConfig(cfg)
      // Default to the first model in the list
      if (modelList.length > 0) {
        setSelectedModelId((prev) => prev ?? modelList[0].id)
      }
    } catch (err) {
      console.error('Failed to load models:', err)
    } finally {
      setModelsLoading(false)
    }
  }, [authenticatedApi])

  useEffect(() => {
    fetchModels()
  }, [fetchModels])

  // Load vendors and subscribe to connected accounts.
  // We use a url→vendorId lookup map (built from listGatekeeperVendors) so the
  // subscriber can resolve vendor IDs reliably instead of guessing from display names.
  useEffect(() => {
    let cancelled = false
    const connectedUrls = new Set<string>()
    const accountIdToUrl = new Map<number, string>()

    // Lookup populated by listGatekeeperVendors, used by the subscriber.
    const urlToVendorId = new Map<string, string>()
    // Pending accounts that arrived before the vendor list loaded.
    const pendingUrls: string[] = []

    const refreshConnectedIds = () => {
      const ids = new Set<string>()
      for (const url of connectedUrls) {
        const vid = urlToVendorId.get(url)
        if (vid) ids.add(vid)
      }
      if (!cancelled) setConnectedVendorIds(ids)
    }

    authenticatedApi
      .listGatekeeperVendors()
      .then((vendorList) => {
        if (cancelled) return
        for (const v of vendorList) {
          urlToVendorId.set(v.description.url, v.id)
        }
        setVendors(
          vendorList.map((v) => ({
            id: v.id,
            description: v.description,
            logoKey: VENDOR_LOGO_MAP[v.id] ?? v.id.toLowerCase(),
          })),
        )
        // Resolve any accounts that arrived before the vendor list.
        if (pendingUrls.length > 0) refreshConnectedIds()
      })
      .catch((err) => {
        console.error('Failed to load vendors:', err)
      })
      .finally(() => {
        if (!cancelled) setVendorsLoading(false)
      })

    const subscriber = new AccountsSubscriberAdapter({
      add({ id, vendor }) {
        if (cancelled) return
        const url = vendor.url
        accountIdToUrl.set(id, url)
        connectedUrls.add(url)
        if (urlToVendorId.size > 0) {
          refreshConnectedIds()
        } else {
          pendingUrls.push(url)
        }
      },
      remove(id) {
        const url = accountIdToUrl.get(id)
        if (url) {
          accountIdToUrl.delete(id)
          const stillHas = Array.from(accountIdToUrl.values()).includes(url)
          if (!stillHas) connectedUrls.delete(url)
          refreshConnectedIds()
        }
      },
    })

    const subscription = authenticatedApi.subscribeConnectedAccounts(subscriber)
    subscription.catch((err) => {
      if (cancelled) return
      logRpcFailure('Failed to subscribe to connected accounts:', err)
    })

    return () => {
      cancelled = true
      subscription[Symbol.dispose]()
    }
  }, [authenticatedApi])

  useEffect(() => {
    let cancelled = false
    authenticatedApi
      .listAddableGatekeepers()
      .then((list) => {
        if (!cancelled) setAmbientVendors(list)
      })
      .catch((err) => logRpcFailure('Failed to load addable gatekeepers:', err))
      .finally(() => {
        if (!cancelled) setAmbientLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [authenticatedApi])

  // ── avatar handlers ───────────────────────────────────────────────────────────

  const handleFileSelect = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      toasts.add({ title: 'Please select an image file', variant: 'error' })
      return
    }
    setAvatarProcessing(true)
    try {
      const compressed = await compressAvatar(file)
      setAvatarData(compressed)
      // The cleanup effect on avatarPreview handles revoking the previous URL.
      setAvatarPreview(avatarBlobUrl(compressed))
    } catch (err) {
      console.error('Failed to process avatar:', err)
      toasts.add({ title: 'Failed to process image', variant: 'error' })
    } finally {
      setAvatarProcessing(false)
    }
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    const file = e.dataTransfer.files[0]
    if (file) handleFileSelect(file)
  }

  // ── connection handlers ───────────────────────────────────────────────────────

  const handleConnect = async (vendorId: string) => {
    setConnectingVendorId(vendorId)
    try {
      await openConnectWindow(await authenticatedApi.connectAccount(vendorId), authenticatedApi)
    } catch (err) {
      if (err instanceof AuthPopupCancelledError) return
      console.error('Failed to start connection:', err)
      toasts.add({ title: err instanceof Error ? err.message : 'Could not complete connection', variant: 'error' })
    } finally {
      // Reset after a short delay — the subscription will update the UI when the connection completes
      setTimeout(() => setConnectingVendorId(null), 2000)
    }
  }

  const handleAmbientToggle = (vendorId: string, on: boolean) => {
    setSwitchedOffAmbientIds((prev) => {
      const next = new Set(prev)
      if (on) next.delete(vendorId)
      else next.add(vendorId)
      return next
    })
  }

  // ── navigation ────────────────────────────────────────────────────────────────

  const connectionsLoading = vendorsLoading || ambientLoading
  const showConnectionsStep =
    connectionsLoading || vendors.length > 0 || ambientVendors.length > 0
  const totalSteps = showConnectionsStep
    ? TOTAL_STEPS_WITH_CONNECTIONS
    : TOTAL_STEPS_WITH_CONNECTIONS - 1
  const showcaseStep = totalSteps - 1

  // Keep offscreen steps mounted for the slide animation without letting their
  // content push the current step's controls down or take keyboard focus.
  const scroller = useRef<HTMLDivElement>(null)
  const activePanel = useRef<HTMLDivElement>(null)
  const priorStep = useRef(step)
  useLayoutEffect(() => {
    if (step === priorStep.current) return
    priorStep.current = step
    const heading = activePanel.current?.querySelector('h2')
    const viewport = scroller.current
    if (!heading || !viewport) return
    heading.focus({ preventScroll: true })
    const bounds = heading.getBoundingClientRect()
    const visible = viewport.getBoundingClientRect()
    if (bounds.top < visible.top || bounds.bottom > visible.bottom) {
      viewport.scrollTop += bounds.top - visible.top - 32
    }
  }, [step])

  const panelProps = (index: number) => ({
    ref: step === index ? activePanel : undefined,
    inert: step !== index ? true : undefined,
    className: step === index
      ? 'w-full flex-shrink-0 p-[min(1.25rem,5vw)] sm:p-[min(2rem,5vw)] lg:py-10'
      : 'h-0 w-full flex-shrink-0 overflow-hidden',
  })

  useEffect(() => {
    setStep((currentStep) => Math.min(currentStep, showcaseStep))
  }, [showcaseStep])

  // The user must see the built-in tools' switches before finishing turns any of them on.
  const canGoNext = !(step === CONNECTIONS_STEP && connectionsLoading)
  const goNext = () => setStep((s) => Math.min(s + 1, totalSteps - 1))
  const goBack = () => setStep((s) => Math.max(s - 1, 0))

  const handleFinish = async () => {
    setFinishing(true)
    try {
      // Save display name if changed
      const trimmedName = displayName.trim()
      if (trimmedName && trimmedName !== originalDisplayName) {
        await authenticatedApi.setOwnDisplayName(trimmedName)
      }
      if (avatarData) {
        await authenticatedApi.setAvatar(avatarData)
        if (currentUser?.id) invalidateAvatarCache(currentUser.id)
      }
      // selectedModelId is null when the user chose "No agent" or didn't pick one
      await authenticatedApi.setPreferredModel(selectedModelId)
      cacheSelectedModel(currentUser?.id, selectedModelId)
      // The tools are optional, so one that fails (say, an admin disabled it meanwhile) is
      // reported and doesn't keep the user in onboarding.
      const ambientToProvision = ambientVendors.filter((v) => !switchedOffAmbientIds.has(v.id))
      const failedNames: string[] = []
      await Promise.all(ambientToProvision.map(async ({ id, description }) => {
        try {
          await authenticatedApi.provisionAmbientAccount(id)
        } catch (err) {
          logRpcFailure(`Failed to turn on ${id}:`, err)
          failedNames.push(description.displayName)
        }
      }))
      if (failedNames.length > 0) {
        toasts.add({ title: `Couldn't turn on ${failedNames.join(', ')}.`, variant: 'warning' })
      }
      if (ambientToProvision.length > failedNames.length) refreshGatekeeperApps(authenticatedApi)
      await authenticatedApi.completeOnboarding()
      onComplete()
    } catch (err) {
      console.error('Failed to complete onboarding:', err)
      toasts.add({ title: 'Something went wrong. Please try again.', variant: 'error' })
      setFinishing(false)
    }
  }

  // ── derived ───────────────────────────────────────────────────────────────────

  const sortedVendors = [...vendors].toSorted((a, b) => {
    // Connected ones first
    const aConnected = connectedVendorIds.has(a.id)
    const bConnected = connectedVendorIds.has(b.id)
    if (aConnected !== bConnected) return aConnected ? -1 : 1
    return a.description.displayName.localeCompare(b.description.displayName)
  })

  // ── render ────────────────────────────────────────────────────────────────────

  return (
    <>
    {/* visual-viewport-fixed already insets by the safe areas, so plain padding suffices. */}
    <div ref={scroller} className="visual-viewport-fixed flex items-start justify-center overflow-y-auto bg-kumo-tint p-[min(1rem,5vw)] sm:py-8">
      <div className="relative my-auto w-full max-w-lg wrap-anywhere lg:max-w-5xl">
        <div className="mb-4 flex items-center justify-center gap-2 sm:mb-6">
          <CustomerAppSwitcher fallback={<>
          <SiteLogo size={22}>
            <Hexagon size={22} className="text-kumo-brand" weight="bold" />
          </SiteLogo>
          <span className="text-base font-semibold tracking-tight text-kumo-default">
            {siteName}
          </span>
          </>} />
        </div>

        <div className="grid min-w-0 gap-4 sm:gap-5 lg:grid-cols-[minmax(0,4fr)_minmax(0,5fr)] lg:gap-0 lg:overflow-hidden lg:rounded-2xl lg:border lg:border-kumo-line lg:bg-kumo-elevated lg:shadow-sm">
          <SetupProgress step={step} connections={showConnectionsStep} />
          <div className="@container flex min-w-0 flex-col justify-between overflow-clip rounded-2xl border border-kumo-line bg-kumo-base shadow-sm lg:rounded-none lg:border-0 lg:border-l lg:shadow-none">
          <div
            className="flex motion-safe:transition-transform motion-safe:duration-300 ease-out"
            style={{ transform: `translateX(-${step * 100}%)` }}
          >
            {/* ── Step 0: Profile ───────────────────────────────────────────── */}
            <div {...panelProps(0)}>
              <h2 tabIndex={-1} className="text-xl font-semibold tracking-tight text-kumo-default mb-1.5 lg:text-2xl">
                Create your profile
              </h2>
              <p className="text-sm text-kumo-subtle mb-4 sm:mb-6">
                Your team sees this name and photo in conversations.
              </p>

              {/* Avatar + Display name side by side */}
              <div className="flex flex-col items-start gap-3 @min-[17rem]:flex-row sm:gap-5">
                {/* Avatar */}
                <div className="flex flex-col items-center flex-shrink-0">
                  <button
                    type="button"
                    aria-label={avatarPreview ? 'Change photo' : 'Add photo'}
                    onClick={() => fileInputRef.current?.click()}
                    onDrop={handleDrop}
                    onDragOver={(e) => e.preventDefault()}
                    className={`
                      relative size-14 sm:size-20 rounded-full border-2 border-dashed
                      transition-all duration-200 group cursor-pointer
                      ${avatarPreview
                        ? 'border-kumo-brand/50 hover:border-kumo-brand'
                        : 'border-kumo-line hover:border-kumo-subtle hover:bg-kumo-tint'
                      }
                      ${avatarProcessing ? 'opacity-50 pointer-events-none' : ''}
                    `}
                  >
                    {avatarPreview ? (
                      <>
                        <img
                          src={avatarPreview}
                          alt="Avatar preview"
                          className="w-full h-full rounded-full object-cover"
                        />
                        <div className="absolute inset-0 rounded-full bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                          <Camera size={18} className="text-white" />
                        </div>
                      </>
                    ) : (
                      <div className="flex flex-col items-center justify-center h-full">
                        <Camera size={22} className="text-kumo-subtle group-hover:text-kumo-default transition-colors" />
                      </div>
                    )}
                    {avatarProcessing && (
                      <div className="absolute inset-0 rounded-full bg-kumo-elevated/80 flex items-center justify-center">
                        <div className="w-5 h-5 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
                      </div>
                    )}
                  </button>

                  {/* Hidden file inputs */}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file) handleFileSelect(file)
                      e.target.value = ''
                    }}
                  />
                  <p className="text-xs text-kumo-subtle mt-1.5">
                    {avatarPreview ? 'Change' : 'Add photo'}
                  </p>
                </div>

                {/* Name + camera shortcut */}
                <div className="w-full flex-1 min-w-0 pt-1">
                  <label
                    htmlFor="onboarding-display-name"
                    className="block text-xs font-medium text-kumo-subtle mb-1.5"
                  >
                    Display name
                  </label>
                  <input
                    id="onboarding-display-name"
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Name your team will see"
                    className="w-full rounded-lg border border-kumo-line bg-kumo-base px-3 py-2.5 text-[16px] text-kumo-default transition-colors placeholder:text-kumo-inactive focus:border-kumo-brand focus:outline-none sm:text-sm"
                  />
                </div>
              </div>
            </div>

            {/* ── Step 1: Model selection ───────────────────────────────────── */}
            <div {...panelProps(1)}>
              <div>
                <h2 tabIndex={-1} className="text-xl font-semibold tracking-tight text-kumo-default mb-1.5 lg:text-2xl">
                  Choose your model
                </h2>
                <p className="text-sm text-kumo-subtle mb-4 sm:mb-6">
                  Choose a default for new conversations.
                </p>

                {modelsLoading ? (
                  <div className="flex items-center justify-center py-12">
                    <div className="w-6 h-6 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
                  </div>
                ) : (
                  <>
                    <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                      {models.map((model) => (
                        <button
                          key={model.id}
                          aria-pressed={selectedModelId === model.id}
                          onFocus={revealChoice}
                          onClick={() => setSelectedModelId(model.id)}
                          className={`
                            w-full flex items-center gap-3 px-[min(1rem,4vw)] py-3 rounded-xl border text-left
                            focus-visible:-outline-offset-3 @max-[16rem]:flex-col-reverse @max-[16rem]:items-start
                            transition-all duration-150
                            ${selectedModelId === model.id
                              ? 'border-kumo-brand bg-kumo-brand/5 ring-1 ring-kumo-brand/20'
                              : 'border-kumo-line hover:border-kumo-fill hover:bg-kumo-tint'
                            }
                          `}
                        >
                          <div
                            aria-hidden="true"
                            className={`
                              w-8 h-8 shrink-0 rounded-lg flex items-center justify-center text-xs font-bold @max-[16rem]:hidden
                              transition-colors duration-150
                              ${selectedModelId === model.id
                                ? 'bg-kumo-contrast text-kumo-inverse'
                                : 'bg-kumo-tint text-kumo-subtle'
                              }
                            `}
                          >
                            {model.name[0]?.toUpperCase()}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium text-kumo-default">
                              {model.name}
                            </p>
                            <p className="text-xs text-kumo-subtle">
                              {model.description ?? model.id}
                            </p>
                          </div>
                          {selectedModelId === model.id && (
                            <Check
                              size={18}
                              weight="bold"
                              className="text-kumo-brand flex-shrink-0"
                            />
                          )}
                        </button>
                      ))}

                      {models.length === 0 && (
                        <div className="text-center py-8">
                          <p className="text-sm text-kumo-subtle mb-1">
                            {canAddModels ? 'No models configured yet' : 'No models available yet'}
                          </p>
                          <p className="text-xs text-kumo-subtle">
                            {canAddModels
                              ? 'Add a model to get started'
                              : 'Your deployment’s administrator provides the models'}
                          </p>
                        </div>
                      )}
                    </div>

                    {canAddModels && (
                      <button
                        onClick={() => setAddModelOpen(true)}
                        className="mt-3 w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-kumo-subtle border border-dashed border-kumo-line rounded-xl hover:border-kumo-fill hover:text-kumo-default hover:bg-kumo-tint transition-colors"
                      >
                        <Plus size={14} weight="bold" />
                        Add new model...
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* ── Step 2: Connections ───────────────────────────────────────── */}
            <div {...(showConnectionsStep ? panelProps(CONNECTIONS_STEP) : { hidden: true })}>
              <div>
                <h2 tabIndex={-1} className="text-xl font-semibold tracking-tight text-kumo-default mb-1.5 lg:text-2xl">
                  Connect your services
                </h2>
                <p className="text-sm text-kumo-subtle mb-4 sm:mb-6">
                  Connect only the accounts you need. You can add more later.
                </p>

                {connectionsLoading ? (
                  <div className="flex items-center justify-center py-12">
                    <div className="w-6 h-6 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin" />
                  </div>
                ) : vendors.length > 0 && (
                  <div className="grid max-h-64 grid-cols-[repeat(auto-fit,minmax(min(100%,12.5rem),1fr))] gap-2 overflow-y-auto pr-1">
                    {sortedVendors.map((vendor) => {
                      const Logo = logoComponents[vendor.logoKey]
                      const isConnected = connectedVendorIds.has(vendor.id)
                      const isConnecting = connectingVendorId === vendor.id
                      return (
                        <button
                          key={vendor.id}
                          onFocus={revealChoice}
                          onClick={() => !isConnected && !isConnecting && handleConnect(vendor.id)}
                          disabled={isConnected || isConnecting}
                          className={`
                            flex items-center gap-2.5 px-3 py-2.5 rounded-xl border text-left focus-visible:-outline-offset-3
                            transition-all duration-150
                            ${isConnected
                              ? 'border-kumo-brand/40 bg-kumo-brand/5 cursor-default'
                              : isConnecting
                                ? 'border-kumo-line bg-kumo-tint cursor-wait'
                                : 'border-kumo-line hover:border-kumo-fill hover:bg-kumo-tint cursor-pointer'
                            }
                          `}
                        >
                          <div
                            aria-hidden="true"
                            className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 @max-[16rem]:hidden"
                            style={{ backgroundColor: getVendorIconBackground(vendor.id, resolvedThemeMode) }}
                          >
                            {Logo ? (
                              <Logo size={16} />
                            ) : (
                              <span className="text-xs font-bold text-kumo-strong">
                                {vendor.description.displayName[0]}
                              </span>
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium text-kumo-default">
                              {vendor.description.displayName}
                            </p>
                            <p className="text-xs text-kumo-subtle">
                              {isConnected ? 'Connected' : isConnecting ? 'Connecting...' : 'Not connected'}
                            </p>
                          </div>
                          {isConnected && (
                            <PlugsConnected
                              size={14}
                              className="text-kumo-brand flex-shrink-0"
                              weight="bold"
                            />
                          )}
                          {isConnecting && (
                            <div className="w-3.5 h-3.5 border-2 border-kumo-brand border-t-transparent rounded-full animate-spin flex-shrink-0" />
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}

                {ambientVendors.length > 0 && (
                  <AmbientToolList
                    vendors={ambientVendors}
                    switchedOffIds={switchedOffAmbientIds}
                    onToggle={handleAmbientToggle}
                  />
                )}

                <p className="text-xs text-kumo-subtle mt-4 text-center">
                  Optional &middot; you can manage connections any time
                </p>
              </div>
            </div>

            {/* ── Final step: What you can do ────────────────────────────────── */}
            <div {...panelProps(showcaseStep)}>
              <ShowcaseStep active={step === showcaseStep} siteName={siteName} canAddModels={canAddModels} />
            </div>
          </div>

          {/* Fixed footer — stays put across all steps */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-kumo-line bg-kumo-elevated px-[min(1.25rem,5vw)] py-4 sm:px-[min(2rem,5vw)] sm:py-5">
            {/* Back button (hidden on first step) */}
            {step > 0 ? (
              <button
                onClick={goBack}
                className="min-h-11 rounded-lg px-2 text-sm font-medium text-kumo-default hover:bg-kumo-tint transition-colors"
              >
                Back
              </button>
            ) : (
              <span />
            )}

            <div className="ml-auto flex min-w-0 max-w-full items-center gap-3">
              {/* Primary action */}
              {step < totalSteps - 1 ? (
                <button
                  onClick={goNext}
                  disabled={!canGoNext}
                  className={`
                    flex min-h-11 min-w-0 justify-center items-center gap-2 px-[min(1.25rem,5vw)] py-2.5 text-sm font-medium rounded-lg
                    transition-all duration-150
                    ${canGoNext
                      ? 'text-kumo-inverse bg-kumo-contrast enabled:hover:bg-kumo-strong'
                      : 'text-kumo-inactive bg-kumo-tint cursor-not-allowed'
                    }
                  `}
                >
                  Next
                  <ArrowRight size={14} weight="bold" />
                </button>
              ) : (
                <button
                  onClick={handleFinish}
                  disabled={finishing}
                  className={`
                    flex min-h-11 min-w-0 justify-center items-center gap-2 px-[min(1.25rem,5vw)] py-2.5 text-sm font-medium rounded-lg
                    transition-all duration-150
                    ${!finishing
                      ? 'text-kumo-inverse bg-kumo-contrast enabled:hover:bg-kumo-strong'
                      : 'text-kumo-inactive bg-kumo-tint cursor-not-allowed'
                    }
                  `}
                >
                  {finishing ? (
                    <>
                      <div className="w-4 h-4 border-2 border-kumo-inverse/30 border-t-kumo-inverse rounded-full animate-spin" />
                      Setting up...
                    </>
                  ) : (
                    <>
                      Let&apos;s build
                      <ArrowRight size={14} weight="bold" />
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>

    {/* Add Model Modal — outside the wizard's inner content so it's not
        clipped by overflow-hidden on the sliding panel */}
    <AddModelModal
      visible={addModelOpen}
      onCancel={() => setAddModelOpen(false)}
      onSuccess={() => {
        setAddModelOpen(false)
        fetchModels()
      }}
      authenticatedApi={authenticatedApi}
      aiConfig={aiConfig}
      chatModelsOnly
    />
    </>
  )
}

// ─── built-in tools ─────────────────────────────────────────────────────────────

const AmbientToolList = ({
  vendors,
  switchedOffIds,
  onToggle,
}: {
  vendors: GatekeeperVendorInfo[]
  switchedOffIds: ReadonlySet<string>
  onToggle: (vendorId: string, on: boolean) => void
}) => (
  <div className="mt-6">
    <h3 className="text-sm font-medium text-kumo-default">Built-in tools</h3>
    <p className="mb-3 mt-0.5 text-xs text-kumo-subtle">
      Selected tools turn on in every workspace when you finish. You can change this in Gatekeepers.
    </p>
    <ul className="divide-y divide-kumo-line rounded-xl border border-kumo-line">
      {vendors.map(({ id, description }) => (
        <li key={id} className="flex items-center gap-2.5 px-3 py-2.5 @max-[16rem]:flex-wrap">
          <GatekeeperIcon
            vendorId={id}
            fallbackText={description.displayName}
            logoUrl={description.logo?.url}
            color={description.color}
          />
          <div className="min-w-0 flex-1 @max-[16rem]:order-last @max-[16rem]:basis-full">
            <p className="text-sm font-medium text-kumo-default">
              {description.displayName}
            </p>
            {description.tagline && (
              <p className="text-xs text-kumo-subtle">{description.tagline}</p>
            )}
          </div>
          <Switch
            className="shrink-0 @max-[16rem]:ml-auto"
            aria-label={description.displayName}
            checked={!switchedOffIds.has(id)}
            onCheckedChange={(on) => onToggle(id, on)}
          />
        </li>
      ))}
    </ul>
  </div>
)

// ─── showcase step ──────────────────────────────────────────────────────────────

interface ShowcaseFeature {
  icon: typeof Sparkle
  iconColor: string
  iconBg: string
  title: string
  description: string
  /** Set on a feature that exists only where users may add models of their own. */
  ownModels?: true
}

const SHOWCASE_FEATURES: ShowcaseFeature[] = [
  {
    icon: Sparkle,
    iconColor: 'text-media-100',
    iconBg: 'bg-media-200',
    title: 'Build gadgets or just chat',
    description:
      'Create full web apps, or keep it simple with agent-only conversations. Your call.',
  },
  {
    icon: UsersThree,
    iconColor: 'text-compute-100',
    iconBg: 'bg-compute-200',
    title: 'Collaborate in real time',
    description:
      'Share a workspace with teammates and work on it together, live.',
  },
  {
    icon: Key,
    iconColor: 'text-kumo-warning',
    iconBg: 'bg-kumo-warning-tint',
    title: 'Bring your own models',
    description:
      'Plug in personal API tokens from any provider to use the models you love.',
    ownModels: true,
  },
  {
    icon: Plugs,
    iconColor: 'text-storage-100',
    iconBg: 'bg-storage-200',
    title: 'AI meets your tools',
    description:
      'Have AI review a Google Doc, summarize Slack threads, triage Jira tickets, and more.',
  },
]

function ShowcaseStep({ active, siteName, canAddModels }: {
  active: boolean
  siteName: string
  canAddModels: boolean
}) {
  // Mount-trigger for staggered fade-in when the step becomes visible
  const [revealed, setRevealed] = useState(false)

  useEffect(() => {
    if (active) {
      // Small delay so the slide transition starts before the stagger
      const t = setTimeout(() => setRevealed(true), 150)
      return () => clearTimeout(t)
    }
  }, [active])

  return (
    <div>
      <div className="text-center mb-6">
        <h2 tabIndex={-1} className="text-xl font-semibold tracking-tight text-kumo-default mb-1.5 lg:text-2xl">
          You&apos;re all set
        </h2>
        <p className="text-sm text-kumo-subtle">
          Here&apos;s a taste of what you can do with {siteName}
        </p>
      </div>

      <div className="space-y-2.5">
        {SHOWCASE_FEATURES.filter((feature) => canAddModels || !feature.ownModels).map((feature, i) => {
          const Icon = feature.icon
          return (
            <div
              key={feature.title}
              className={`
                flex items-start gap-3 p-[min(0.875rem,4vw)] rounded-xl border border-kumo-line bg-kumo-base
                transition-all ease-out
                ${revealed
                  ? 'opacity-100 translate-x-0'
                  : 'opacity-0 -translate-x-3'
                }
              `}
              style={{
                transitionDuration: '500ms',
                transitionDelay: revealed ? `${i * 90}ms` : '0ms',
              }}
            >
              <div
                className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 @max-[16rem]:hidden ${feature.iconBg}`}
              >
                <Icon size={18} className={feature.iconColor} weight="fill" />
              </div>
              <div className="flex-1 min-w-0 pt-0.5">
                <p className="text-sm font-medium text-kumo-default">
                  {feature.title}
                </p>
                <p className="text-xs text-kumo-subtle mt-0.5 leading-relaxed">
                  {feature.description}
                </p>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
