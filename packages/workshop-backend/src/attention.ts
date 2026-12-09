// Host attention (FAC-237): how a Gadget asks for people's attention without naming them or
// sending them anything, and the per-person projection that results.
//
// The Gadget-facing half is `env.ATTENTION` (attention-binding.d.ts), minted by the overseer's
// binding-loopback dispatch (startGatekeeperSession, target type "attention") for an accepted
// gadget's own code only. Its one method takes an `inferlab.attention-intent` v1, v2 or v3: a target
// *reference* and an audience *rule*, never a URL, recipient list or preview. The host:
//
//   1. parses the intent strictly (an extra key, such as `recipients`, `url` or `preview`, is
//      refused, not dropped);
//   2. asks the deployment's AttentionAuthority whether this workspace may raise it at all
//      (the target's company, and the audience's InferLab workspace, for this workspace's owner),
//      and whether its source event is a real committed event matching it (verifyEvent): a Gadget
//      can't make a new item by inventing an event id;
//   3. offers the authority this workspace's own members (owner and build collaborators, by their
//      stable subjects), and keeps only those it says are in the audience and can see the target
//      now;
//   4. hands each recipient's User DO one `inferlab.attention-item` of the intent's version, keyed by the contract's
//      attentionItemKey (recipient, source event, reason), so every Gadget observing the same
//      event yields one item per person and a repeated raise changes nothing.
//
// The User DO stores items durably (user-storage `attentionItems`) with the recipient's own
// read state, and checks current visibility again whenever they are read: someone who lost
// access to a target sees no item for it. An item never holds a title or excerpt, so there is
// no preview to leak.
//
// The authority is the one seam to InferLab. With none configured, raising refuses and reading
// returns nothing: nothing is delivered on the host's say-so alone.

import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { z } from "zod";
import type { GatekeeperSubject } from "@gadgets/workshop-shared/gatekeeper";
import type { AttentionItem, AttentionPersonalState, AttentionTarget } from "@gadgets/workshop-shared/api";
import type { Attention, AttentionIntent } from "./attention-binding";
import { isValidSubject, subjectAccountName } from "./account-subject";

// The contract's uuid rule (inferops `z.uuid()`), as the pinned schema spells it.
const UUID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

/** The name the binding has in a gadget's env. An existing binding of that name shadows it. */
export const ATTENTION_BINDING_NAME = "ATTENTION";

/** The reasons attention may be asked for (`inferlab.attention-intent` v1). */
export const ATTENTION_REASONS = ["review_requested"] as const;

/** The reasons v2 takes (inferops `ATTENTION_REASONS_V2`, FAC-408). */
export const ATTENTION_REASONS_V2 = [...ATTENTION_REASONS, "project_created", "work_item_changed", "invoice_paid",
  "invoice_overdue", "deal_stage_changed", "lead_proposed"] as const;

/** The reasons v3 takes (inferops `ATTENTION_REASONS_V3`, FAC-409): every v2 reason and two more. */
export const ATTENTION_REASONS_V3 = [...ATTENTION_REASONS_V2, "review_reply_drafted", "gate_approval_requested"] as const;

/** The record kinds a v2 event names (inferops `EVENT_RESOURCE_KINDS`). */
const EVENT_RESOURCE_KINDS_V2 = ["project/project", "project/location", "project/issue", "project/gate-record",
  "invoice/invoice", "crm/deal", "crm/proposal"] as const;

/** The record kinds a v3 event names (inferops `EVENT_RESOURCE_KINDS_V3`). */
const EVENT_RESOURCE_KINDS_V3 = [...EVENT_RESOURCE_KINDS_V2, "review/reply-draft"] as const;

const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const TargetSchema = z.object({
  v: z.literal(1),
  tenantId: z.string().regex(UUID),
  kind: z.enum(["project/project", "project/location", "knowledge/page", "inferos/gadget", "inferos/blueprint"]),
  id: z.string().regex(RESOURCE_ID),
}).strict();

