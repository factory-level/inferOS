import { type AddressScope, reference, sameScope, utc } from "./address-catalog";
import type { AddressInventoryRow } from "./address-gatekeeper";
import type { AddressReceipt } from "./address-policy";

export type AddressRegistration = Pick<AddressInventoryRow,
  "provider" | "connectionId" | "generation" | "transport" | "operation" | "effect" | "tool" |
  "approvals" | "enabled" | "disabledReason" | "available" | "expiresAt"
> & { grantOwner: string; roles: string[] };
export type AddressRegistry = AddressScope & { version: 1; readAt: string; routes: AddressRegistration[] };
type Route = Pick<AddressReceipt, "provider" | "connectionId" | "generation" | "transport" | "operation" | "effect">;
export type AddressObservedCall = Route & AddressScope & Pick<AddressReceipt,
  "callId" | "principalId" | "actor" | "taskId" | "turnId">;

const keyOf = (row: Route) => JSON.stringify([
  row.provider, row.connectionId, row.generation, row.transport, row.operation, row.effect,
]);

/** An agent and its delegator can share a personal connection, never another owner's grants. */
export function registryFor(scope: AddressScope, rows: AddressInventoryRow[], now: number): AddressRegistry {
  const entries = new Map<string, AddressRegistration>();
  for (const row of rows) {
    const { provider, connectionId, generation, transport, operation, effect, approvals, grantOwner, expiresAt } = row;
    if (!grantOwner || !utc(expiresAt)) throw new Error("Unverified inventory subject.");
    const key = keyOf(row);
    const existing = entries.get(key);
    if (existing && existing.grantOwner !== grantOwner) throw new Error("Conflicting connection ownership.");
    const allowed = row.enabled && row.reason === "permitted";
    const enabled = allowed || existing?.enabled === true;
    const expiration = existing?.expiresAt;
    // Use the shortest live grant lifetime when multiple sessions refer to the same route.
    const keep = expiration && (existing.enabled && !allowed ||
      existing.enabled === allowed && Date.parse(expiration) <= Date.parse(expiresAt));
    entries.set(key, {
      provider, connectionId, generation, transport, operation, effect, approvals, grantOwner, enabled,
      ...(row.tool && { tool: row.tool }),
      ...(!enabled && { disabledReason: row.disabledReason ?? existing?.disabledReason ?? row.reason }),
      expiresAt: keep ? expiration : expiresAt,
      available: (allowed && row.available) || existing?.available === true,
      roles: [...new Set([...(existing?.roles ?? []), ...row.roles])].toSorted(),
    });
  }
  return { companyId: scope.companyId, spaceId: scope.spaceId, environment: scope.environment,
    version: 1, readAt: new Date(now).toISOString(), routes: [...entries.values()] };
}

/** Compare an independently captured API/MCP window with the matching protected trace.
 * Return counts and trusted registrations only. Never echo a caller-supplied operation or id. */
export function compareTraffic(registry: AddressRegistry, observed: readonly AddressObservedCall[],
                               receipts: readonly AddressReceipt[]) {
  const routes = new Map(registry.routes.map(row => [keyOf(row), row]));
  const pending = new Map<string, AddressReceipt>();
  const decisions = new Set<string>();
  const seen = new Set<string>();
  const covered = new Set<string>();
  let duplicates = 0, unmapped = 0, missing = 0, inconsistent = 0, vetoes = 0, failures = 0;
  for (const receipt of receipts) {
    if (decisions.has(receipt.decisionId) || pending.has(receipt.callId)) duplicates++;
    else {
      decisions.add(receipt.decisionId);
      pending.set(receipt.callId, receipt);
    }
  }
  for (const call of observed) {
    if (seen.has(call.callId)) { duplicates++; continue; }
    seen.add(call.callId);
    const key = keyOf(call);
    const row = routes.get(key);
    if (!row || !sameScope(registry, call)) unmapped++;
    const receipt = pending.get(call.callId);
    if (!receipt) { missing++; continue; }
    pending.delete(call.callId);
    if (!row || !sameScope(registry, call)) continue;
    if (!reference(call.callId) || !reference(receipt.decisionId) || keyOf(receipt) !== key || !sameScope(receipt, call)
        || receipt.principalId !== call.principalId || receipt.actor !== call.actor
        || receipt.taskId !== call.taskId || receipt.turnId !== call.turnId || !utc(receipt.at)) {
      inconsistent++;
    } else if (receipt.decision === "allow") {
      if (!row.enabled || row.grantOwner !== call.principalId || !row.roles.includes(call.actor)
          || (row.expiresAt && Date.parse(receipt.at) >= Date.parse(row.expiresAt))
          || receipt.source !== "allow" || receipt.reason !== "permitted" || !reference(receipt.revision)) {
        inconsistent++;
      } else covered.add(key);
    } else if (receipt.decision !== "deny" || receipt.reason === "permitted" ||
               (receipt.reason === "source_veto" && receipt.source !== "deny")) inconsistent++;
    else if (receipt.reason === "source_veto") vetoes++;
    else if (receipt.source === "error" || ["authority_error", "invalid_result", "cancelled"].includes(receipt.reason)) {
      failures++;
    }
  }
  const untested = registry.routes.filter(row => row.enabled && !covered.has(keyOf(row)));
  const unmatchedDecisions = pending.size;
  return {
    complete: observed.length > 0 && !duplicates && !unmapped && !missing && !inconsistent &&
      !failures && !unmatchedDecisions && !untested.length,
    observed: observed.length, matchedRoutes: covered.size, vetoes, failures, duplicates, unmapped, missing, inconsistent,
    unmatchedDecisions, untested,
  };
}
