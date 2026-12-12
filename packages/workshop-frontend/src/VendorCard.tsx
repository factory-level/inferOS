import { Text, Loader } from '@cloudflare/kumo'
import { LinkSimple } from '@phosphor-icons/react'
import { VendorDescription } from '@gadgets/workshop-shared/gatekeeper'
import Avatar from './components/Avatar'

export interface VendorCardProps {
  vendor: VendorDescription
  onClick: () => void
  /** Whether this vendor is currently being connected */
  loading?: boolean
  /** Whether this card is disabled (e.g., another vendor is being connected) */
  disabled?: boolean
}

export default function VendorCard({
  vendor,
  onClick,
  loading = false,
  disabled = false,
}: VendorCardProps) {
  return (
    <button type="button" disabled={disabled || loading} aria-busy={loading}
      onClick={onClick}
      className={`flex w-full min-w-0 items-center gap-4 rounded-xl border border-kumo-line bg-kumo-card text-left p-4 transition-colors ${
        disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-kumo-control'
      } ${disabled && !loading ? 'opacity-50' : ''}`}
    >
      <Avatar
        src={vendor.logo?.url}
        background={vendor.color}
        size={48}
        fallback={<LinkSimple size={22} />}
      />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <Text variant="body" bold as="span" DANGEROUS_className="block text-base">
          {vendor.displayName}
        </Text>
        {vendor.url && (
          <Text variant="secondary" size="xs" as="span">
            {vendor.url}
          </Text>
        )}
      </span>
      {loading && <Loader size="sm" />}
    </button>
  )
}
