// A workspace's InferLab Space (FAC-438). An InferOS workspace is its own container, named by its
// Overseer id; an InferLab Space is InferLab's business context, named by a UUID InferLab issues. A
// workspace belongs to zero or one Space, and a Space has any number of workspaces. The link is
// stored on the Overseer and set only through the checks here: a person may put a workspace in a
// Space only while InferLab says they hold a live grant in it, read with their own connection.

import { accountSubject, attentionAuthorityFrom, type SpaceAuthority } from "./attention";

const SPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `spaceId` in canonical form, or a thrown error when it is not an InferLab Space id. */
export function canonicalSpaceId(spaceId: string): string {
  let canonical = typeof spaceId === "string" ? spaceId.toLowerCase() : "";
  if (!SPACE_ID.test(canonical)) throw new Error("An InferLab Space id is a UUID.");
  return canonical;
}

/** The deployment's Space authority, or null when it has none. */
export function spaceAuthorityFrom(env: object): SpaceAuthority | null {
  let authority = attentionAuthorityFrom(env) as Partial<SpaceAuthority> | null;
  return authority?.holdsSpace ? authority as SpaceAuthority : null;
}

/**
 * Resolves when the person whose account is `profileId` holds a live grant in `spaceId`; throws
 * otherwise. No authority, no InferLab identity, and no grant are each refused, with a message
 * saying which. An InferLab outage throws its own error: it is never read as "no grant".
 */
export async function requireSpaceGrant(
  authority: SpaceAuthority | null, profileId: string, spaceId: string,
): Promise<void> {
  if (!authority) {
    throw new Error("This deployment can't check InferLab Space access, so a workspace can't be put in a Space.");
  }
  let subject = accountSubject(profileId);
  if (!subject) {
    throw new Error("Your account has no InferLab identity, so it can't put a workspace in a Space.");
  }
  if (!await authority.holdsSpace(subject, spaceId)) {
    throw new Error("You don't have access to that InferLab Space.");
  }
}

/**
 * The names of a workspace's InferLab bindings: gatekeepers whose resource is an `inferops://`
 * address, each fixed to the Space it was bound in. A Space change is refused while any exists.
 */
export function inferlabBindingNames(
  gatekeepers: Iterable<{ id: number; resourceUrl?: string; bindingName?: string; resourceTitle?: string }>,
): string[] {
  let names: string[] = [];
  for (let record of gatekeepers) {
    if (!record.resourceUrl?.startsWith("inferops://")) continue;
    names.push(record.bindingName ?? record.resourceTitle ?? `#${record.id}`);
  }
  return names;
}

/**
 * The Space a new workspace is created in, for a creator whose account is `profileId`: null when
 * none was asked for, else the canonical id once the creator's live grant there is checked.
 */
export async function creationSpace(
  authority: SpaceAuthority | null, profileId: string, options?: { spaceId?: string },
): Promise<string | null> {
  if (options?.spaceId === undefined) return null;
  let spaceId = canonicalSpaceId(options.spaceId);
  await requireSpaceGrant(authority, profileId, spaceId);
  return spaceId;
}

/** Refused by a compare-and-set move (`setSpace(spaceId, expected)`) when the workspace is elsewhere. */
export class SpaceConflictError extends Error {
  constructor(readonly current: string | null) {
    super(current === null
      ? "This workspace is in no InferLab Space, not the one expected."
      : `This workspace is already in InferLab Space ${current}.`);
    this.name = "SpaceConflictError";
  }
}
