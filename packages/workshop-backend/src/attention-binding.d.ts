// This file declares the type of the attention binding (FAC-237): how a gadget's own code asks for
// people's attention. It is present as `env.ATTENTION` in every gadget's env and in its hooks; the
// agent's executeCode env has none. See attention.ts for what the host does with an intent.

/**
 * What the attention is about: a reference to one record, never its URL. The label and link are
 * read by each viewer, with their own rights, when the item is shown.
 */
export interface AttentionTargetRef {
  v: 1;
  /** The company the record belongs to. */
  tenantId: string;
  kind: "project/project" | "project/location" | "knowledge/page" | "inferos/gadget" | "inferos/blueprint";
  id: string;
}

/** Who is asked: holders of `permission` in an InferLab workspace, never named people. */
export interface AttentionAudience {
  kind: "permission-holders";
  /** The InferLab workspace whose permission holders are asked. */
  workspaceId: string;
  /** A permission such as `location:write`. */
  permission: string;
}

/**
 * The record a v2 or v3 intent is about: the resource its committed event names, with no version
 * of its own. v3 adds `review/reply-draft`.
 */
export interface AttentionEventTargetRef {
  /** The company the record belongs to. */
  tenantId: string;
  kind: "project/project" | "project/location" | "project/issue" | "project/gate-record" | "invoice/invoice"
    | "crm/deal" | "crm/proposal" | "review/reply-draft";
  id: string;
}

/**
 * An `inferlab.attention-intent` v1, v2 or v3. It names who should look by a rule, holders of
 * `permission` in an InferLab workspace, and never by name: there is no field for a recipient, a
 * URL or text, and an intent carrying one is refused. Each version takes only its own reasons and
 * target kinds:
 *
 * - v1: `review_requested`, about a v1 resource ref (`v: 1` on the target).
 * - v2 (FAC-408): also `project_created`, `work_item_changed`, `invoice_paid`, `invoice_overdue`,
 *   `deal_stage_changed` and `lead_proposed`, about the record its event names.
 * - v3 (FAC-409): also `review_reply_drafted` and `gate_approval_requested`. A gate approval
 *   request's target is the gate record (`project/gate-record`); ask the gate's approvers by its
 *   permission, such as `gate:approve`. Seeing the item is not approving: the approval is InferLab's.
 */
export type AttentionIntent = AttentionIntentV1 | AttentionIntentV2 | AttentionIntentV3;

export interface AttentionIntentV1 {
  v: 1;
  /** The committed event this is about (`inferlab.committed-event` eventId). */
  sourceEventId: string;
  reason: "review_requested";
  target: AttentionTargetRef;
  audience: AttentionAudience;
}

export interface AttentionIntentV2 {
  v: 2;
  /** The committed event this is about (`inferlab.committed-event` eventId). */
  sourceEventId: string;
  reason: "review_requested" | "project_created" | "work_item_changed" | "invoice_paid" | "invoice_overdue"
    | "deal_stage_changed" | "lead_proposed";
  target: AttentionEventTargetRef & {kind: Exclude<AttentionEventTargetRef["kind"], "review/reply-draft">};
  audience: AttentionAudience;
}

export interface AttentionIntentV3 {
  v: 3;
  /** The committed event this is about (`inferlab.committed-event` eventId). */
  sourceEventId: string;
  reason: AttentionIntentV2["reason"] | "review_reply_drafted" | "gate_approval_requested";
  target: AttentionEventTargetRef;
  audience: AttentionAudience;
}

/** The `env.ATTENTION` binding. */
export interface Attention {
  /**
   * Ask for attention. The host decides, from InferLab's current view, which of this workspace's
   * members are in the audience and can see the target, and gives each one item. Raising the same
   * intent again, from this gadget or another, changes nothing. Resolves once every recipient's
   * item is stored; on failure, raise it again. Refused when the intent is malformed, carries a key
   * the contract doesn't name, or is for a target or workspace this workspace may not raise
   * attention about, and when the deployment has no attention authority.
   */
  raise(intent: AttentionIntent): Promise<void>;
}
