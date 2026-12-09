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
 * A workspace's InferLab bindings, by name and `inferops://` address: gatekeepers each fixed to the
 * Space they were bound in.
 */
export function inferlabBindings(
  gatekeepers: Iterable<{ id: number; resourceUrl?: string; bindingName?: string; resourceTitle?: string }>,
): { name: string; url: string }[] {
  let bindings: { name: string; url: string }[] = [];
  for (let record of gatekeepers) {
    if (!record.resourceUrl?.startsWith("inferops://")) continue;
    bindings.push({ name: record.bindingName ?? record.resourceTitle ?? `#${record.id}`, url: record.resourceUrl });
  }
  return bindings;
}

/**
 * Resolves when every one of `bindings` is in InferLab Space `spaceId`, as the owner (`profileId`)
 * can see now; throws naming each binding in another Space, or in one they can't open.
 */
export async function requireBindingsIn(
  authority: SpaceAuthority, profileId: string, bindings: { name: string; url: string }[], spaceId: string,
): Promise<void> {
  let subject = accountSubject(profileId)!;
  let spaces = await authority.spacesOfAddresses(subject, bindings.map(b => b.url));
  let elsewhere = bindings.flatMap((binding, i) => spaces[i] === spaceId ? [] :
      [`${binding.name} is in ${spaces[i] ? `InferLab Space ${spaces[i]}` : "a Space you can't open"}`]);
  if (elsewhere.length > 0) {
    throw new Error(`This workspace can't be put in InferLab Space ${spaceId}: ${elsewhere.join("; ")}.`);
  }
}

/** The names of a workspace's InferLab bindings (see `inferlabBindings`). */
export function inferlabBindingNames(
  gatekeepers: Iterable<{ id: number; resourceUrl?: string; bindingName?: string; resourceTitle?: string }>,
): string[] {
  return inferlabBindings(gatekeepers).map(binding => binding.name);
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
