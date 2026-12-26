import { env } from "cloudflare:workers";
import { createExecutionContext, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import server from "../src/server";
import { workshopStorage } from "../src/dispatch/worker-storage";
import { widgetReference } from "@gadgets/workshop-shared/dispatch";
import { dispatchFixture } from "./dispatch-fixture";
import { subjectAccountName } from "../src/account-subject";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage";
import { makeUserStorage } from "../src/storage-schema/user-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { discoveryDigest, signDiscovery, verifyDiscovery } from "../src/discovery-wire";
import type { DiscoveryIdentity } from "../src/discovery-native";
import { UserDurableObject } from "../src/user";
import { AdminSettings } from "../src/admin-settings";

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

describe("pure authenticated discovery authority", () => {
  it("authenticates exact UTF-8 bytes without BOM or whitespace normalization", async () => {
    const f = await fixture();
    for (const prefix of [new Uint8Array([239, 187, 191]), new TextEncoder().encode(" ")]) {
      const request = f.request(); const body = new TextEncoder().encode(await request.clone().text());
      const mutated = new Uint8Array(prefix.length + body.length); mutated.set(prefix); mutated.set(body, prefix.length);
      expect((await f.call(new Request(request, {method: "POST", body: mutated}))).status).toBe(401);
    }
    expect((await f.call(new Request(f.request(), {method: "POST", body: new Uint8Array([255])}))).status).toBe(503);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("rejects credentials before reading an unending body and honors request cancellation", async () => {
    const f = await fixture(); const cancelled = vi.fn(() => new Promise<void>(() => {}));
    const stream = () => new ReadableStream<Uint8Array>({cancel: cancelled});
    expect((await f.call(new Request("https://os.test/api/discovery-authority/v1", {method: "POST", body: stream()}))).status).toBe(401);
    const controller = new AbortController();
    const response = f.call(new Request(f.request(), {method: "POST", body: stream(), signal: controller.signal}));
    controller.abort();
    expect((await response).status).toBe(503);
    expect(cancelled).toHaveBeenCalledTimes(1); // Never waits for cancellation completion.
    expect((await f.call(new Request(f.request(), {signal: controller.signal}))).status).toBe(503);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("bounds stalled and trickling bodies plus late central proof by the whole-request deadline", async () => {
    const f = await fixture();
    const cancelled = vi.fn(() => new Promise<void>(() => {}));
    const stalled = new ReadableStream<Uint8Array>({cancel: cancelled});
    let drip: ReturnType<typeof setInterval>;
    const trickle = new ReadableStream<Uint8Array>({
      start(controller) {drip = setInterval(() => controller.enqueue(new TextEncoder().encode(" ")), 100);},
      cancel() {clearInterval(drip); return cancelled();},
    });
    const late = Promise.withResolvers<Response>(); f.fetch.mockImplementation(() => late.promise);
    const started = Date.now();
    try {
      const responses = await Promise.all([f.call(new Request(f.request(), {method: "POST", body: stalled})),
        f.call(new Request(f.request(), {method: "POST", body: trickle})), f.call(f.request())]);
      expect(responses.map(response => response.status)).toEqual([503, 503, 503]);
      expect(Date.now() - started).toBeLessThan(10000);
      expect(cancelled).toHaveBeenCalledTimes(2);
    } finally {clearInterval(drip!); late.resolve(new Response(null, {status: 404}));}
  // The request deadline is eight seconds, so the test needs more than vitest's 5 s default.
  }, 15_000);

  it("forwards callback cancellation and does not dispatch a binding after aborted proof", async () => {
    const f = await publishedFixture(); const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>(); const controller = new AbortController();
    const fetch = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url, init) => {
      entered.resolve(); await resume.promise;
      expect(init?.signal?.aborted).toBe(true);
      return fetch(url, init);
    });
    const response = f.call(new Request(f.request(f.bind, {binding: true}), {signal: controller.signal}));
    await entered.promise; controller.abort();
    expect((await response).status).toBe(503); resume.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    const owner = await f.user.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id);
    expect(owner?.version).toBe(0);
    expect(await f.user.bindDiscoveryBlueprint(subjectAccountName(f.viewer), f.id,
      {source_instance: config.sourceInstance, tenant_id: "tenant", space_id: "space", environment: "test", branch: null},
      0, owner!.epoch, "uncommitted.1.0", Date.now() - 1, owner!.publication)).toEqual({error: "AUTHORITY_UNAVAILABLE"});
    expect((await f.user.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id))?.version).toBe(0);
  });

  it("does not claim rollback after dispatched binding commits; retries reauthorize with CAS", async () => {
    const f = await publishedFixture(); const controller = new AbortController();
    // Commit wins first. Model the caller abandoning its response without reading its body.
    // Pausing a remote RPC response across caller abort crashes this workerd test runtime;
    // that unsupported probe is retained in the external correction evidence, not hidden here.
    const response = await f.call(new Request(f.request(f.bind, {binding: true}), {signal: controller.signal}));
    expect(response.status).toBe(200); controller.abort();
    expect((await f.user.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id))?.version).toBe(1);
    expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(409);
    expect((await f.call(f.request({...f.bind, expected_binding_version: 1}, {binding: true}))).status).toBe(200);
  });

  it("selects an unopened scratch app with no storage mutation or normal recovery", async () => {
    const f = await fixture();
    const before = await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()]);
    const response = await f.call(f.request()); expect(response.status).toBe(200);
    expect((await result(response)).targets).toMatchObject([{source: "inferos", object_key: f.object,
      container_key: f.workspace.id.toString(), target: {kind: "app", key: "root", parameters: {}}}]);
    expect(await runInDurableObject(f.workspace, (_, state) => [...state.storage.kv.list()])).toEqual(before);
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["build", "use", "revoked", "private"])("checks current native %s sharing without enrollment", async role => {
    const f = await fixture(); const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const id = subjectAccountName(viewer); const user = f.ctx.exports.UserDurableObject.getByName(id);
    await runInDurableObject(user, (_, state) => {
      const storage = makeUserStorage(state.storage); storage.created.put(true); storage.profile.put(profile(id));
    });
    await runInDurableObject(f.workspace, (_, state) => {
      const storage = makeOverseerStorage(state.storage);
      if (role !== "private") storage.collaborators.put({profile: profile(id), addedBy: [{type: "user",
        sharer: role === "revoked" ? "missing-grant-parent" : f.id, role: role === "use" ? "use" : "build",
        created: new Date(), ...(role === "use" ? {gadgetId: 1} : {})}]});
    });
    const response = await f.call(f.request(f.inventory, {viewer})); expect(response.status).toBe(200);
    expect((await result(response)).targets).toHaveLength(role === "build" ? 1 : 0);
  });

  it("omits wrong-Space and pending sources and does not inspect unrelated raw records", async () => {
    const f = await fixture();
    expect((await result(await f.call(f.request(f.inventory, {claims: {space_id: "second-space"}})))).targets).toEqual([]);
    const before = await result(await f.call(f.request()));
    await runInDurableObject(f.workspace, (_, state) => {
      const storage = makeOverseerStorage(state.storage);
      for (let id = 2; id <= 200; id++) storage.gadgets.put({type: "gadget", id, title: "Hidden prompt", created: new Date(),
        bindingName: `HIDDEN${id}`, bindings: {}, pending: {chatId: 1}});
    });
    expect(await result(await f.call(f.request()))).toEqual(before);
    expect((await result(await f.call(f.request({...f.inventory, gadget_keys: [`${f.workspace.id}.2`]})))).targets).toEqual([]);
  });

  it("omits a wiped or never-created workspace instead of failing the whole inventory (FAC-482)", async () => {
    const f = await fixture();
    const before = await result(await f.call(f.request()));
    expect(before.targets).toHaveLength(1);
    // Never created: an empty Overseer has no owner and the schema default version 0.
    const missing = f.ctx.exports.OverseerDurableObject.getByName(crypto.randomUUID());
    const live = await f.call(f.request({...f.inventory, gadget_keys: [`${missing.id}.1`, f.object]}));
    expect(live.status).toBe(200);
    expect((await result(live)).targets).toEqual(before.targets);
    // Wiped after deletion: physical deletion clears every key, including the schema version.
    await runInDurableObject(f.workspace, (_, state) => state.storage.deleteAll());
    const wiped = await f.call(f.request());
    expect(wiped.status).toBe(200);
    expect((await result(wiped)).targets).toEqual([]);
  });

  it("requires existing mapped subject, live central authority and one-use proof", async () => {
    const f = await fixture(); const req = f.request(); const replay = req.clone();
    expect((await f.call(req)).status).toBe(200); expect((await f.call(replay)).status).toBe(404);
    const unused = f.request(); allowed = false; expect((await f.call(unused)).status).toBe(404);
    allowed = true;
    expect((await f.call(f.request(f.inventory, {viewer: {issuer: config.viewerIssuer, subject: crypto.randomUUID()}}))).status).toBe(404);
  });

  it.each([{aud: "binding"}, {iss: "https://evil.test"}, {destination_write: true}, {nbf: 0},
    {exp: 0}, {tenant_id: "wrong"}, {branch: "wrong"}, {viewer: {issuer: "https://evil.test", subject: "x"}}])(
    "rejects untrusted or delegated claims %j", async claims => {
      const f = await fixture(); expect((await f.call(f.request(f.inventory, {claims}))).status).toBe(401);
      expect(f.fetch).not.toHaveBeenCalled();
    });

  it("binds exact operations and rejects duplicate JSON, arbitrary routes and cross-container identities", async () => {
    const f = await fixture(); const req = f.request();
    expect((await f.call(new Request(req, {method: "POST", body: JSON.stringify({...f.inventory, action: "withdraw"})}))).status).toBe(401);
    expect((await f.call(f.request(f.inventory, {raw: JSON.stringify(f.inventory).replace('"v":1', '"v":1,"v":1')}))).status).toBe(422);
    const target = (await result(await f.call(f.request()))).targets[0];
    const operation = {v: 1, source_instance: config.sourceInstance, action: "submit",
      selection: {object_key: f.object, target: target.target}, persisted_identity: target};
    // Persist only immutable fields: wire rejects metadata smuggled as identity.
    const immutable = {source: target.source, source_instance: target.source_instance, container_key: target.container_key,
      object_key: target.object_key, target: target.target};
    expect((await f.call(f.request({...operation, persisted_identity: immutable}))).status).toBe(200);
    expect((await f.call(f.request({...operation, persisted_identity: {...immutable, container_key: "0".repeat(64)}}))).status).toBe(404);
    expect((await f.call(f.request({...operation, persisted_identity: null}))).status).toBe(422);
    expect((await f.call(f.request({...operation, selection: {object_key: f.object, target: {...target.target, key: "/secret"}}}))).status).toBe(422);
  });

  it("binds independent uploaded Blueprints by owner CAS and invalidates prior scope identities", async () => {
    const f = await fixture(); const id = "b".repeat(32);
    await runInDurableObject(f.user, (_, state) => makeUserStorage(state.storage).libraryBlueprints.put({id, uploaded: true, addedAt: new Date(),
      metadata: {title: "Blueprint", description: "Private inert prompt", author: profile(f.id), created: new Date(0),
        lastUpdated: new Date(0), version: 1, bindings: {}}}));
    const inv = {...f.inventory, gadget_keys: [], blueprint_keys: [id]};
    expect((await result(await f.call(f.request(inv)))).targets).toEqual([]);
    const bind = {v: 1, source_instance: config.sourceInstance, action: "bind-blueprint", blueprint_key: id, expected_binding_version: 0};
    expect((await f.call(f.request(bind))).status).toBe(422);
    const response = await f.call(f.request(bind, {binding: true})); expect(response.status).toBe(200);
    expect((await result(response)).binding_version).toBe(1);
    const target = (await result(await f.call(f.request(inv)))).targets[0]; expect(target.container_key).toMatch(/^bp\.[0-9a-f]{64}\.[0-9a-f]{32}$/);
    expect((await f.call(f.request(bind, {binding: true}))).status).toBe(409);
    expect((await f.call(f.request({...bind, expected_binding_version: 1}, {binding: true, claims: {space_id: "second-space"}}))).status).toBe(200);
    expect((await result(await f.call(f.request(inv)))).targets).toEqual([]);
    expect((await f.call(f.request({...bind, expected_binding_version: 2}, {binding: true}))).status).toBe(200);
    expect((await result(await f.call(f.request(inv)))).targets[0].container_key).not.toBe(target.container_key);
  });

  it("keeps MCP-backed owner access pure and fails closed for a provider-excluded collaborator", async () => {
    const f = await fixture();
    const viewer = {issuer: config.viewerIssuer, subject: crypto.randomUUID()};
    const id = subjectAccountName(viewer); const user = f.ctx.exports.UserDurableObject.getByName(id);
    await runInDurableObject(user, (_, state) => {
      const storage = makeUserStorage(state.storage); storage.created.put(true); storage.profile.put(profile(id));
    });
    await runInDurableObject(f.workspace, (instance, state) => {
      const storage = makeOverseerStorage(state.storage);
      storage.collaborators.put({profile: profile(id), addedBy: [{type: "user", sharer: f.id, role: "build", created: new Date()}]});
      // Metadata only: no provider class exists to open, prompt, verify or read.
      storage.gatekeepers.put({id: 2, class: null!, creationSpec: {type: "gatekeeper", vendorId: "mcp",
        resourceUrl: "https://private.test", typeUrlPattern: "https://*"}});
      vi.spyOn(instance["impl"], "ensureObserver").mockImplementation(() => { throw new Error("Unexpected observer"); });
      vi.spyOn(instance["impl"], "getGatekeeperFacet").mockImplementation(() => { throw new Error("Unexpected provider"); });
    });
    expect((await f.call(f.request())).status).toBe(200);
    // Even a previously configured collaborator cannot reuse stale provider proof or exclusion status.
    expect((await f.call(f.request(f.inventory, {viewer}))).status).toBe(503);
    expect(f.fetch).toHaveBeenCalledTimes(2); // Only the two central proofs.

    // A separately published, inert projection does not grant access to the connected Gadget.
    // The reader has to acquire their own binding even when both targets are opted in.
    await runInDurableObject(f.workspace, async (_, state) => {
      const native = dispatchFixture(workshopStorage(state.storage), f.id, id);
      const {release} = await native.release();
      const ref = widgetReference(release!);
      await expect(native.service.open(native.viewer, ref)).rejects.toMatchObject({code: "FORBIDDEN"});
      native.readers.add(id);
      const open = await native.service.open(native.viewer, ref);
      expect(open.digest).toBe(release!.digest);
      expect(open).not.toHaveProperty("turns");
      await native.service.command(native.viewer, {action: "run", ref,
        input: {point: [-75, 41], departure: "12:00"}});
      expect(native.calls.at(-1)?.connectionId).toBe(native.viewer.connectionId);
      expect(native.viewer.connectionId).not.toBe(native.owner.connectionId);
      native.readers.delete(id);
      await expect(native.service.open(native.viewer, ref)).rejects.toMatchObject({code: "FORBIDDEN"});
    });
    expect((await f.call(f.request(f.inventory, {viewer}))).status).toBe(503);
  });

  it.each(["failure", "empty", "malformed", "mismatch", "redirect"])("withholds partial metadata for central proof %s", async mode => {
    const f = await fixture();
    f.fetch.mockImplementation(async () => {
      if (mode === "failure") throw new Error("Unreachable private endpoint");
      if (mode === "empty") return new Response(null, {status: 204});
      if (mode === "malformed") return new Response("not JSON");
      if (mode === "redirect") return new Response(null, {status: 302, headers: {location: "https://evil.test"}});
      return Response.json({v: 1, jti: crypto.randomUUID(), request_digest: "0".repeat(64), allowed: true});
    });
    const response = await f.call(f.request()); expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"v":1,"error":{"code":"AUTHORITY_UNAVAILABLE"}}');
  });

  it("rejects absent credentials, a wrong key, incompatible binding and old source schema", async () => {
    const f = await fixture();
    expect((await f.call(new Request("https://os.test/api/discovery-authority/v1", {method: "POST", body: "{}"}))).status).toBe(401);
    const request = f.request(); request.headers.set("authorization", `Bearer ${signDiscovery("A".repeat(43), {})}`);
    expect((await f.call(request)).status).toBe(401);
    expect((await f.call(f.request({...f.inventory, source_instance: "another-source"}))).status).toBe(404);
    await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).version.put(6));
    expect((await f.call(f.request())).status).toBe(503);
    expect(await runInDurableObject(f.workspace, (_, state) => makeOverseerStorage(state.storage).version.get())).toBe(6);
  });

  it("retains tombstone versions and requires a new binding after native same-ID republication", async () => {
    const f = await publishedFixture(); const {id, metadata} = f;
    // Actual owner publication/deletion entrypoints exercise lifecycle, rather than an invented authority fake.
    const bind = {v: 1, source_instance: config.sourceInstance, action: "bind-blueprint", blueprint_key: id, expected_binding_version: 0};
    expect((await f.call(f.request(bind, {binding: true}))).status).toBe(200);
    const inv = {...f.inventory, gadget_keys: [], blueprint_keys: [id]};
    const first = (await result(await f.call(f.request(inv)))).targets[0];
    await f.user.deleteBlueprint(id);
    expect((await result(await f.call(f.request(inv)))).targets).toEqual([]);
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"];
      await impl.propagateBlueprint({...impl.storage.blueprints.get(id)!, metadata});
    });
    expect((await result(await f.call(f.request(inv)))).targets).toEqual([]);
    const conflict = await f.call(f.request(bind, {binding: true})); expect(conflict.status).toBe(409);
    expect((await result(conflict)).error?.binding_version).toBe(2);
    expect((await f.call(f.request({...bind, expected_binding_version: 2}, {binding: true}))).status).toBe(200);
    const second = (await result(await f.call(f.request(inv)))).targets[0]; expect(second.container_key).not.toBe(first.container_key);
    await runInDurableObject(f.workspace, (_, state) => {
      const storage = makeOverseerStorage(state.storage); storage.blueprints.put({...storage.blueprints.get(id)!, discoveryRetiring: true});
    });
    expect((await result(await f.call(f.request(inv)))).targets).toEqual([]);
    expect((await f.call(f.request({...bind, expected_binding_version: 3}, {binding: true}))).status).toBe(404);
  });


  it("supports native workpiece zero and enforces locator/request bounds", async () => {
    const f = await fixture();
    await runInDurableObject(f.workspace, (_, state) => {
      const storage = makeOverseerStorage(state.storage);
      storage.gadgets.put({...storage.gadgets.get(1)!, id: 0, bindingName: "ZERO"});
    });
    expect((await result(await f.call(f.request({...f.inventory, gadget_keys: [`${f.workspace.id}.0`]})))).targets).toHaveLength(1);
    expect((await f.call(f.request({...f.inventory, gadget_keys: [f.object, f.object]}))).status).toBe(422);
    expect((await f.call(f.request({...f.inventory, gadget_keys: Array.from({length: 21}, (_, i) => `${f.workspace.id}.${i}`)}))).status).toBe(422);
    const response = await f.call(f.request(f.inventory, {raw: " ".repeat(16385)})); expect(response.status).toBe(422);
    expect((await result(response)).error?.code).toBe("LIMIT_EXCEEDED");
  });

  it.each(["publish", "delete"].flatMap(transition => ["bind", "move", "read"].map(action => ({transition, action}))))(
    "rejects captured source evidence at $action after $transition invalidation, before source propagation", async ({action, transition: kind}) => {
    const f = await publishedFixture();
    if (action !== "bind") expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(200);
    const invalidated = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    const originalBegin = UserDurableObject.prototype.beginDiscoveryPublication;
    vi.spyOn(UserDurableObject.prototype, "beginDiscoveryPublication").mockImplementation(async function (...args) {
      const generation = originalBegin.apply(this, args);
      invalidated.resolve(); await resume.promise; return generation;
    });
    let transition: Promise<void> | undefined;
    await runInDurableObject(f.workspace, instance => {
      const original = instance.verifyDiscoveryBlueprint.bind(instance);
      vi.spyOn(Object.getPrototypeOf(instance), "verifyDiscoveryBlueprint").mockImplementation(async (...args) => {
        const captured = original(...args); expect(typeof captured).toBe("number");
        const impl = instance["impl"];
        transition = kind === "delete" ? impl.deleteBlueprintPropagation(impl.storage.blueprints.get(f.id)!) :
          impl.propagateBlueprint({...impl.storage.blueprints.get(f.id)!,
            metadata: {...f.metadata, title: "Changed while proof was in flight"}});
        await invalidated.promise;
        expect(impl.storage.blueprints.get(f.id)!.dirty).toBe(false); // Owner fence already won.
        return captured;
      });
    });
    try {
      const response = await f.call(f.request(action === "read" ? f.inventory :
        {...f.bind, expected_binding_version: action === "move" ? 1 : 0},
        {binding: action !== "read", ...(action === "move" ? {claims: {space_id: "second-space"}} : {})}));
      expect(response.status).toBe(action === "read" ? 200 : 404);
      if (action === "read") expect((await result(response)).targets).toEqual([]);
      expect(await runInDurableObject(f.user, (_, state) => makeUserStorage(state.storage).discoveryBlueprints.get(f.id)?.version ?? 0))
        .toBe((action === "bind" ? 0 : 1) + (kind === "delete" ? 1 : 0));
    } finally { resume.resolve(); await transition; }
  });

  it.each(["publish", "delete"])("denies bind, scope move and read while %s propagation is paused after local invalidation", async operation => {
    const f = await publishedFixture();
    expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(200);
    const reached = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    f.kv[operation === "publish" ? "put" : "delete"].mockImplementationOnce(async () => {
      reached.resolve(); await resume.promise;
    });
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"]; const record = impl.storage.blueprints.get(f.id)!;
      const transition = operation === "publish"
        ? impl.propagateBlueprint({...record, metadata: {...f.metadata, version: 2}})
        : impl.deleteBlueprintPropagation(record);
      await reached.promise;
      try {
        expect((await f.call(f.request({...f.bind, expected_binding_version: 1}, {binding: true}))).status).toBe(404);
        expect((await f.call(f.request({...f.bind, expected_binding_version: 1}, {binding: true, claims: {space_id: "second-space"}}))).status).toBe(404);
        expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
      } finally { resume.resolve(); await transition; }
    });
    const state = await runInDurableObject(f.user, (_, context) => makeUserStorage(context.storage).discoveryBlueprints.get(f.id));
    expect(state?.version).toBe(operation === "delete" ? 2 : 1);
    expect(state?.scope?.space_id).toBe(operation === "delete" ? undefined : "space");
  });

  it("keeps failed publication denied, retries with a fresh generation, and preserves same-version CAS/response-loss rules", async () => {
    const f = await publishedFixture();
    const results = await Promise.all([f.call(f.request(f.bind, {binding: true})), f.call(f.request(f.bind, {binding: true}))]);
    expect(results.map(response => response.status).toSorted()).toEqual([200, 409]);
    expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(409); // Lost success response.
    f.kv.put.mockRejectedValueOnce(new Error("isolated KV failure"));
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"];
      await expect(impl.propagateBlueprint({...impl.storage.blueprints.get(f.id)!, metadata: {...f.metadata, version: 2}}))
        .rejects.toThrow("isolated KV failure");
      expect(impl.storage.blueprints.get(f.id)!.dirty).toBe(true);
    });
    expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"]; await impl.propagateBlueprint(impl.storage.blueprints.get(f.id)!);
    });
    const first = (await result(await f.call(f.request(f.inventory)))).targets[0];
    expect((await f.call(f.request({...f.bind, expected_binding_version: 1}, {binding: true, claims: {space_id: "second-space"}}))).status).toBe(200);
    expect((await f.call(f.request({...f.bind, expected_binding_version: 2}, {binding: true}))).status).toBe(200);
    expect((await result(await f.call(f.request(f.inventory)))).targets[0].container_key).not.toBe(first.container_key);
  });

  it.each(["workspace", "owner"])("fences %s deletion against an already captured source generation", async operation => {
    const f = await publishedFixture();
    const owner = await f.user.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id); expect(owner).not.toBeNull();
    const source = await f.workspace.verifyDiscoveryBlueprint(f.user.id.toString(), f.id,
      `uncommitted.${f.metadata.version}.${f.metadata.lastUpdated.getTime()}`);
    expect(source).toBe(owner!.publication);
    if (operation === "workspace") {
      await runInDurableObject(f.workspace, async instance => instance["impl"].beginDeletion(new Set()));
    } else {
      await runInDurableObject(f.user, async instance => {
        // Deletion retires before attempting KV. Missing isolated KV makes this failure path
        // deterministic without touching an external store or bypassing the native method.
        await expect(instance.deleteOwnedBlueprint(f.id)).rejects.toThrow();
      });
    }
    expect(await f.user.bindDiscoveryBlueprint(subjectAccountName(f.viewer), f.id,
      {source_instance: config.sourceInstance, tenant_id: "tenant", space_id: "space", environment: "test", branch: null},
      0, owner!.epoch, "uncommitted.1.0", Date.now() + 8000, owner!.publication)).toEqual({error: "NOT_FOUND"});
    expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
  });

  it("keeps failed retirement denied and retries deletion before fresh same-ID publication", async () => {
    const f = await publishedFixture();
    expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(200);
    const identity = (await result(await f.call(f.request(f.inventory)))).targets[0];
    f.kv.delete.mockRejectedValueOnce(new Error("isolated deletion failure"));
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"];
      await expect(impl.deleteBlueprintPropagation(impl.storage.blueprints.get(f.id)!)).rejects.toThrow("isolated deletion failure");
      expect(impl.storage.blueprints.get(f.id)).toMatchObject({dirty: true, discoveryRetiring: true});
    });
    expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"];
      await impl.deleteBlueprintPropagation(impl.storage.blueprints.get(f.id)!);
      expect(impl.storage.blueprints.get(f.id)).toBeUndefined();
      await impl.propagateBlueprint({id: f.id, metadata: f.metadata});
    });
    expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
    expect((await f.call(f.request({...f.bind, expected_binding_version: 2}, {binding: true}))).status).toBe(200);
    expect((await result(await f.call(f.request(f.inventory)))).targets[0].container_key).not.toBe(identity.container_key);
  });

  it("never marks a completed source ready when owner deletion wins before its finish CAS", async () => {
    const f = await publishedFixture();
    const reached = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    const finish = UserDurableObject.prototype.finishDiscoveryPublication;
    vi.spyOn(UserDurableObject.prototype, "finishDiscoveryPublication").mockImplementation(async function (...args) {
      reached.resolve(); await resume.promise; return finish.apply(this, args);
    });
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"];
      const transition = impl.propagateBlueprint(impl.storage.blueprints.get(f.id)!);
      await reached.promise;
      expect(impl.storage.blueprints.get(f.id)!.dirty).toBe(false);
      let invalidated = false;
      try {
        await impl.users.get(impl.users.idFromString(impl.ownerId!)).deleteBlueprint(f.id);
        invalidated = true;
        expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
      } finally {
        resume.resolve();
        if (invalidated) await expect(transition).rejects.toThrow("Publication superseded.");
        else await transition;
      }
    });
    expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
  });

  it.each(["get", "list", "content", "screenshot", "delete", "featured"])(
    "holds owner deletion fence across %s cleanup and permits deliberate same-ID publication afterwards", async boundary => {
    const f = await publishedFixture();
    expect((await f.call(f.request(f.bind, {binding: true}))).status).toBe(200);
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    await runInDurableObject(f.user, async instance => {
      const original = instance["env"]; const bucket = original.BLUEPRINT_CONTENT;
      await bucket.put(`${f.id}/old`, "old content");
      let paused = false;
      const pause = async (point: string) => {
        if (point === boundary && !paused) {paused = true; entered.resolve(); await resume.promise;}
      };
      if (boundary === "featured") {
        await instance.setBlueprintFeatured(f.id, true);
        const remove = AdminSettings.prototype.deleteFeaturedBlueprint;
        vi.spyOn(AdminSettings.prototype, "deleteFeaturedBlueprint").mockImplementation(async function (id) {
          await pause("featured"); await remove.call(this, id);
        });
      }
      instance["env"] = {...original,
        BLUEPRINTS: {get: async () => {await pause("get"); return null;},
          delete: async () => {await pause("delete");}} as unknown as KVNamespace,
        BLUEPRINT_CONTENT: new Proxy(bucket, {get(target, key) {
          if (key === "list") return async (options: R2ListOptions) => {await pause("list"); return target.list(options);};
          if (key === "delete") return async (keys: string | string[]) => {
            await pause(Array.isArray(keys) ? "content" : "screenshot"); return target.delete(keys);
          };
          const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
        }}),
      };
      const deletion = instance.deleteOwnedBlueprint(f.id);
      await entered.promise;
      try {
        await expect(instance.importBlueprint(f.id, f.metadata)).rejects.toThrow("deletion in progress");
        expect(() => instance.beginDiscoveryPublication(f.id, f.workspace.id.toString(), false)).toThrow("deletion in progress");
        expect((await f.call(f.request({...f.bind, expected_binding_version: 1}, {binding: true}))).status).toBe(404);
        expect((await f.call(f.request({...f.bind, expected_binding_version: 1},
          {binding: true, claims: {space_id: "second-space"}}))).status).toBe(404);
        expect((await result(await f.call(f.request(f.inventory)))).targets).toEqual([]);
      } finally {resume.resolve(); await deletion; instance["env"] = original;}
      expect(await bucket.get(`${f.id}/old`)).toBeNull();
      // A lost successful deletion response is safe to retry before a new publication.
      await instance.deleteOwnedBlueprint(f.id);
    });
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"];
      await impl.propagateBlueprint({...impl.storage.blueprints.get(f.id)!, metadata: {...f.metadata, version: 2}});
    });
    expect(await f.user.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id)).not.toBeNull();
    expect((await f.call(f.request({...f.bind, expected_binding_version: 2}, {binding: true}))).status).toBe(200);
  });

  it.each(["publish", "delete"])("drains an earlier source %s before owner prefix cleanup", async operation => {
    const f = await publishedFixture();
    await runInDurableObject(f.user, instance => {
      instance["env"] = {...instance["env"], BLUEPRINTS: {get: async () => null, delete: async () => {}} as unknown as KVNamespace};
    });
    const reached = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    const draining = Promise.withResolvers<void>();
    f.kv[operation === "publish" ? "put" : "delete"].mockImplementationOnce(async () => {reached.resolve(); await resume.promise;});
    await runInDurableObject(f.workspace, async instance => {
      const impl = instance["impl"]; const record = impl.storage.blueprints.get(f.id)!;
      await impl.env.BLUEPRINT_CONTENT.put(`${f.id}/sentinel`, "old");
      const drain = instance.drainBlueprintTransition.bind(instance);
      vi.spyOn(Object.getPrototypeOf(instance), "drainBlueprintTransition").mockImplementation(async id => {draining.resolve(); await drain(id);});
      const earlier = (operation === "publish" ? impl.propagateBlueprint(record) : impl.deleteBlueprintPropagation(record))
        .then(() => undefined, error => error as Error);
      await reached.promise;
      const owner = impl.users.get(impl.users.idFromString(impl.ownerId!));
      const deletion = owner.deleteOwnedBlueprint(f.id);
      try {
        await Promise.race([draining.promise, deletion.then(() => {throw new Error("Deletion skipped source drain");})]);
        expect(await owner.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id)).toBeNull();
        expect(await impl.env.BLUEPRINT_CONTENT.get(`${f.id}/sentinel`)).not.toBeNull();
      } finally {resume.resolve();}
      expect(await earlier).toBeInstanceOf(Error);
      await deletion;
      expect(await impl.env.BLUEPRINT_CONTENT.get(`${f.id}/sentinel`)).toBeNull();
      // Source deletion failed at its owner completion; retry clears its retiring local row.
      if (operation === "delete") await impl.deleteBlueprintPropagation(impl.storage.blueprints.get(f.id)!);
      await impl.propagateBlueprint(operation === "delete" ? {id: f.id, metadata: f.metadata} : impl.storage.blueprints.get(f.id)!);
      expect(await owner.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id)).not.toBeNull();
    });
  });

  it.each([false, true])("retains failed cleanup fence and retries for uploaded=%s", async uploaded => {
    const f = await publishedFixture();
    await runInDurableObject(f.user, async (instance, state) => {
      if (uploaded) {await instance.deleteBlueprint(f.id); await instance.importBlueprint(f.id, f.metadata);}
      const original = instance["env"];
      const remove = vi.fn().mockRejectedValueOnce(new Error("cleanup failed")).mockResolvedValue(undefined);
      instance["env"] = {...original, BLUEPRINTS: {get: async () => null, delete: remove} as unknown as KVNamespace};
      try {
        await expect(uploaded ? instance.removeBlueprintFromLibrary(f.id) : instance.deleteOwnedBlueprint(f.id)).rejects.toThrow("cleanup failed");
        expect(makeUserStorage(state.storage).blueprintDeletions.get(f.id)?.state).toBe("pending");
        await expect(instance.importBlueprint(f.id, f.metadata)).rejects.toThrow("deletion in progress");
        expect(instance.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id)).toBeNull();
        await Promise.all([instance.deleteOwnedBlueprint(f.id), instance.deleteOwnedBlueprint(f.id)]);
        expect(remove).toHaveBeenCalledTimes(2); // Concurrent retries share one cleanup.
        expect(makeUserStorage(state.storage).blueprintDeletions.get(f.id)?.state).toBe("complete");
        await instance.deleteOwnedBlueprint(f.id); // Lost response retry.
        await instance.importBlueprint(f.id, f.metadata);
        expect(instance.getDiscoveryBlueprintOwner(subjectAccountName(f.viewer), f.id)).not.toBeNull();
      } finally {instance["env"] = original;}
    });
  });
});
