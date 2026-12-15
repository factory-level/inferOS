// FAC-480: a workspace unlinked, moved or deleted tells InferOps to suppress its discovery entries.
import { env } from "cloudflare:workers";
import { reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OverseerDurableObject } from "../src/overseer";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { discoveryDigest, verifyDiscovery } from "../src/discovery-wire";
import { discoverySignalBody } from "../src/discovery-authority";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const tenant = "10000000-0000-4000-8000-000000000001";
const space = "20000000-0000-4000-8000-000000000001";
const config = {issuer: "https://ops.test", sourceIssuer: "https://os.test", viewerIssuer: "https://identity.test",
  sourceInstance: "test-os", proofOrigin: "https://ops.test", ownerKey: "native", audience: "authority",
  bindingAudience: "binding", proofAudience: "proof", signalAudience: "signal", tenantId: tenant,
  environment: "test", branch: null, spaceIds: [space]};
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const deployment = {DISCOVERY_AUTHORITY: config, DISCOVERY_AUTHORITY_SECRET: secret};

afterEach(async () => { vi.restoreAllMocks(); await reset(); });

/** A linked workspace whose impl sees the discovery deployment config; fetch records each signal. */
async function linked(status = 200) {
  const sent: {url: string; body: string; claims: Record<string, unknown>}[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const body = String(init?.body);
    expect(init?.redirect).toBe("manual");
    const claims = verifyDiscovery(new Headers(init?.headers).get("authorization")!.slice(7), secret) as Record<string, unknown>;
    sent.push({url: String(url), body, claims});
    return Response.json({v: 1}, {status});
  });
  const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  await runInDurableObject(stub, (instance, ctx) => {
    // Never mutate the shared test env: give this instance its own deployment view.
    instance["impl"].env = {...instance["impl"].env, ...deployment};
    // The owner's User DO is not under test; it only learns the new Space.
    vi.spyOn(instance["impl"], "ownerUserDo").mockReturnValue({updateSpace: async () => {}} as never);
    const storage = makeOverseerStorage(ctx.storage);
    storage.version.put(OVERSEER_STORAGE_VERSION);
    storage.spaceId.put(space);
    storage.spaceVersion.put(3);
  });
  return {stub, sent};
}