/** A v2 or v3 target: the record its event names, with no version key of its own. */
const eventTargetSchema = <K extends readonly [string, ...string[]]>(kinds: K) => z.object({
  tenantId: z.string().regex(UUID),
  kind: z.enum(kinds),
  id: z.string().regex(RESOURCE_ID),
}).strict();

const AudienceSchema = z.object({
  kind: z.literal("permission-holders"),
  // An InferLab Space id under its wire name, which the attention-intent contract keeps until the
  // Space rename reaches it (FAC-330). Read as `audienceSpaceId`.
  workspaceId: z.string().regex(UUID),
  permission: z.string().regex(/^[a-z][a-z0-9_-]*:[a-z][a-z0-9_-]*$/),
}).strict();

// Strict at every level: the contract has no field for recipients, URLs or text, and a key it
// doesn't name is refused rather than silently dropped, so a Gadget can't believe it sent one.
// Each version takes only its own reasons and target kinds: a v1 or v2 intent with a v3 reason is
// refused, as InferOps' own schemas refuse it.
const IntentSchema = z.discriminatedUnion("v", [
  z.object({
    v: z.literal(1),
    sourceEventId: z.string().regex(UUID),
    reason: z.enum(ATTENTION_REASONS),
    target: TargetSchema,
    audience: AudienceSchema,
  }).strict(),
  z.object({
    v: z.literal(2),
    sourceEventId: z.string().regex(UUID),
    reason: z.enum(ATTENTION_REASONS_V2),
    target: eventTargetSchema(EVENT_RESOURCE_KINDS_V2),
    audience: AudienceSchema,
  }).strict(),
  z.object({
    v: z.literal(3),
    sourceEventId: z.string().regex(UUID),
    reason: z.enum(ATTENTION_REASONS_V3),
    target: eventTargetSchema(EVENT_RESOURCE_KINDS_V3),
    audience: AudienceSchema,
  }).strict(),
]);

/** Parse an attention intent, refusing anything the contract doesn't spell, extra keys included. */
export function parseAttentionIntent(value: unknown): AttentionIntent {
  let parsed = IntentSchema.safeParse(value);
  if (!parsed.success) {
    // Paths only: the refused values are the caller's and stay out of errors and logs.
    let fields = parsed.error.issues.map(issue => issue.path.join(".") || "(intent)");
    throw new Error(`Attention intent refused: ${[...new Set(fields)].join(", ")}.`);
  }
  return parsed.data;
}

/** The contract's dedupe key: recipient, source event and reason, whichever Gadget asked. */
export function attentionItemKey(recipient: GatekeeperSubject,
    intent: Pick<AttentionIntent, "sourceEventId" | "reason">): string {
  return `${subjectAccountName(recipient)}|${intent.sourceEventId}|${intent.reason}`;
}

/**
 * The stable subject an account is named by (the inverse of subjectAccountName), or undefined for
 * an account that isn't keyed on one, such as a password account: attention is addressed to
 * InferLab subjects only.
 */
