import type { AdminUnlistedGatekeeper } from '@gadgets/workshop-shared/api'

type AdminGatekeeperSummaryProps = {
  configurable: number
  unlisted: AdminUnlistedGatekeeper[] | undefined
}

export const AdminGatekeeperSummary = ({ configurable, unlisted }: AdminGatekeeperSummaryProps) => {
  // Older servers returned only the vendors with settings. Their total is unknown.
  if (!unlisted) {
    return configurable === 0 ? (
      <p className="text-sm text-kumo-subtle">No configurable gatekeepers were reported.</p>
    ) : null
  }

  const total = configurable + unlisted.length
  if (!total) {
    return <p className="text-sm text-kumo-subtle">No gatekeepers are bound to this deployment.</p>
  }

  return (
    <div className="mb-5 space-y-2 text-sm text-kumo-subtle">
      <p>
        {total} {total === 1 ? 'gatekeeper is' : 'gatekeepers are'} bound to this deployment.{' '}
        {configurable} {configurable === 1 ? 'has' : 'have'} settings here.
      </p>
      {unlisted.length > 0 && (
        <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line">
          {unlisted.map(({ vendorId, disabled, reason }) => (
            <li key={vendorId} className="px-3 py-2">
              <span className="font-medium text-kumo-strong wrap-anywhere">{vendorId}</span>{' '}
              {disabled && 'Disabled in settings. '}
              {reason === 'no-resources'
                ? 'No resource types were returned for your account.'
                : 'Could not load service details.'}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
