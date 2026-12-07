export type SpaceConfiguratorValues = {
  address?: string | null;
  /** "yes" once this account holds a committed Space connection to the address. */
  connected?: string | null;
}

/** Where a Space address stands for this account. */
export type SpaceStatus = { state: "connected" | "needsConnection" };

export interface SpaceConfiguratorRpc {
  /** The canonical address of the Space typed in, or throws when it isn't one. */
  resourceUrl(address: string | null | undefined): Promise<string>;
  /** Whether this account holds a live Space connection to it. Throws for a Space it can't name. */
  status(address: string | null | undefined): Promise<SpaceStatus>;
  /** Records the Space the next InferLab hand-off is for. Call it just before `ensureResources`. */
  choose(address: string | null | undefined): Promise<void>;
}