export function accountSubject(accountName: string): GatekeeperSubject | undefined {
  let match = /^subject~([^~]+)~([^~]+)$/.exec(accountName);
  if (!match) return undefined;
  try {
    let subject = { issuer: decodeURIComponent(match[1]!), subject: decodeURIComponent(match[2]!) };
    return isValidSubject(subject) && subjectAccountName(subject) === accountName ? subject : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The deployment's InferLab authority over attention: the one place that knows who holds what in
 * InferLab and who can see a target. The host never decides either itself. FAC-235 provides the
 * InferOps-backed implementation as the `ATTENTION_AUTHORITY` service binding; without one,
 * attention is unavailable.
 */
/** The InferOS workspace raising attention, as the authority sees it. */
export type AttentionWorkspace = {
  /** The InferOS workspace's own id. */
  workspaceId: string;
  /** The InferLab Space the workspace belongs to, or null when it is in none. */
  spaceId: string | null;
  owner: GatekeeperSubject;
};

/** The InferLab Space an intent is addressed to: its audience's Space, lower-cased. */
export function audienceSpaceId(intent: AttentionIntent): string {
  return intent.audience.workspaceId.toLowerCase();
}

/**
 * The deployment's InferLab authority over Spaces (FAC-438): whether a person holds a live grant
 * in a Space, read with their own InferLab connection. It decides whether a workspace may be put
 * in that Space. Provided by the same service binding as the attention authority.
 */
export interface SpaceAuthority {
  /**
   * True when `subject` holds a live grant in InferLab Space `spaceId` now, false when they hold
   * none there. Throws when they have no InferLab operations connection (saying so), or when
   * InferLab can't answer.
   */
  holdsSpace(subject: GatekeeperSubject, spaceId: string): Promise<boolean>;
  /**
   * The InferLab Space each `inferops://` address names, as `subject` can see now (same length and
   * order): null for one that isn't an address of their company, or names a Space they can't open.
   * Throws as `holdsSpace` does.
   */
  spacesOfAddresses(subject: GatekeeperSubject, addresses: string[]): Promise<(string | null)[]>;
}

export interface AttentionAuthority {
  /**
   * Whether the InferOS workspace `workspace`, owned by `owner`, may raise `intent` at all: its
   * target is in this deployment's company and its audience workspace is one this workspace is
   * bound to.
   */
  approves(workspace: AttentionWorkspace, intent: AttentionIntent): Promise<boolean>;

  /**
   * Whether `intent` is about a real committed InferLab event. **Every authority must implement
   * this strictly**: true only when a committed event (`inferlab.committed-event`) with eventId
   * `intent.sourceEventId` exists in this deployment's company, its `resource` is `intent.target`
   * (the same tenant, kind and id), its `type` is one the reason names (inferops
   * `ATTENTION_REASON_EVENTS_V3`: `review_requested` is `project.location.review_requested`,
   * `gate_approval_requested` is `project.gate.approval_requested`, and so on), and its
   * `workspaceId` is `intent.audience.workspaceId`.
   * False when there is no such event or anything differs; throw when it can't tell. Read with
   * `workspace.owner`'s own InferLab rights, the same as `approves`: a workspace can cite only an
   * event its owner may see.
   *
   * It is what bounds attention: items are keyed by event, so a Gadget can't make a new one by
   * inventing an event id, only by a real committed change, which InferLab guards.
   */
  verifyEvent(workspace: AttentionWorkspace, intent: AttentionIntent): Promise<boolean>;

  /**
   * Which of `candidates` are in `intent`'s audience and can see its target now. For
   * `gate_approval_requested` the audience is whoever InferLab says may give the gate's approval,
   * whatever permission the intent names (FAC-409 round 1).
   */
  eligible(intent: AttentionIntent, candidates: GatekeeperSubject[]): Promise<GatekeeperSubject[]>;

  /**
   * The attention InferLab itself says is waiting for `subject` now, read with their own rights:
   * today, the gate approval requests they may give (FAC-409 round 1), so a request reaches Home
   * with no Gadget raising it. Optional: an authority without it adds nothing. Throws when it
   * can't tell.
   */
  requested?(subject: GatekeeperSubject): Promise<RequestedAttention[]>;

  /** For each of `targets`, whether `subject` can see it now. Same length and order as `targets`. */
  visible(subject: GatekeeperSubject, targets: AttentionTarget[]): Promise<boolean[]>;

  /**
   * The label to show `subject` for each of `targets`, read now with their own InferLab rights (the
   * record's name), or null when they can't see it or it is gone. Same length and order as
   * `targets`. Throws when it can't tell, so a failure is never shown as "no longer available".
   */
  describe(subject: GatekeeperSubject, targets: AttentionTarget[]): Promise<(string | null)[]>;

  /**
   * Where `subject` opens `target`: the InferWork link InferLab's own resolver builds from its
   * trusted application origins (`resource.resolve`, FAC-229), read with their own rights. Null when
   * they may not open it now. Throws when it can't tell. The host still validates the link
   * (`acceptedInferWorkUrl`); the destination checks access again when it is opened.
   */
  open(subject: GatekeeperSubject, target: AttentionTarget): Promise<{url: string} | null>;
}

/** One item of attention the authority itself says is waiting for a person (`requested`). */
export type RequestedAttention = Pick<AttentionItem, "sourceEventId" | "reason" | "target" | "createdAt"> & {v: 3};

const RequestedAttentionSchema = z.object({
  v: z.literal(3),
  sourceEventId: z.string().regex(UUID),
  reason: z.literal("gate_approval_requested"),
  target: eventTargetSchema(["project/gate-record"] as const),
  createdAt: z.iso.datetime(),
}).strict();

/**
 * The items `requested` answered for `recipient`, as unread v3 attention items keyed like a raised
 * one (attentionItemKey), so a Gadget raising the same request yields the same item. Only what
 * the contract spells is taken: anything else in the answer throws, as nothing is shown on a guess.
 */
export function requestedAttentionItems(recipient: GatekeeperSubject, answer: unknown): AttentionItem[] {
  let parsed = z.array(RequestedAttentionSchema).safeParse(answer);
  if (!parsed.success) throw new Error("The attention authority answered unreadable requested attention.");
  return parsed.data.map(r => ({
    v: 3,
    itemKey: attentionItemKey(recipient, r),
    recipient,
    sourceEventId: r.sourceEventId,
    reason: r.reason,
    target: r.target,
    personal: "unread",
    createdAt: r.createdAt,
  }));
}

/** The longest label shown for an attention item; a longer one is cut. */
export const MAX_ATTENTION_LABEL = 200;

/**
 * A label as it may be shown: a trimmed single line, with control characters turned into spaces,
 * format characters (zero-width, bidi and other `\p{Cf}`) removed, and at most MAX_ATTENTION_LABEL
 * characters; or null for anything that isn't a string with something visible left in it.
 * MIRRORED by the InferLab gatekeeper's `visibleName`: its `nameOf` treats a name this would null
 * as unreadable. Both are held to `__tests__/attention-label-cases.ts`, byte-identical in each package.
 */
export function cleanAttentionLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Char codes rather than a regex: a control character in a regex literal is a lint error.
  let flat = Array.from(value, ch => {
    let code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0) ? " " : ch;
  }).join("").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length <= MAX_ATTENTION_LABEL ? flat : `${flat.slice(0, MAX_ATTENTION_LABEL - 1)}…`;
}