describe("discovery invalidation signals", () => {
  it("unlink records one signal with the change and sends it, fenced at the new version", async () => {
    const {stub, sent} = await linked();
    await runInDurableObject(stub, async (instance, ctx) => {
      const impl = instance["impl"];
      await impl.changeSpace(null);
      await impl.deliverDiscoverySignals();
      const storage = makeOverseerStorage(ctx.storage);
      expect(storage.spaceVersion.get()).toBe(4);
      expect([...storage.discoverySignals.list()]).toEqual([]);
    });
    expect(sent).toHaveLength(1);
    const [{url, body, claims}] = sent;
    expect(url).toBe("https://ops.test/knowledge/discovery-source-signals/native");
    expect(claims).toMatchObject({iss: config.sourceIssuer, aud: "signal", request_digest: discoveryDigest(body)});
    expect((claims.exp as number) - (claims.iat as number)).toBe(30);
    expect(JSON.parse(body)).toMatchObject({v: 1, action: "invalidate", source_instance: "test-os", reason: "unlinked",
      scope: {tenant_id: tenant, space_id: space, environment: "test", branch: null},
      container_key: stub.id.toString(), object_keys: null, valid_from_binding_version: 4});
  });

  it("a failed send keeps the same bytes for the retry, with backoff", async () => {
    const {stub, sent} = await linked(503);
    await runInDurableObject(stub, async (instance, ctx) => {
      const impl = instance["impl"];
      await impl.changeSpace(null);
      await impl.deliverDiscoverySignals();
      const [row] = [...makeOverseerStorage(ctx.storage).discoverySignals.list()];
      expect(row.attempts).toBeGreaterThanOrEqual(1);
      expect(row.nextAt).toBeGreaterThan(Date.now());
      // Not due yet: another drain sends nothing.
      const before = sent.length;
      await impl.deliverDiscoverySignals();
      expect(sent).toHaveLength(before);
      makeOverseerStorage(ctx.storage).discoverySignals.put({...row, nextAt: 0});
      await impl.deliverDiscoverySignals();
      expect(sent.at(-1)!.body).toBe(sent[0].body);
    });
  });

  it("deletion records a deleted signal and physical deletion waits until it is sent", async () => {
    const {stub, sent} = await linked();
    await runInDurableObject(stub, async (instance, ctx) => {
      const impl = instance["impl"];
      await impl.beginDeletion(new Set());
      const storage = makeOverseerStorage(ctx.storage);
      expect([...storage.discoverySignals.list()]).toHaveLength(1);
      await impl.runAlarmTasks();
      expect([...ctx.storage.kv.list()]).toEqual([]);
    });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body)).toMatchObject({reason: "deleted", valid_from_binding_version: null,
      container_key: stub.id.toString()});
  });

  it("deleting one app sends a deleted signal for exactly that app's entry", async () => {
    const {stub, sent} = await linked();
    await runInDurableObject(stub, async (instance, ctx) => {
      const impl = instance["impl"];
      for (const id of [100, 101])
        impl.storage.gadgets.put({type: "gadget", id, title: `App ${id}`, created: new Date(0), bindingName: `APP${id}`, bindings: {}});
      await impl.removeWorkpiece(100);
      expect([...makeOverseerStorage(ctx.storage).discoverySignals.list()]).toHaveLength(1);
      await impl.deliverDiscoverySignals();
      expect([...makeOverseerStorage(ctx.storage).discoverySignals.list()]).toEqual([]);
      // The workspace and its other app stay linked.
      expect(makeOverseerStorage(ctx.storage).spaceVersion.get()).toBe(3);
    });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body)).toMatchObject({reason: "deleted", valid_from_binding_version: null,
      container_key: stub.id.toString(), object_keys: [`${stub.id.toString()}.100`],
      scope: {space_id: space}});
  });

  it("a pending draft app, or an app in an unlinked workspace, sends nothing when removed", async () => {
    const {stub, sent} = await linked();
    await runInDurableObject(stub, async (instance, ctx) => {
      const impl = instance["impl"];
      impl.storage.gadgets.put({type: "gadget", id: 102, title: "Draft", created: new Date(0), bindingName: "DRAFT",
        bindings: {}, pending: {chatId: 1}});
      await impl.removeWorkpiece(102);
      makeOverseerStorage(ctx.storage).spaceId.put(null);
      impl.storage.gadgets.put({type: "gadget", id: 103, title: "App", created: new Date(0), bindingName: "APP103", bindings: {}});
      await impl.removeWorkpiece(103);
      expect([...makeOverseerStorage(ctx.storage).discoverySignals.list()]).toEqual([]);
    });
    expect(sent).toHaveLength(0);
  });

  it("records nothing without a signal audience, for an unserved Space, or for a first link", () => {
    const change = {workspaceId: "w", spaceId: space, reason: "space_moved" as const, validFromBindingVersion: 2};
    expect(discoverySignalBody({...env, ...deployment}, change)).not.toBeNull();
    expect(discoverySignalBody({...env, ...deployment, DISCOVERY_AUTHORITY: {...config, signalAudience: undefined}}, change)).toBeNull();
    expect(discoverySignalBody({...env, ...deployment}, {...change, spaceId: "other"})).toBeNull();
    expect(discoverySignalBody(env, change)).toBeNull();
    // Distinct audiences are part of the deployment's validity.
    expect(discoverySignalBody({...env, ...deployment, DISCOVERY_AUTHORITY: {...config, signalAudience: "proof"}}, change)).toBeNull();
  });

  it("a first link (adoptCreationSpace) sends nothing", async () => {
    const {stub, sent} = await linked();
    await runInDurableObject(stub, async (instance, ctx) => {
      makeOverseerStorage(ctx.storage).spaceId.put(null);
      instance["impl"].adoptCreationSpace(space);
      expect([...makeOverseerStorage(ctx.storage).discoverySignals.list()]).toEqual([]);
    });
    expect(sent).toHaveLength(0);
  });
});
