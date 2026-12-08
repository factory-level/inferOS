export type SpaceConfiguratorValues = {
  address?: string | null;
  /** "yes" once this account holds a committed Space connection to the address. */
  connected?: string | null;
}

/**
 * One of this account's Space Hooks on the Space (FAC-408): active only while bound through the
 * Space's current connection; otherwise the reason it is inactive.
 */
export type SpaceHookStatus = { types: string[]; active: boolean; reason?: string };

/** Where a Space address stands for this account. */
export type SpaceStatus = { state: "connected" | "needsConnection" };

export interface SpaceConfiguratorRpc {
  /** The canonical address of the Space typed in, or throws when it isn't one. */
  resourceUrl(address: string | null | undefined): Promise<string>;
  /** Whether this account holds a live Space connection to it. Throws for a Space it can't name. */
  status(address: string | null | undefined): Promise<SpaceStatus>;
  /** This account's Space Hooks on the Space, active or inactive with why. */
  hooks(address: string | null | undefined): Promise<SpaceHookStatus[]>;
  /** Records the Space the next InferLab hand-off is for. Call it just before `ensureResources`. */
  choose(address: string | null | undefined): Promise<void>;
}
