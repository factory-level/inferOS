import { env } from "cloudflare:workers";
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OverseerDurableObject } from "../src/overseer";
import type { UserDurableObject } from "../src/user";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage";
import { makeUserStorage } from "../src/storage-schema/user-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { LIFECYCLE_RESET_MESSAGE, LIFECYCLE_RESET_TEST } from "./expected-lifecycle-reset";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

afterEach(async () => { vi.restoreAllMocks(); await reset(); });

describe("storage-only cold wakes", () => {
  it("does not migrate legacy storage until an ordinary entrypoint runs", async () => {
    const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
    await runInDurableObject(stub, (_, ctx) => {
      makeOverseerStorage(ctx.storage).version.put(6);
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (_, ctx) => {
      const before = [...ctx.storage.kv.list()];
      expect(makeOverseerStorage(ctx.storage).version.get()).toBe(6);
      expect([...ctx.storage.kv.list()]).toEqual(before);
    });
    await expect(stub.getOutputsForOwnerBackfill("unknown")).resolves.toBeNull();
    await runInDurableObject(stub, (_, ctx) => {
      expect(makeOverseerStorage(ctx.storage).version.get()).toBe(OVERSEER_STORAGE_VERSION);
    });
  });

  it.each(["normal", "alarm"])("leaves queued work untouched until a %s wake", async wake => {
    const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
    let resume: ReturnType<typeof vi.spyOn>;
    let deliver: ReturnType<typeof vi.spyOn>;
    await runInDurableObject(stub, async (instance, ctx) => {
      const impl = instance["impl"];
      // Spies live on the real implementation's prototype across eviction, so constructor
      // dispatch would be observed too. No model or user update leaves this isolated fixture.
      resume = vi.spyOn(Object.getPrototypeOf(impl), "resumeAgentAfterDecision").mockResolvedValue(undefined);
      deliver = vi.spyOn(Object.getPrototypeOf(impl), "deliverUserUpdates").mockResolvedValue(undefined);
      const storage = makeOverseerStorage(ctx.storage);
      const model = {type: "model" as const, id: "test-model", name: "Test"};
      storage.version.put(OVERSEER_STORAGE_VERSION);
      storage.chatMeta.put({id: 1, title: "Private", started: 1, lastActive: 1, activeAgent: model});
      storage.activeAgents.put({chatId: 1, modelId: model.id, initiatorUserId: "fixture-user",
        initiator: {type: "user", id: "fixture", name: "Fixture"}});
      storage.pendingUserUpdates.put({userId: "fixture-user", profileId: "fixture", role: null});
      // Pending work already owns an alarm. Discovery cannot consume or replace it.
      await ctx.storage.setAlarm(Date.now() + 3_600_000);
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (_, ctx) => {
      const before = [...ctx.storage.kv.list()];
      const alarm = await ctx.storage.getAlarm();
      expect(makeOverseerStorage(ctx.storage).version.get()).toBe(OVERSEER_STORAGE_VERSION);
      await Promise.resolve();
      expect(resume!).not.toHaveBeenCalled();
      expect(deliver!).not.toHaveBeenCalled();
      expect([...ctx.storage.kv.list()]).toEqual(before);
      expect(await ctx.storage.getAlarm()).toBe(alarm);
    });
    if (wake === "alarm") {
      // No ordinary request is needed to start recovery: the already durable alarm suffices.
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(resume!).toHaveBeenCalled();
      expect(deliver!).toHaveBeenCalled();
    } else {
      await Promise.all([stub.getOutputsForOwnerBackfill("unknown"), stub.getOutputsForOwnerBackfill("unknown")]);
      expect(resume!).toHaveBeenCalledTimes(1);
      expect(deliver!).toHaveBeenCalledTimes(1);
    }
  });

  it("shares the migration barrier between concurrent ordinary calls", async () => {
    const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance) => {
      const impl = instance["impl"];
      using barrier = vi.spyOn(impl.ctx, "blockConcurrencyWhile");
      const one = instance.getOutputsForOwnerBackfill("unknown");
      const two = instance.getOutputsForOwnerBackfill("unknown");
      expect(impl.initialize()).toBe(impl.initialize());
      await expect(Promise.all([one, two])).resolves.toEqual([null, null]);
      expect(barrier).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps unknown subject lookup non-creating", async () => {
    const stub = env.TEST_USER.getByName(crypto.randomUUID());
    await expect(stub.whoamiIfExists()).resolves.toBeNull();
    await runInDurableObject(stub, (_, ctx) => {
      expect([...ctx.storage.kv.list()]).toEqual([]);
    });
  });

  it(LIFECYCLE_RESET_TEST, async () => {
    const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
    await runInDurableObject(stub, instance => {
      vi.spyOn(instance["impl"].ctx.storage, "getAlarm")
        .mockRejectedValueOnce(new Error(LIFECYCLE_RESET_MESSAGE));
    });
    await expect(stub.getOutputsForOwnerBackfill("unknown")).rejects.toThrow(LIFECYCLE_RESET_MESSAGE);
    // blockConcurrencyWhile failure discards that incarnation; no half-initialized runtime is reused.
    await expect(env.TEST_OVERSEER.get(stub.id).getOutputsForOwnerBackfill("unknown")).resolves.toBeNull();
  });

  it("retries failed User recovery scheduling and shares concurrent initialization", async () => {
    const stub = env.TEST_USER.getByName(crypto.randomUUID());
    await runInDurableObject(stub, (_, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.notificationOutbox.put({workspaceId: "fixture", chatId: 1, sequence: 1,
        id: crypto.randomUUID(), kind: "taskCompleted", expiresAt: new Date(Date.now() + 60_000)});
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance, ctx) => {
      using background = vi.spyOn(ctx, "waitUntil");
      using _alarm = vi.spyOn(ctx.storage, "getAlarm").mockRejectedValueOnce(new Error("injected scheduling failure"));
      await expect(instance.listWorkspaces()).rejects.toThrow("injected scheduling failure");
      await expect(Promise.all([instance.listWorkspaces(), instance.listWorkspaces()])).resolves.toEqual([[], []]);
      expect(background).toHaveBeenCalledTimes(1);
    });
  });
});
