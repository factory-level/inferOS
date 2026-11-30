export type McpConfiguratorValues = { address?: string | null };

export interface McpConfiguratorRpc {
  /** Validates the Space address and optional named-tool grant. */
  resourceUrl(address: string | null | undefined): Promise<string>;
}
