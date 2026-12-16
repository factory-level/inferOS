import type { UserDirectoryRecord } from "@gadgets/workshop-shared/api";
import type { DiscoveryEditorAuditEvent } from "@gadgets/workshop-shared/discovery-editor";
import { subjectAccountName } from "./account-subject.js";

/**
 * Names the people in a discovery entry's audit trail. InferOps records the InferLab principal,
 * which is the subject of that person's InferOS account under the sign-in's issuer, so the account
 * name is derived, never trusted from the event. Service accounts and system work stay unnamed, as
 * does anyone without a profile here. `lookup` is null when the admin turned user search off: the
 * trail then shows no names, just as the collaborator search shows none.
 */
export async function nameDiscoveryActors(
  issuer: string,
  events: DiscoveryEditorAuditEvent[],
  lookup: ((accounts: string[]) => Promise<UserDirectoryRecord[]>) | null,
): Promise<DiscoveryEditorAuditEvent[]> {
  const accounts = new Map(events.filter(e => e.actorType === "user")
    .map(e => [e.actor, subjectAccountName({ issuer, subject: e.actor })]));
  const names = new Map(accounts.size && lookup
    ? (await lookup([...accounts.values()])).map(record => [record.id, record.name])
    : []);
  return events.map(e => ({
    ...e,
    actorName: e.actorType === "user" ? names.get(accounts.get(e.actor)!) ?? null : null,
  }));
}