/**
 * The InferWork origins this deployment opens attention items at, from `INFERWORK_ORIGINS`: a
 * comma-separated list of bare origins (`https://work.example.com`). An entry that isn't a bare
 * http(s) origin is ignored; none configured means no item can be opened.
 */
export function inferWorkOriginsFrom(env: {INFERWORK_ORIGINS?: string}): Set<string> {
  let origins = new Set<string>();
  for (let entry of (env.INFERWORK_ORIGINS ?? "").split(",")) {
    let value = entry.trim();
    try {
      let url = new URL(value);
      if ((url.protocol === "https:" || url.protocol === "http:") && url.origin === value) origins.add(url.origin);
    } catch {
      // Not an origin: ignored.
    }
  }
  return origins;
}

/**
 * `value` as a link the Workshop may send someone to, or null. It must be an absolute http(s) URL
 * with no user info, on one of `origins` exactly. Nothing else about it is trusted: the
 * destination checks access again when it is opened.
 */
export function acceptedInferWorkUrl(value: unknown, origins: ReadonlySet<string>): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return origins.has(url.origin) ? url.href : null;
}

/** The configured authority, or null when this deployment has none (attention is then refused). */
export function attentionAuthorityFrom(env: object): AttentionAuthority | null {
  let binding = (env as {ATTENTION_AUTHORITY?: AttentionAuthority}).ATTENTION_AUTHORITY;
  return binding ?? null;
}

