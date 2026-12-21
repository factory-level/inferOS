import { env } from "cloudflare:workers";
import { createExecutionContext, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import server from "../src/server";
import { subjectAccountName } from "../src/account-subject";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage";
import { makeUserStorage } from "../src/storage-schema/user-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { discoveryDigest, signDiscovery, verifyDiscovery } from "../src/discovery-wire";
import type { DiscoveryIdentity } from "../src/discovery-native";

const config = {issuer: "https://ops.test", sourceIssuer: "https://os.test", viewerIssuer: "https://identity.test",
  sourceInstance: "test-os", proofOrigin: "https://ops.test", ownerKey: "native", audience: "authority",
  bindingAudience: "binding", proofAudience: "proof", tenantId: "tenant", environment: "test", branch: null,
  spaceIds: ["space", "second-space"]};
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const deployment = {...env, DISCOVERY_AUTHORITY: config, DISCOVERY_AUTHORITY_SECRET: secret};
const profile = (id: string) => ({type: "user" as const, id, name: "Native user"});
const pending = new Map<string, string>();
let allowed = true;

afterEach(async () => { vi.restoreAllMocks(); pending.clear(); allowed = true; await reset(); });

async function fixture() {
  const ctx = createExecutionContext();
  const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
  const id = subjectAccountName(viewer);
  const user = ctx.exports.UserDurableObject.getByName(id);
  await runInDurableObject(user, (_, state) => {
    const storage = makeUserStorage(state.storage); storage.created.put(true); storage.profile.put(profile(id));
  });
  const workspace = ctx.exports.OverseerDurableObject.getByName(crypto.randomUUID());
  await runInDurableObject(workspace, (instance, state) => {
    const storage = makeOverseerStorage(state.storage);
    storage.version.put(OVERSEER_STORAGE_VERSION); storage.ownerId.put(user.id.toString());
    storage.spaceId.put("space"); storage.spaceVersion.put(1);
    storage.gadgets.put({type: "gadget", id: 1, title: "Scratch app", created: new Date(), bindingName: "APP",
      commitId: "a".repeat(40), bindings: {}});
    vi.spyOn(instance["impl"], "initialize").mockImplementation(() => { throw new Error("Unexpected recovery"); });
    vi.spyOn(instance["impl"], "authorizeCollaborator").mockImplementation(() => { throw new Error("Unexpected open"); });
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://ops.test/knowledge/discovery-authority-proofs/native");
    expect(init?.redirect).toBe("manual");
    const raw = String(init?.body);
    const token = new Headers(init?.headers).get("authorization")!.slice(7);
    const claims = verifyDiscovery(token, secret) as {iss: string; aud: string; request_digest: string};
    expect(claims.iss).toBe(config.sourceIssuer); expect(claims.aud).toBe(config.proofAudience);
    expect(claims.request_digest).toBe(discoveryDigest(raw));
    const proof = JSON.parse(raw) as {v: number; jti: string; request_digest: string};
    const digest = pending.get(proof.jti); pending.delete(proof.jti);
    if (!allowed || digest !== proof.request_digest) return new Response(null, {status: 404});
    return Response.json({...proof, allowed: true});
  });
  const object = `${workspace.id}.1`;
  const inventory = {v: 1, source_instance: config.sourceInstance, action: "inventory", gadget_keys: [object], blueprint_keys: []};
  function request(body: object = inventory, options: {viewer?: typeof viewer; claims?: object; binding?: boolean; raw?: string} = {}) {
    const bytes = options.raw ?? JSON.stringify(body); const now = Math.floor(Date.now() / 1000); const jti = crypto.randomUUID();
    pending.set(jti, discoveryDigest(bytes));
    const token = signDiscovery(secret, {iss: config.issuer, aud: options.binding ? config.bindingAudience : config.audience,
      iat: now, exp: now + 30, jti, viewer: options.viewer ?? viewer, tenant_id: config.tenantId,
      space_id: "space", environment: "test", branch: null, request_digest: discoveryDigest(bytes),
      ...(options.binding ? {destination_write: true} : {}), ...options.claims});
    return new Request(`https://os.test/api/discovery-${options.binding ? "bindings" : "authority"}/v1`,
      {method: "POST", headers: {authorization: `Bearer ${token}`}, body: bytes});
  }
  const call = (req: Request) => server.fetch(req, deployment, ctx);
  return {ctx, viewer, id, user, workspace, object, inventory, request, call, fetch};
}

async function result(response: Response) {
  expect(response.headers.get("cache-control")).toBe("no-store");
  return await response.json() as {targets: DiscoveryIdentity[]; binding_version: number; error?: {code: string; binding_version?: number}};
}

async function publishedFixture() {
  const f = await fixture(); const id = "d".repeat(32);
  const kv = {put: vi.fn(async () => {}), delete: vi.fn(async () => {}), get: vi.fn(async () => null)};
  const metadata = {title: "Published", description: "Private", author: profile(f.id), created: new Date(0),
    lastUpdated: new Date(0), version: 1, bindings: {}};
  await runInDurableObject(f.workspace, async (instance) => {
    const impl = instance["impl"];
    impl.ownerId = f.user.id.toString();
    impl.env = {...impl.env, BLUEPRINTS: kv as unknown as KVNamespace};
    await impl.propagateBlueprint({id, metadata});
  });
  const bind = {v: 1, source_instance: config.sourceInstance, action: "bind-blueprint", blueprint_key: id, expected_binding_version: 0};
  const inventory = {...f.inventory, gadget_keys: [], blueprint_keys: [id]};
  return {...f, id, kv, metadata, bind, inventory};
}

const identityOf = (target: DiscoveryIdentity & {binding_version?: number}) => ({source: target.source,
  source_instance: target.source_instance, container_key: target.container_key, object_key: target.object_key,
  target: target.target, binding_version: target.binding_version ?? 1});

describe("pure native read visibility and deliberate open", () => {
  it.each(["owner", "build", "use", "private", "revoked", "wrong-gadget", "wrong-space"])(
    "checks actual current %s access without opening or changing native storage", async role => {
    const f = await fixture();
    const target = identityOf((await result(await f.call(f.request()))).targets[0]);
    const viewer = role === "owner" ? f.viewer : {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const id = subjectAccountName(viewer);
    await runInDurableObject(f.ctx.exports.UserDurableObject.getByName(id), (_, state) => {
      const storage = makeUserStorage(state.storage); storage.created.put(true); storage.profile.put(profile(id));
    });
    await runInDurableObject(f.workspace, (_, state) => {
      const storage = makeOverseerStorage(state.storage);
      if (!["owner", "private"].includes(role)) storage.collaborators.put({profile: profile(id), addedBy: [{type: "user",
        sharer: role === "revoked" ? "unreachable" : f.id, role: role === "build" ? "build" : "use", created: new Date(),
        ...(role === "build" ? {} : {gadgetId: role === "wrong-gadget" ? 99 : 1})}]});
    });
    const before = await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()]);
    const body = {v: 1, source_instance: config.sourceInstance, action: "visibility", identities: [target]};
    const options = {viewer, ...(role === "wrong-space" ? {claims: {space_id: "second-space"}} : {})};
    for (const action of ["visibility", "open", "visibility"]) {
      const response = await f.call(f.request({...body, action}, options)); expect(response.status).toBe(200);
      const targets = (await result(response)).targets;
      expect(targets).toHaveLength(["owner", "build", "use"].includes(role) ? 1 : 0);
      if (targets.length) expect(Object.keys(targets[0])).toEqual([
        "source", "source_instance", "container_key", "object_key", "target", "binding_version", "source_revision"]);
    }
    expect(await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()])).toEqual(before);
    if (role === "use") {
      expect((await result(await f.call(f.request(f.inventory, {viewer})))).targets).toEqual([]);
      expect((await f.call(f.request({v: 1, source_instance: config.sourceInstance, action: "submit",
        selection: {object_key: f.object, target: target.target}, persisted_identity: {
          source: target.source, source_instance: target.source_instance, container_key: target.container_key,
          object_key: target.object_key, target: target.target}}, {viewer}))).status).toBe(404);
    }
  });

  it("hides a private (unshared) app and keeps an excluded collaborator out, while a shared sibling stays visible", async () => {
    const f = await fixture();
    // A second, never-shared app in the same workspace.
    await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).gadgets.put({type: "gadget",
      id: 2, title: "Private app", created: new Date(), bindingName: "PRIVATE", commitId: "b".repeat(40), bindings: {}}));
    const keys = [f.object, `${f.workspace.id}.2`];
    const targets = (await result(await f.call(f.request({...f.inventory, gadget_keys: keys})))).targets.map(identityOf);
    expect(targets.map(t => t.object_key)).toEqual(keys);
    const reader = async (addedBy: object[]) => {
      const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()}; const id = subjectAccountName(viewer);
      await runInDurableObject(f.ctx.exports.UserDurableObject.getByName(id), (_, state) => {
        const s = makeUserStorage(state.storage); s.created.put(true); s.profile.put(profile(id));
      });
      await runInDurableObject(f.workspace, (_, state) =>
        makeOverseerStorage(state.storage).collaborators.put({profile: profile(id), addedBy: addedBy as never}));
      return viewer;
    };
    // Use grant on the shared sibling only: the private app is invisible to that collaborator.
    const sibling = await reader([{type: "user", sharer: f.id, role: "use", gadgetId: 1, created: new Date()}]);
    // Excluded collaborator: still listed on the workspace, but every share to them has been removed.
    const excluded = await reader([]);
    const before = await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()]);
    const body = {v: 1, source_instance: config.sourceInstance, identities: targets};
    for (const action of ["visibility", "open"]) {
      const visible = async (viewer?: typeof sibling) =>
        (await result(await f.call(f.request({...body, action}, viewer ? {viewer} : {})))).targets.map(t => t.object_key);
      expect(await visible()).toEqual(keys);
      expect(await visible(sibling)).toEqual([f.object]);
      expect(await visible(excluded)).toEqual([]);
    }
    // Neither reader can enumerate, and nothing in native storage changed.
    for (const viewer of [sibling, excluded])
      expect((await result(await f.call(f.request({...f.inventory, gadget_keys: keys}, {viewer})))).targets).toEqual([]);
    expect(await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()])).toEqual(before);
  });

  it("rechecks native revocation, binding and exact identity between query and open", async () => {
    const f = await fixture(); const target = identityOf((await result(await f.call(f.request()))).targets[0]);
    const body = {v: 1, source_instance: config.sourceInstance, action: "open", identities: [target]};
    expect((await result(await f.call(f.request(body)))).targets).toHaveLength(1);
    for (const change of [{container_key: "a".repeat(64)}, {binding_version: 2}, {source_instance: "another-os"}])
      expect((await result(await f.call(f.request({...body, identities: [{...target, ...change}]})))).targets).toEqual([]);
    await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).spaceId.put("second-space"));
    expect((await result(await f.call(f.request(body)))).targets).toEqual([]);
    allowed = false;
    expect((await f.call(f.request(body))).status).toBe(404);
  });

  it("answers a Space member who never opened InferOS exactly as one who may see nothing (FAC-487 finding 9)", async () => {
    const f = await fixture();
    const target = identityOf((await result(await f.call(f.request()))).targets[0]);
    // A known account with no share, and a centrally proven viewer InferOS has never seen.
    const stranger = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const strangerId = subjectAccountName(stranger);
    await runInDurableObject(f.ctx.exports.UserDurableObject.getByName(strangerId), (_, state) => {
      const s = makeUserStorage(state.storage); s.created.put(true); s.profile.put(profile(strangerId));
    });
    const unknown = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const before = await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()]);
    for (const action of ["visibility", "open"]) {
      const body = {v: 1, source_instance: config.sourceInstance, action, identities: [target]};
      const answers = [];
      for (const viewer of [stranger, unknown]) {
        const response = await f.call(f.request(body, {viewer}));
        answers.push({status: response.status, body: await result(response)});
      }
      // Same status, same bytes: the answer can't tell "never opened InferOS" from "no access".
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[1].status).toBe(200);
      expect(answers[1].body.targets).toEqual([]);
    }
    // Reading as an unknown viewer creates no account and changes no native storage.
    expect(await f.ctx.exports.UserDurableObject.getByName(subjectAccountName(unknown)).whoamiIfExists()).toBeNull();
    expect(await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()])).toEqual(before);
    // Enumeration, authoring and a central denial still refuse an unknown viewer.
    expect((await f.call(f.request(f.inventory, {viewer: unknown}))).status).toBe(404);
    expect((await f.call(f.request({v: 1, source_instance: config.sourceInstance, action: "edit",
      selection: {object_key: f.object, target: target.target}, persisted_identity: null}, {viewer: unknown}))).status).toBe(404);
    allowed = false;
    expect((await f.call(f.request({v: 1, source_instance: config.sourceInstance, action: "visibility",
      identities: [target]}, {viewer: unknown}))).status).toBe(404);
  });

  it("revokes a first-time use reader between query and open and rejects a moved-back binding", async () => {
    const f = await fixture();
    const target = identityOf((await result(await f.call(f.request()))).targets[0]);
    const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const id = subjectAccountName(viewer);
    await runInDurableObject(f.ctx.exports.UserDurableObject.getByName(id), (_, state) => {
      const s = makeUserStorage(state.storage); s.created.put(true); s.profile.put(profile(id));
    });
    await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).collaborators.put({
      profile: profile(id), addedBy: [{type: "user", sharer: f.id, role: "use", gadgetId: 1, created: new Date()}]}));
    const body = {v: 1, source_instance: config.sourceInstance, action: "visibility", identities: [target]};
    expect((await result(await f.call(f.request(body, {viewer})))).targets).toHaveLength(1);
    await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).collaborators.delete(id));
    expect((await result(await f.call(f.request({...body, action: "open"}, {viewer})))).targets).toEqual([]);
    await runInDurableObject(f.workspace, (_, state) => {
      const s = makeOverseerStorage(state.storage); s.spaceId.put("second-space"); s.spaceVersion.put(2);
      s.spaceId.put("space"); s.spaceVersion.put(3);
    });
    expect((await result(await f.call(f.request(body)))).targets).toEqual([]);
  });

  it("keeps MCP owner reads pure and refuses unavailable collaborator provider proof", async () => {
    const f = await fixture();
    const target = identityOf((await result(await f.call(f.request()))).targets[0]);
    const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const id = subjectAccountName(viewer);
    await runInDurableObject(f.ctx.exports.UserDurableObject.getByName(id), (_, state) => {
      const s = makeUserStorage(state.storage); s.created.put(true); s.profile.put(profile(id));
    });
    await runInDurableObject(f.workspace, (instance, state) => {
      const s = makeOverseerStorage(state.storage);
      s.collaborators.put({profile: profile(id), addedBy: [{type: "user", sharer: f.id, role: "build", created: new Date()}]});
      s.gatekeepers.put({id: 2, class: null!, creationSpec: {type: "gatekeeper", vendorId: "mcp",
        resourceUrl: "https://private.test", typeUrlPattern: "https://*"}});
      vi.spyOn(instance["impl"], "ensureObserver").mockImplementation(() => {throw new Error("Unexpected observer");});
      vi.spyOn(instance["impl"], "getGatekeeperFacet").mockImplementation(() => {throw new Error("Unexpected provider");});
    });
    const body = {v: 1, source_instance: config.sourceInstance, action: "visibility", identities: [target]};
    for (const action of ["visibility", "open"]) {
      expect((await result(await f.call(f.request({...body, action})))).targets).toHaveLength(1);
      expect((await f.call(f.request({...body, action}, {viewer}))).status).toBe(503);
    }
    expect(f.fetch).toHaveBeenCalledTimes(5);
  });

  it("opens a separately published Blueprint for a mapped reader without installing it or granting editing", async () => {
    const f = await publishedFixture();
    expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(200);
    const target = identityOf((await result(await f.call(f.request(f.inventory)))).targets[0]);
    const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()}; const id = subjectAccountName(viewer);
    const reader = f.ctx.exports.UserDurableObject.getByName(id);
    await runInDurableObject(reader, (_, state) => {const s = makeUserStorage(state.storage); s.created.put(true); s.profile.put(profile(id));});
    const before = await runInDurableObject(reader, (_, state) => [...state.storage.kv.list()]);
    const body = {v: 1, source_instance: config.sourceInstance, action: "open", identities: [target]};
    expect((await result(await f.call(f.request(body, {viewer})))).targets).toHaveLength(1);
    expect((await f.call(f.request({...f.bind, expected_binding_version: 1}, {viewer, binding: true}))).status).toBe(404);
    expect(await runInDurableObject(reader, (_, state) => [...state.storage.kv.list()])).toEqual(before);
    await f.user.deleteBlueprint(f.id);
    expect((await result(await f.call(f.request(body, {viewer})))).targets).toEqual([]);
  });
});
