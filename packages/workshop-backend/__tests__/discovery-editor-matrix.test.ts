// FAC-482 permission matrix: every way an app comes to exist (scratch, Blueprint template instance,
// imported upload, agent-created) against every native role, including a build collaborator who has
// never opened the workspace. Native sharing decides; nothing here enrolls, opens or writes.
import { env } from "cloudflare:workers";
import { createExecutionContext, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import server from "../src/server";
import { subjectAccountName } from "../src/account-subject";
import { makeOverseerStorage, type GadgetRecord } from "../src/storage-schema/overseer-storage";
import { makeUserStorage } from "../src/storage-schema/user-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { discoveryDigest, signDiscovery } from "../src/discovery-wire";

const config = {issuer: "https://ops.test", sourceIssuer: "https://os.test", viewerIssuer: "https://identity.test",
  sourceInstance: "test-os", proofOrigin: "https://ops.test", ownerKey: "native", audience: "authority",
  bindingAudience: "binding", proofAudience: "proof", tenantId: "tenant", environment: "test", branch: null,
  spaceIds: ["space"]};
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const deployment = {...env, DISCOVERY_AUTHORITY: config, DISCOVERY_AUTHORITY_SECRET: secret};
const profile = (id: string) => ({type: "user" as const, id, name: "Native user"});

afterEach(async () => { vi.restoreAllMocks(); await reset(); });

// Every origin leaves its own trace on the record; only `pending` (an agent's unaccepted creation)
// keeps an app out of discovery.
const origins: Record<string, Partial<GadgetRecord>> = {
  scratch: {upstream: {}},
  template: {upstream: {blueprintId: "b".repeat(32), commitId: "c".repeat(40)}},
  imported: {upstream: {blueprintId: "e".repeat(32)}},
  "agent-created": {},
  "agent-pending": {pending: {chatId: 1}, commitId: undefined},
};
const roles = ["owner", "build-never-opened", "use", "revoked"] as const;
type Role = typeof roles[number];

async function fixture(origin: Partial<GadgetRecord>, role: Role) {
  const ctx = createExecutionContext();
  const ownerViewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
  const ownerId = subjectAccountName(ownerViewer);
  const owner = ctx.exports.UserDurableObject.getByName(ownerId);
  await runInDurableObject(owner, (_, state) => {
    const storage = makeUserStorage(state.storage); storage.created.put(true); storage.profile.put(profile(ownerId));
  });
  const viewer = role === "owner" ? ownerViewer : {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
  const viewerId = subjectAccountName(viewer);
  const user = ctx.exports.UserDurableObject.getByName(viewerId);
  if (role !== "owner") await runInDurableObject(user, (_, state) => {
    const storage = makeUserStorage(state.storage); storage.created.put(true); storage.profile.put(profile(viewerId));
  });
  const workspace = ctx.exports.OverseerDurableObject.getByName(crypto.randomUUID());
  await runInDurableObject(workspace, (instance, state) => {
    const storage = makeOverseerStorage(state.storage);
    storage.version.put(OVERSEER_STORAGE_VERSION); storage.ownerId.put(owner.id.toString());
    storage.spaceId.put("space"); storage.spaceVersion.put(1);
    storage.gadgets.put({type: "gadget", id: 1, title: "App", created: new Date(), bindingName: "APP",
      commitId: "a".repeat(40), bindings: {}, ...origin} as GadgetRecord);
    if (role !== "owner") storage.collaborators.put({profile: profile(viewerId), addedBy: [{type: "user",
      sharer: role === "revoked" ? "missing-grant-parent" : ownerId, role: role === "use" ? "use" : "build",
      created: new Date(), ...(role === "use" ? {gadgetId: 1} : {})}]});
    // Admission must be a pure read: recovering or opening the workspace would fail the test.
    vi.spyOn(instance["impl"], "initialize").mockImplementation(() => { throw new Error("Unexpected recovery"); });
    vi.spyOn(instance["impl"], "authorizeCollaborator").mockImplementation(() => { throw new Error("Unexpected open"); });
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    // The only outbound call admission may make is the one-use central proof.
    expect(String(url)).toBe("https://ops.test/knowledge/discovery-authority-proofs/native");
    const proof = JSON.parse(String(init?.body)) as {v: number; jti: string; request_digest: string};
    return Response.json({...proof, allowed: true});
  });
  const object = `${workspace.id}.1`;
  const inventory = (viewerOverride = viewer) => {
    const bytes = JSON.stringify({v: 1, source_instance: config.sourceInstance, action: "inventory",
      gadget_keys: [object], blueprint_keys: []});
    const now = Math.floor(Date.now() / 1000);
    const token = signDiscovery(secret, {iss: config.issuer, aud: config.audience, iat: now, exp: now + 30,
      jti: crypto.randomUUID(), viewer: viewerOverride, tenant_id: config.tenantId, space_id: "space",
      environment: "test", branch: null, request_digest: discoveryDigest(bytes)});
    return server.fetch(new Request("https://os.test/api/discovery-authority/v1",
      {method: "POST", headers: {authorization: `Bearer ${token}`}, body: bytes}), deployment, ctx);
  };
  // The editor bridge reads the deployment's source instance from the Overseer's own env.
  const admit = (editing: boolean) => runInDurableObject(workspace, instance => {
    Object.assign(instance, {env: {...instance["env"], DISCOVERY_AUTHORITY: config, DISCOVERY_AUTHORITY_SECRET: secret}});
    return instance.getDiscoveryEditorSpace(viewerId, 1, editing).then(() => true, () => false);
  });
  const snapshot = async () => ({
    workspace: await runInDurableObject(workspace, (_, state) => [...state.storage.kv.list()]),
    user: await runInDurableObject(user, (_, state) => [...state.storage.kv.list()]),
  });
  return {workspace, viewerId, ownerId, inventory, admit, snapshot, fetch};
}

const targets = async (response: Response) => {
  expect(response.status).toBe(200);
  return (await response.json() as {targets: unknown[]}).targets.length;
};

describe("discovery editor permission matrix", () => {
  const cases = Object.keys(origins).flatMap(origin => roles.map(role => ({origin, role})));
  it.each(cases)("$origin app, $role viewer: native sharing decides with no enrollment", async ({origin, role}) => {
    const f = await fixture(origins[origin]!, role);
    const before = await f.snapshot();
    const shareable = origin !== "agent-pending";
    const builder = role === "owner" || role === "build-never-opened";
    // Selecting and authoring (Manage discovery) needs build access to an accepted app.
    expect(await f.admit(true)).toBe(shareable && builder);
    // "Search this Space" also admits a use grant, never a revoked one.
    expect(await f.admit(false)).toBe(shareable && (builder || role === "use"));
    // The owner-facing inventory InferOps uses to verify a selection agrees.
    expect(await targets(await f.inventory())).toBe(shareable && builder ? 1 : 0);
    // Pure reads: no native write, no workspace membership created for the never-opened editor.
    expect(await f.snapshot()).toEqual(before);
    for (const [url] of f.fetch.mock.calls)
      expect(String(url)).toBe("https://ops.test/knowledge/discovery-authority-proofs/native");
  });

  it("stops admitting a never-opened editor as soon as native sharing revokes them", async () => {
    const f = await fixture(origins.template!, "build-never-opened");
    expect(await f.admit(true)).toBe(true);
    expect(await targets(await f.inventory())).toBe(1);
    await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).collaborators.delete(f.viewerId));
    expect(await f.admit(true)).toBe(false);
    expect(await f.admit(false)).toBe(false);
    expect(await targets(await f.inventory())).toBe(0);
  });
});
