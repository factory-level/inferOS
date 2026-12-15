import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type { DiscoveryEditorAuditEvent } from "@gadgets/workshop-shared/discovery-editor";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import { subjectAccountName } from "../src/account-subject.js";
import { nameDiscoveryActors } from "../src/discovery-actors.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
  }
}

const issuer = "https://identity.test";
const event = (actor: string, actorType: DiscoveryEditorAuditEvent["actorType"] = "user") => ({
  id: crypto.randomUUID(),
  action: "submitted" as const,
  actorType,
  actor,
  actorName: null,
  revision: 1,
  generation: 0,
  requestedRevision: 1,
  failureReason: null,
  at: "2026-12-15T00:00:00.000Z",
});
const ada = "00000000-0000-4000-8000-0000000000a1",
  bob = "00000000-0000-4000-8000-0000000000b1",
  robot = "00000000-0000-4000-8000-0000000000c1";

it("names people from the directory by their derived InferOS account, never service or system actors", async () => {
  const directory = env.TEST_USER_DIRECTORY.getByName(crypto.randomUUID());
  await directory.syncUser({ id: subjectAccountName({ issuer, subject: ada }), name: "Ada Lovelace" }, 0);
  // The same principal under another issuer is another person.
  await directory.syncUser({ id: subjectAccountName({ issuer: "https://other.test", subject: bob }), name: "Not Bob" }, 0);
  const lookup = vi.fn((accounts: string[]) => directory.namesOf(accounts));
  const named = await nameDiscoveryActors(issuer, [
    event(ada), event(bob), event(ada), event(robot, "service_account"), event(robot, "system"),
  ], lookup);
  expect(named.map(e => e.actorName)).toEqual(["Ada Lovelace", null, "Ada Lovelace", null, null]);
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup.mock.calls[0]![0]).toEqual([
    subjectAccountName({ issuer, subject: ada }), subjectAccountName({ issuer, subject: bob })]);
});

it("shows no names, and asks nothing, when user search is off or no person acted", async () => {
  const lookup = vi.fn(async () => [{ id: subjectAccountName({ issuer, subject: ada }), name: "Ada" }]);
  expect((await nameDiscoveryActors(issuer, [event(ada)], null)).map(e => e.actorName)).toEqual([null]);
  expect((await nameDiscoveryActors(issuer, [event(robot, "system")], lookup))
    .map(e => e.actorName)).toEqual([null]);
  expect(lookup).not.toHaveBeenCalled();
});