/** What `env.ATTENTION` needs from its workspace. */
export interface AttentionHost {
  /** This workspace's id. */
  readonly workspaceId: string;
  /**
   * The InferLab Space this workspace belongs to now (null when it is in none), and the link's
   * version, which changes whenever the link does.
   */
  attentionSpace(): {spaceId: string | null, version: number};
  /** The authority, or null when none is configured. */
  attentionAuthority(): AttentionAuthority | null;
  /** The owner's and build collaborators' account names; the first is the owner's. */
  attentionMembers(): Promise<string[]>;
  /** Hand one recipient's item to their User DO; resolves once it is stored. */
  deliverAttention(accountName: string, item: AttentionItem): Promise<void>;
}

/** The `env.ATTENTION` binding. */
@validateRpc()
export class AttentionImpl extends RpcTarget implements Attention {
  constructor(private host: AttentionHost) {
    super();
  }

  async raise(intent: AttentionIntent): Promise<void> {
    let parsed = parseAttentionIntent(intent);
    let authority = this.host.attentionAuthority();
    if (!authority) throw new Error("Attention is unavailable: this deployment has no attention authority.");
    let [ownerName, ...others] = await this.host.attentionMembers();
    let owner = ownerName === undefined ? undefined : accountSubject(ownerName);
    if (!owner) throw new Error("Attention is unavailable: this workspace's owner has no InferLab identity.");
    // Attention for a Space comes only from a workspace in that Space: never from an unlinked
    // workspace, and never by any preference for which Space is active.
    let link = this.host.attentionSpace();
    let spaceId = link.spaceId;
    let audience = audienceSpaceId(parsed);
    if (spaceId === null || spaceId !== audience) {
      throw new Error(`Attention refused: this workspace is ${spaceId === null ? "in no InferLab Space" :
          `in InferLab Space ${spaceId}`}, not in Space ${audience}.`);
    }
    let workspace: AttentionWorkspace = {workspaceId: this.host.workspaceId, spaceId, owner};
    if (!await authority.approves(workspace, parsed)) {
      throw new Error("Attention refused: this workspace may not raise attention for that target.");
    }
    // A made-up or mismatched event id is refused, so every item stands for a real committed change.
    if (!await authority.verifyEvent(workspace, parsed)) {
      throw new Error("Attention refused: no committed event matches that intent.");
    }
    let members = new Map<string, GatekeeperSubject>();
    for (let name of [ownerName!, ...others]) {
      let subject = accountSubject(name);
      if (subject) members.set(name, subject);
    }
    let eligible = await authority.eligible(parsed, [...members.values()]);
    // Only this workspace's own members, whatever the authority returns: it filters, never adds.
    let recipients = new Set(eligible.map(subject => subjectAccountName(subject))
        .filter(name => members.has(name)));
    // The link was read before the awaits above. Publish only if it has not changed since: a move
    // while the authority was answering must not let Attention reach the Space it left.
    if (this.host.attentionSpace().version !== link.version) {
      throw new Error("Attention refused: this workspace moved to another InferLab Space while it was checked; raise it again.");
    }
    let createdAt = new Date().toISOString();
    let results = await Promise.allSettled([...recipients].map(name => {
      let recipient = members.get(name)!;
      return this.host.deliverAttention(name, {
        v: parsed.v,
        itemKey: attentionItemKey(recipient, parsed),
        recipient,
        sourceEventId: parsed.sourceEventId,
        reason: parsed.reason,
        target: parsed.target,
        personal: "unread",
        createdAt,
      });
    }));
    // A raise is idempotent (one item per key, first one kept), so the caller retries a failure.
    let failed = results.filter(result => result.status === "rejected").length;
    if (failed) throw new Error(`Attention was not delivered to ${failed} recipient(s); raise it again.`);
  }
}

/** The personal states a recipient may set on their own item. */
export const ATTENTION_PERSONAL_STATES: readonly AttentionPersonalState[] = ["unread", "read", "dismissed"];
