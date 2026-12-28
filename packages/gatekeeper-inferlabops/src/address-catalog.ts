// Address capabilities are a subset of the existing vendor. The caller never picks its
// transport, effect, credentials, or the acting principal by including them in tool arguments.
import type { McpTool } from "@gadgets/mcp-shared/client";
import { classifyTool } from "@gadgets/mcp-shared/tools";
import { INFERCRM_TOOLS } from "./infercrm-tools";

export type AddressActor = "human" | "agent" | "wiki" | "service";
export type AddressEffect = "discover" | "read" | "propose" | "approve" | "execute" | "manage";
export type AddressScope = Readonly<{ companyId: string; spaceId: string; environment: "local" }>;
export type AddressRevision = string | number;
export type MaybePromise<T> = T | Promise<T>;

/** Resolved by the host from a live session. Never deserialized from tool arguments. */
export type AddressContext = AddressScope & Readonly<{
  principalId: string;
  sessionId: string;
  connectionId: string;
  generation: number;
  actor: AddressActor;
  turnId: string;
  taskId?: string;
  bindingGeneration?: number;
  grantGeneration?: number;
  runId?: string;
  callId?: string;
  parentRunId?: string;
  parentCallId?: string;
  mode?: "ask" | "interactive";
}>;

/** Independent, current state from identity, the connection and (for an agent) its active task. */
export type AddressAuthority = AddressScope & {
  principalId: string;
  sessionId: string;
  connectionId: string;
  actor: AddressActor;
  generation: number;
  active: boolean;
  /** A soft disable hides discovery. Revocation must also invalidate active or generation. */
  available?: boolean;
  expiresAt: string;
  grantOwnerId: string;
  grantGeneration: number;
  grants: readonly string[];
  connectionGrants: readonly string[];
  denies?: readonly string[];
  taskId?: string;
  bindingGeneration?: number;
  delegatedGrants?: readonly string[];
  taskGrants?: readonly string[];
  serviceGrants?: readonly string[];
  reviewer?: boolean;
  roles?: readonly string[];
};

export type AddressOperationSpec = Readonly<{
  provider: string;
  transport: "api" | "mcp";
  effect: AddressEffect;
  actors: readonly AddressActor[];
  tool?: McpTool;
}>;

const human = ["human"] as const;
const readers = ["human", "agent", "wiki", "service"] as const;
const personal = ["human", "agent"] as const;

function api(provider: string, effect: AddressEffect, actors: readonly AddressActor[] = human): AddressOperationSpec {
  return Object.freeze({ provider, transport: "api", effect, actors: Object.freeze(actors) });
}

function crm(name: "crm_company_get" | "crm_contact_get"): AddressOperationSpec {
  const contact = name === "crm_contact_get";
  const ref = { type: "string", minLength: 1, maxLength: 256 };
  const tool: McpTool = {
    name,
    description: contact ? "Read the current verified primary contact for a visit." :
      "Read the company verified for a visit.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        locationId: ref, visitId: ref,
        ...(contact ? { relationshipRevision: { type: "integer", minimum: 0 } } : {}),
      },
      required: contact ? ["locationId", "visitId", "relationshipRevision"] : ["locationId", "visitId"],
      additionalProperties: false,
    },
  };
  if (!INFERCRM_TOOLS.includes(name) || classifyTool(tool, "byo").mode !== "read") {
    throw new Error("Unsupported InferCRM capability.");
  }
  Object.freeze(tool.annotations);
  return Object.freeze({ provider: "InferCRM", transport: "mcp", effect: "read",
    actors: Object.freeze(personal), tool: Object.freeze(tool) });
}

/** Installed handlers and the current per-person grants are separate from this ceiling. */
export const ADDRESS_OPERATIONS = Object.freeze({
  "model.complete": api("Inference", "read", readers),
  "model.embed": api("Inference", "read", readers),
  "map.tile": api("InferWork", "read", personal),
  "answer.read": api("InferWork", "read"),
  "personal.consent": api("InferAgent", "manage"),
  "personal.prepare": api("InferAgent", "execute"),
  "agent.investigate": api("InferAgent", "execute"),
  "catalog.search": api("InferWork", "discover", readers),
  "catalog.promote": api("InferWork", "manage"),
  "workshop.author": api("InferOS", "execute"),
  "workshop.publish": api("InferOS", "execute"),
  "workshop.read": api("InferOS", "read", readers),
  "workshop.select": api("InferOS", "manage"),
  "workshop.withdraw": api("InferOS", "manage"),
  "roads.read": api("InferOS", "read", ["human", "agent", "service"]),
  "roads.edit": api("InferOS", "execute"),
  "location.resolve": api("InferOps", "read", readers),
  "visit.read": api("InferOps", "read", ["human", "agent", "service"]),
  "visit.reschedule": api("InferOps", "execute"),
  "route.compute": api("InferOps", "read", ["human", "agent", "service"]),
  "crm.company.read": crm("crm_company_get"),
  "crm.contact.read": crm("crm_contact_get"),
  "crm.primary.edit": api("InferCRM", "execute"),
  "knowledge.search": api("InferMind", "discover", readers),
  "knowledge.read": api("InferMind", "read", readers),
  "knowledge.propose": api("InferMind", "propose", ["human", "wiki"]),
  "knowledge.review": api("InferMind", "approve"),
  "knowledge.publish": api("InferMind", "execute"),
  "wiki.draft": api("InferMind", "propose", ["wiki"]),
  "access.manage": api("InferOps", "manage"),
  "events.view": api("InferOS", "read"),
  "events.manage": api("InferOS", "manage"),
  "events.replay": api("InferOS", "manage"),
  "events.receive": api("InferOS", "execute", ["service"]),
});
export type AddressOperation = keyof typeof ADDRESS_OPERATIONS;

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function reference(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(value)
    && !value.includes("//");
}

export function sequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function revision(value: unknown): value is AddressRevision {
  return sequence(value) || reference(value);
}

export function utc(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

export function sameScope(a: AddressScope, b: AddressScope): boolean {
  return a.environment === "local" && b.environment === "local"
    && a.companyId === b.companyId && a.spaceId === b.spaceId;
}
