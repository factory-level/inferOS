import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  type AddressContext, type AddressEventDb, type AddressEventRef, type AddressEventRoute,
  type AddressEventsOptions, type AddressReceipt, addressEventStorage, createAddressEvents, createAddressGatekeeper,
} from "../src/address";
import { signEvent, SIGNATURE_HEADER } from "../src/event-signature";
import { signedRequest } from "../src/address-event-contract";

const time = Date.parse("2026-12-26T00:00:00Z");
const scope = { companyId: "demo", spaceId: "dispatch", environment: "local" as const };
const admin: AddressContext = {
  ...scope, actor: "human", principalId: "manager", generation: 4, connectionId: "personal",
  sessionId: "private-session", turnId: "inspect",
};
const road: AddressEventRoute = {
  ...scope, id: "graph", type: "roads.changed", connectionId: "dispatch-route", generation: 6, enabled: true,
  expiresAt: new Date(time + 3_600_000).toISOString(), secret: crypto.randomUUID(),
};
const visit: AddressEventRoute = { ...road, id: "native-preview", type: "project.visit.scheduled" };
const ref = (n: number, resourceId = "network"): AddressEventRef => ({
  eventId: "notice-" + n, resourceId, sequence: n, revision: "rev-" + n,
  occurredAt: new Date(time - 1000).toISOString(), actorId: "operator", causationId: "change-" + n,
  correlationId: "correlation-" + n,
});
const apply = (e: AddressEventRef) => ({ sequence: e.sequence, revision: e.revision });
const inStore = (test: (db: AddressEventDb) => Promise<void>) =>
  runInDurableObject(env.TEST_HOOKS.getByName(crypto.randomUUID()),
    (_instance, state) => test(addressEventStorage(state.storage)));

function config(db: AddressEventDb, routes: AddressEventRoute[] = [road]): AddressEventsOptions {
  return { db, routes, current: () => true, authorize: ctx => ctx.principalId === "manager", now: () => time };
}

describe("address committed callbacks", () => {
  it("rolls the intent back with the source, commits inbox and jobs before ack and resumes on restart", () =>
    inStore(async db => {
      const opts = config(db);
      const producer = createAddressEvents(opts);
      db.exec("CREATE TABLE test_graph (revision INTEGER NOT NULL)");
      expect(() => db.transactionSync!(() => {
        db.exec("INSERT INTO test_graph VALUES (1)");
        producer.enqueue(road.id, ref(1));
        throw new Error("rollback");
      })).toThrow("rollback");
      expect(db.prepare("SELECT * FROM test_graph").all()).toHaveLength(0);
      expect(await producer.drain()).toBe(0);
      db.transactionSync!(() => {
        db.exec("INSERT INTO test_graph VALUES (1)");
        producer.enqueue(road.id, ref(1));
      });
      expect(producer.enqueue(road.id, ref(1))).toMatchObject({ queued: false });
      producer.subscribe(road.id, "view", apply);
      expect(await producer.drain(1)).toBe(1);
      const before = await producer.inspect(admin);
      expect(before.deliveries.map(r => r.status)).toEqual(["queued", "received", "matched", "accepted"]);
      expect(before.deliveries[0]).toMatchObject({ signed: false, receivedAt: null });
      expect(before.routes[0]).toMatchObject({ outstanding: 1, appliedRevision: null });
      const worker = createAddressEvents(opts);
      let count = 0;
      worker.subscribe(road.id, "view", event => { count++; return apply(event); });
      await worker.drain();
      const after = await worker.inspect(admin);
      expect(count).toBe(1);
      expect(after.deliveries.at(-1)).toMatchObject({
        eventId: "notice-1", appliedRevision: "rev-1", signed: true, subscriber: "view",
        causationId: "change-1", correlationId: "correlation-1", status: "applied",
      });
      expect(JSON.stringify(after)).not.toContain(road.secret!);
      await worker.receive(road.id, await signedRequest(road, ref(1), time, false));
      const recent = await worker.inspect(admin, 1);
      expect(recent.deliveries[0]?.status).toBe("duplicate");
      expect(recent.routes[0]).toMatchObject({
        lastReceipt: new Date(time).toISOString(), appliedRevision: "rev-1",
      });
    }));

  it("rejects unsigned, wrong Space, stale generation, destination, timestamp, raw-byte changes and extra fields", () =>
    inStore(async db => {
      const broker = createAddressEvents(config(db));
      const send = (request: Request) => broker.receive(road.id, request).then(r => r.status);
      const make = (r: AddressEventRoute = road, clock = time) => signedRequest(r, ref(1), clock, false);
      const unsigned = await make();
      unsigned.headers.delete(SIGNATURE_HEADER);
      expect(await send(unsigned)).toBe(401);
      expect(await send(await make({ ...road, spaceId: "other" }))).toBe(403);
      expect(await send(await make({ ...road, generation: 5 }))).toBe(403);
      expect(await send(await make({ ...road, companyId: "other" }))).toBe(403);
      expect(await send(await make({ ...road, id: "another" }))).toBe(403);
      expect(await send(await make(road, time - 301_000))).toBe(401);
      expect(await send(await make(road, time + 301_000))).toBe(401);
      const signed = await make();
      const body = await signed.text();
      const changed = (text: string) => new Request(signed.url, { method: "POST", headers: signed.headers, body: text });
      expect(await send(changed(body + " "))).toBe(401);
      const unsafe = JSON.stringify({ ...JSON.parse(body), snapshot: "Contact Name" });
      const invalid = changed(unsafe);
      invalid.headers.set(SIGNATURE_HEADER, await signEvent(road.secret!, new TextEncoder().encode(unsafe), time / 1000));
      expect(await send(invalid)).toBe(400);
      expect(await send(changed("X".repeat(17000)))).toBe(413);
      expect((await broker.receive("exposed", await make())).status).toBe(404);
      expect(() => broker.enqueue(road.id, Object.assign(ref(1), { raw: "Contact Name" }))).toThrow("schema");
      expect((await broker.inspect(admin)).deliveries.every(d => d.status === "denied")).toBe(true);
      expect(JSON.stringify(await broker.inspect(admin))).not.toContain("Contact Name");
      expect(await broker.drain()).toBe(0);
    }));

  it("serializes two arrivals and two workers, rejects a conflict and never repeats an applied effect on replay", () =>
    inStore(async db => {
      const opts = config(db);
      const a = createAddressEvents(opts);
      const b = createAddressEvents(opts);
      let calls = 0;
      const consumer = (notice: AddressEventRef) => { calls++; return apply(notice); };
      a.subscribe(road.id, "view", consumer);
      b.subscribe(road.id, "view", consumer);
      const request = await signedRequest(road, ref(1), time, false);
      const responses = await Promise.all([a.receive(road.id, request.clone()), b.receive(road.id, request)]);
      const results = await Promise.all(responses.map(r => r.json<{ duplicate: boolean }>()));
      expect(results.map(r => r.duplicate).toSorted()).toEqual([false, true]);
      await Promise.all([a.drain(), b.drain()]);
      const changed = await signedRequest(road, { ...ref(1), revision: "conflict" }, time, false);
      expect((await a.receive(road.id, changed)).status).toBe(409);
      expect(await a.repair(admin, road.id, ref(1).eventId)).toBe(0);
      await a.drain();
      expect(calls).toBe(1);
      const statuses = (await a.inspect(admin)).deliveries.map(d => d.status);
      expect(statuses.filter(s => s === "applied")).toHaveLength(1);
      expect(statuses).toContain("duplicate");
      expect(statuses).toContain("denied");
    }));

  it("requires separate replay permission and repairs an accepted-but-unmatched notice by id", () =>
    inStore(async db => {
      const broker = createAddressEvents({ ...config(db),
        authorize: (ctx, op) => op === "events.view" || ctx.principalId === "manager" });
      const viewer = { ...admin, principalId: "reader" };
      broker.enqueue(road.id, ref(1));
      await broker.drain();
      expect((await broker.inspect(viewer)).deliveries.map(d => d.status)).toContain("unmatched");
      let effects = 0;
      broker.subscribe(road.id, "road-card", (event, delivery) => {
        if (delivery.reconcile) effects++;
        return apply(event);
      });
      await expect(broker.repair(viewer, road.id, ref(1).eventId)).rejects.toThrow("permission");
      await expect(broker.repair({ ...admin, spaceId: "other" }, road.id, ref(1).eventId)).rejects.toThrow("permission");
      await broker.receive(road.id, await signedRequest(road, ref(1), time, false));
      expect(await broker.drain()).toBe(0);
      expect(effects).toBe(0);
      expect(await broker.repair(admin, road.id, ref(1).eventId, "road-card")).toBe(1);
      await broker.drain();
      expect(effects).toBe(1);
      expect((await broker.inspect(admin)).deliveries.map(d => d.status)).toEqual([
        "queued", "received", "unmatched", "accepted", "duplicate", "repaired", "applied",
      ]);
    }));

  it("uses a shared resource watermark, including withdrawal on another route and a delivery gap", () =>
    inStore(async db => {
      const pub = { ...road, id: "release", type: "workshop.published" as const };
      const drop = { ...road, id: "withdraw", type: "workshop.withdrawn" as const };
      const broker = createAddressEvents(config(db, [pub, drop]));
      const seen: string[] = [];
      for (const route of [pub, drop]) broker.subscribe(route.id, "catalog", (event, delivery) => {
        seen.push(event.type + (delivery.gap && delivery.reconcile ? "-reconciled" : ""));
        return apply(event);
      });
      broker.enqueue(drop.id, ref(4, "widget"));
      await broker.drain();
      broker.enqueue(pub.id, ref(2, "widget"));
      await broker.drain();
      expect(await broker.repair(admin, pub.id, "notice-2")).toBe(0);
      expect(seen).toEqual(["workshop.withdrawn-reconciled"]);
      expect((await broker.inspect(admin)).deliveries.some(r => r.status === "superseded")).toBe(true);
    }));

  it("recovers bounded retry failures with backoff and reconciles only the failed subscriber", () =>
    inStore(async db => {
      let clock = time;
      const broker = createAddressEvents({ ...config(db), now: () => clock });
      let failed = 0;
      let applied = 0;
      let available = false;
      broker.subscribe(road.id, "ok", event => { applied++; return apply(event); });
      broker.subscribe(road.id, "temporarily-offline", (event, delivery) => {
        if (!available) { failed++; throw new Error("never log this customer value"); }
        if (!delivery.reconcile) throw new Error("no reconciliation");
        return apply(event);
      });
      broker.enqueue(road.id, ref(1));
      await broker.drain();
      expect(await broker.drain()).toBe(0);
      for (const step of [1000, 2000, 4000, 8000, 16000]) {
        clock += step;
        await broker.drain();
      }
      const before = await broker.inspect(admin);
      expect(failed).toBe(before.maxAttempts);
      expect(before.deliveries.at(-1)).toMatchObject({ status: "failed", reason: "unavailable" });
      expect(JSON.stringify(before)).not.toContain("customer value");
      available = true;
      expect(await broker.repair(admin, road.id, "notice-1")).toBe(1);
      await broker.drain();
      expect(applied).toBe(1);
      expect((await broker.inspect(admin)).deliveries.filter(d => d.status === "applied")).toHaveLength(2);
    }));

  it("commits local effects with their receipts, even if the worker fails before returning", () =>
    inStore(async db => {
      db.exec("CREATE TABLE test_views (revision TEXT)");
      const local = { ...road, id: "policy", type: "knowledge.published" as const, secret: undefined };
      const opts = config(db, [local]);
      const broker = createAddressEvents(opts);
      broker.subscribe(local.id, "rule", (event, delivery) => {
        delivery.commit(() => {
          db.prepare("INSERT INTO test_views VALUES (?)").run(String(event.revision));
          return apply(event);
        });
        throw new Error("crash after commit");
      });
      broker.enqueue(local.id, ref(1));
      const spoof = await signedRequest(road, ref(1), time, false);
      expect((await broker.receive(local.id, spoof)).status).toBe(404);
      await broker.drain();
      const restarted = createAddressEvents(opts);
      expect(await restarted.drain()).toBe(0);
      expect(db.prepare("SELECT * FROM test_views").all()).toEqual([{ revision: "rev-1" }]);
      expect((await restarted.inspect(admin)).deliveries.at(-1)).toMatchObject({ status: "applied", signed: false });
    }));
});

describe("native effect verification", () => {
  it("rereads just the matching visit under the actual preview viewer and refuses revoked grants", () =>
    inStore(async db => {
      const broker = createAddressEvents(config(db, [visit]));
      const viewer = { ...admin, principalId: "builder", generation: 2, connectionId: "builder-connection" };
      let permission = true;
      let version = 2;
      const decisions: AddressReceipt[] = [];
      const gate = createAddressGatekeeper({
        now: () => time,
        resolve: () => ({ ...viewer, active: true, grantOwnerId: "builder", grantGeneration: 1,
          grants: permission ? ["visit.read"] : [], connectionGrants: ["visit.read"], expiresAt: visit.expiresAt }),
        record: receipt => { decisions.push(receipt); },
      });
      gate.register("visit.read", {
        authorize: (ctx, input) => input.visitId === "selected" && ctx.principalId === "builder",
        execute: () => ({ value: { version, time: "authorized view only" }, targetId: "selected", revision: version }),
      });
      expect(() => broker.subscribe(visit.id, "unguarded", apply)).toThrow("subscriber");
      const applied: number[] = [];
      broker.bindVisit<{ version: number }>(visit.id, "preview", {
        gate, context: () => viewer, visitId: "selected",
        apply: (_ctx, source) => {
          applied.push(source.version);
          return { revision: source.version, sequence: source.version };
        },
      });
      const probe = await broker.probe(admin, visit.id);
      expect(probe).toMatchObject({ accepted: true, consumers: 1 });
      expect(applied).toEqual([]);
      broker.enqueue(visit.id, { ...ref(1, "unrelated"), revision: 1 });
      await broker.drain();
      expect(decisions).toHaveLength(0);
      expect((await broker.inspect(admin)).deliveries.at(-2)?.status).toBe("unmatched");
      await expect(broker.repair(admin, visit.id, "notice-1", "preview")).rejects.toThrow("unmatched");
      broker.enqueue(visit.id, { ...ref(2, "selected"), revision: 2 });
      await broker.drain();
      const after = await broker.inspect(admin);
      expect(applied).toEqual([2]);
      expect(after.deliveries.at(-1)).toMatchObject({
        status: "applied", subscriber: "preview", appliedRevision: "2", signed: true, reread: {
          principalId: "builder", operation: "visit.read", source: "allow", decision: "allow",
          target: "selected", revision: "2", connectionId: "builder-connection",
        },
      });
      expect(JSON.stringify(after)).not.toMatch(/authorized view only|private-session/);
      permission = false;
      version++;
      broker.enqueue(visit.id, { ...ref(3, "selected"), revision: 3 });
      await broker.drain();
      expect(applied).toEqual([2]);
      expect(decisions.at(-1)).toMatchObject({ decision: "deny", source: "not-reached", reason: "principal_grant" });
      expect((await broker.inspect(admin)).deliveries.at(-1)).toMatchObject({ status: "denied", reason: "permission" });
    }));

  it("enforces a paired CRM signature, requires the native commit and forwards the exact bytes", () =>
    inStore(async db => {
      const paired: AddressEventRoute = {
        ...road, id: "relationship", type: "crm.primary.changed", instanceId: "paired-crm",
        connectionId: "00000000-0000-4000-8000-000000000421",
      };
      const broker = createAddressEvents(config(db, [paired]));
      const payload = {
        id: "00000000-0000-4000-8000-000000000422", type: "company.primary_contact_changed",
        occurredAt: new Date(time).toISOString(),
        data: { version: 1, companyId: "external-company", relationshipRevision: 7, generation: paired.generation,
          instanceId: paired.instanceId, connectionId: paired.connectionId, revision: new Date(time).toISOString() },
      };
      const make = async (patch: Record<string, unknown> = {}, key = paired.secret!) => {
        const bytes = JSON.stringify({ ...payload, data: { ...payload.data, ...patch } }, null, 2);
        const signature = await signEvent(key, new TextEncoder().encode(bytes), time / 1000);
        return new Request("http://localhost/crm/ingress/" + paired.connectionId, {
          method: "POST", body: bytes, headers: {
            "content-type": "application/json", "x-infercrm-event": payload.type, "x-infercrm-delivery": payload.id,
            "x-infercrm-timestamp": String(time / 1000), "x-infercrm-signature": signature.split(",")[1]!,
          },
        });
      };
      const effects: string[] = [];
      broker.subscribe(paired.id, "contact-view", (event, effect) => {
        if (effect.gap && effect.reconcile) effects.push(event.resourceId);
        return apply(event);
      });
      let checked = 0;
      let original = "";
      const native = async (request: Request) => {
        checked++;
        original = await request.text();
        return Response.json({ received: true, duplicate: checked > 1, outcome: "published", gap: true });
      };
      expect(() => broker.enqueue(paired.id, ref(1))).toThrow("wrong_transport");
      const send = async (patch: Record<string, unknown> = {}, key?: string) =>
        (await broker.receiveCrm(paired.id, await make(patch, key), native)).status;
      expect(await send({}, crypto.randomUUID())).toBe(401);
      expect(await send({ generation: 5 })).toBe(403);
      expect(await send({ instanceId: "retired-instance" })).toBe(403);
      expect(await send({ contact: "denied" })).toBe(400);
      expect(checked).toBe(0);
      const failed = await broker.receiveCrm(paired.id, await make(), async () => new Response(null, { status: 503 }));
      expect(failed.status).toBe(503);
      const empty = await broker.receiveCrm(paired.id, await make(), async () => new Response(null, { status: 200 }));
      expect(empty.status).toBe(503);
      const stale = await make({ relationshipRevision: 6 });
      const superseded = await broker.receiveCrm(paired.id, stale, async () => Response.json({
        received: true, duplicate: false, outcome: "superseded", gap: false,
      }));
      expect(superseded.status).toBe(202);
      expect(await broker.drain()).toBe(0);
      expect((await broker.inspect(admin)).deliveries.at(-1)?.status).toBe("superseded");
      expect(await broker.repair(admin, paired.id, payload.id)).toBe(0);
      payload.id = "00000000-0000-4000-8000-000000000423";
      expect(await send()).toBe(202);
      expect(original).toBe(JSON.stringify(payload, null, 2));
      expect(await send()).toBe(202);
      expect(checked).toBe(2);
      await broker.drain();
      expect(effects).toEqual(["external-company"]);
      const last = (await broker.inspect(admin)).deliveries.at(-1);
      expect(last).toMatchObject({ eventId: payload.id, status: "applied", signed: true, sequence: 7 });
    }));

  it("keeps pauses durable, fences rebinds and rejects expired or revoked consent", () =>
    inStore(async db => {
      let now = time;
      let available = true;
      const opts = { ...config(db), now: () => now, current: () => available };
      const original = createAddressEvents(opts);
      await original.pause(admin, road.id);
      const worker = createAddressEvents(opts);
      worker.enqueue(road.id, ref(1));
      expect(await worker.drain()).toBe(0);
      expect((await worker.inspect(admin)).routes[0]).toMatchObject({ active: false, paused: true });
      await worker.enable(admin, road.id);
      await worker.drain();
      available = false;
      expect((await worker.receive(road.id, await signedRequest(road, ref(2), time, false))).status).toBe(403);
      available = true;
      const replacement = { ...road, generation: road.generation + 1, secret: crypto.randomUUID() };
      await worker.rebind(admin, road.id, replacement);
      expect((await worker.inspect(admin)).routes[0]?.consumers).toEqual([]);
      expect((await worker.receive(road.id, await signedRequest(road, ref(3), time, false))).status).toBe(401);
      expect(() => original.enqueue(road.id, ref(2))).toThrow("stale");
      await expect(worker.repair(admin, road.id, "notice-1")).rejects.toThrow("missing_event");
      expect((await worker.receive(road.id, await signedRequest(replacement, ref(1), time, false))).status).toBe(409);
      now = Date.parse(replacement.expiresAt) + 1;
      expect((await worker.receive(road.id, await signedRequest(replacement, ref(2), now, false))).status).toBe(503);
      expect((await worker.inspect(admin)).routes[0]?.active).toBe(false);
    }));
});

describe("durable delivery fences", () => {
  it("recovers an expired lease after an external effect using the same stable subscriber key", () =>
    inStore(async db => {
      let clock = time;
      const options = { ...config(db), now: () => clock };
      const original = createAddressEvents(options);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      db.exec("CREATE TABLE external_view (effect TEXT PRIMARY KEY, revision TEXT NOT NULL)");
      const consume = (key: string, revision: string) =>
        db.prepare("INSERT OR IGNORE INTO external_view VALUES (?,?)").run(key, revision);
      let calls = 0;
      original.subscribe(road.id, "view", async (event, effect) => {
        calls++;
        consume(effect.key, String(event.revision));
        started.resolve();
        await release.promise;
        return apply(event);
      });
      original.enqueue(road.id, ref(1));
      const interrupted = original.drain();
      await started.promise;
      clock += 120_001;
      const worker = createAddressEvents(options);
      expect((await worker.inspect(admin)).routes[0]?.stalled).toBe(1);
      worker.subscribe(road.id, "view", (event, effect) => {
        if (effect.reconcile && effect.attempt === 2) calls++;
        consume(effect.key, String(event.revision));
        return apply(event);
      });
      await worker.drain();
      release.resolve();
      await interrupted;
      expect(calls).toBe(2);
      expect(db.prepare("SELECT revision FROM external_view").all()).toEqual([{ revision: "rev-1" }]);
      const after = await worker.inspect(admin);
      expect(after.routes[0]?.outstanding).toBe(0);
      expect(after.deliveries.filter(row => row.status === "applied")).toHaveLength(1);
      expect(after.deliveries.some(row => row.status === "retried")).toBe(true);
    }));

  it("cannot commit an old read after a withdrawal arrives during execution", () =>
    inStore(async db => {
      const publish = { ...road, type: "workshop.published" as const, id: "publish" };
      const withdraw = { ...road, type: "workshop.withdrawn" as const, id: "withdraw" };
      const broker = createAddressEvents(config(db, [publish, withdraw]));
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const writes: string[] = [];
      broker.subscribe(publish.id, "catalog", async (event, effect) => {
        started.resolve();
        await release.promise;
        return effect.commit(() => { writes.push(event.type); return apply(event); });
      });
      broker.subscribe(withdraw.id, "catalog", (event, effect) => effect.commit(() => {
        writes.push(event.type);
        return apply(event);
      }));
      await broker.receive(publish.id, await signedRequest(publish, ref(1, "widget"), time, false));
      const inFlight = broker.drain();
      await started.promise;
      await broker.receive(withdraw.id, await signedRequest(withdraw, ref(2, "widget"), time, false));
      release.resolve();
      await inFlight;
      expect(writes).toEqual(["workshop.withdrawn"]);
      expect((await broker.inspect(admin)).deliveries.filter(row => row.subscriber === "catalog")
        .map(row => row.status)).toEqual(["matched", "matched", "superseded", "applied"]);
    }));

  it("tracks unavailable workers, persists explicit disablement and retires pending jobs on rebind", () =>
    inStore(async db => {
      let clock = time;
      const opts = { ...config(db), now: () => clock };
      const running = createAddressEvents(opts);
      running.enqueue(road.id, ref(1));
      clock += 120_001;
      expect((await running.inspect(admin)).routes[0]).toMatchObject({ workerAt: null, stalled: 1, outstanding: 1 });
      const disabled = createAddressEvents({ ...opts, routes: [{ ...road, enabled: false }] });
      expect(await running.drain()).toBe(0);
      expect((await disabled.inspect(admin)).routes[0]?.enabled).toBe(false);
      await expect(disabled.enable({ ...admin, actor: "agent" }, road.id)).rejects.toThrow("permission");
      await disabled.enable(admin, road.id);
      await disabled.rebind(admin, road.id, { ...road, generation: road.generation + 1 });
      const view = await disabled.inspect(admin);
      expect(view.routes[0]).toMatchObject({ outstanding: 0, stalled: 0, enabled: true });
      expect(view.deliveries).toContainEqual(expect.objectContaining({
        status: "superseded", generation: road.generation, eventId: "notice-1", signed: false,
      }));
      expect(await disabled.drain()).toBe(0);
    }));

  it("does not accept a mismatched acknowledgement or report a transport receipt as an effect", () =>
    inStore(async db => {
      const broker = createAddressEvents({ ...config(db), deliver: async () => Response.json({
        accepted: true, duplicate: false, destination: road.id, eventId: "other",
      }, { status: 202 }) });
      broker.enqueue(road.id, ref(1));
      await broker.drain();
      const report = await broker.inspect(admin);
      expect(report.deliveries.map(row => row.status)).toEqual(["queued", "retrying"]);
      expect(report.routes[0]).toMatchObject({ lastReceipt: null, lastEffect: null, outstanding: 1 });
    }));

  it("requests a fresh scoped reconciliation after a rebind or downtime even without a sequence gap", () =>
    inStore(async db => {
      let clock = time;
      const broker = createAddressEvents({ ...config(db), now: () => clock });
      const checks: boolean[] = [];
      const bind = () => broker.subscribe(road.id, "view", (e, d) => {
        checks.push(d.reconcile);
        return apply(e);
      });
      bind();
      broker.enqueue(road.id, ref(1));
      await broker.drain();
      await broker.rebind(admin, road.id, { ...road, generation: road.generation + 1 });
      bind();
      broker.enqueue(road.id, ref(2));
      await broker.drain();
      broker.enqueue(road.id, ref(3));
      await broker.drain();
      broker.enqueue(road.id, ref(4));
      clock += 120_001;
      await broker.drain();
      expect(checks).toEqual([false, true, false, true]);
    }));
});

/** The real store. It counts transactions, notes which one saved each worker time, and can fail one of those saves. */
function watched(db: AddressEventDb) {
  const seen = { open: 0, commits: 0, saves: [] as { id: unknown; commit: number }[], failing: "" };
  const store: AddressEventDb = {
    exec: sql => db.exec(sql),
    prepare: sql => {
      const statement = db.prepare(sql);
      return { ...statement, run: (...args) => {
        if (sql.includes("SET worker_at=?")) {
          if (args[1] === seen.failing) throw new Error("database or disk is full");
          seen.saves.push({ id: args[1], commit: seen.open ? seen.commits : 0 });
        }
        return statement.run(...args);
      } };
    },
    transactionSync: write => db.transactionSync!(() => {
      if (seen.open++ === 0) seen.commits++;
      try { return write(); } finally { seen.open--; }
    }),
  };
  return { seen, store };
}

describe("worker time", () => {
  const policy = { ...road, id: "policy", type: "knowledge.published" as const, secret: undefined };
  const paused = { ...road, id: "paused", type: "knowledge.withdrawn" as const, secret: undefined, enabled: false };

  it("saves every route together, then checks authority, delivers and runs handlers outside any transaction", () =>
    inStore(async db => {
      const { seen, store } = watched(db);
      const outside: Record<string, number[]> = { authorize: [], current: [], deliver: [], handler: [] };
      const broker: ReturnType<typeof createAddressEvents> = createAddressEvents({
        ...config(store, [road, policy, paused]),
        authorize: () => { outside.authorize!.push(seen.open); return true; },
        current: () => { outside.current!.push(seen.open); return true; },
        deliver: (r, request) => { outside.deliver!.push(seen.open); return broker.receive(r.id, request); },
      });
      broker.subscribe(road.id, "view", () => { outside.handler!.push(seen.open); throw new Error("handler failed"); });
      broker.subscribe(policy.id, "rule", event => { outside.handler!.push(seen.open); return apply(event); });
      [road, policy, paused].forEach((r, i) => broker.enqueue(r.id, ref(i + 1)));
      const before = seen.commits;
      await broker.drain();
      const together = [road, policy, paused].map(r => ({ id: r.id, commit: before + 1 }));
      expect(seen.saves).toEqual(together);
      const { routes, deliveries } = await broker.inspect(admin);
      const at = new Date(time).toISOString();
      expect(routes.map(r => [r.workerAt, r.outstanding, r.paused])).toEqual([[at, 1, false], [at, 0, false], [at, 1, true]]);
      expect(deliveries.filter(d => d.subscriber).map(d => d.status)).toEqual(["matched", "matched", "retrying", "applied"]);
      for (const calls of Object.values(outside)) {
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every(open => open === 0)).toBe(true);
      }
      // With nothing due, a tick is that one commit and an empty look at each active route.
      seen.saves = [];
      const idle = seen.commits;
      expect(await broker.drain()).toBe(0);
      expect(seen.saves.map(save => save.commit)).toEqual([idle + 1, idle + 1, idle + 1]);
      expect(seen.commits).toBe(idle + 3);
    }));

  it("keeps no new time and claims no work when a save is interrupted, then recovers on the next tick", () =>
    inStore(async db => {
      let clock = time;
      const { seen, store } = watched(db);
      const broker = createAddressEvents({ ...config(store, [road, policy, paused]), now: () => clock });
      let effects = 0;
      broker.subscribe(road.id, "view", event => { effects++; return apply(event); });
      await broker.drain();
      broker.enqueue(road.id, ref(1));
      clock += 1000;
      const times = async () => (await broker.inspect(admin)).routes.map(r => Date.parse(r.workerAt!) - time);
      for (seen.failing of [road.id, policy.id, paused.id]) {
        await expect(broker.drain()).rejects.toThrow("database or disk is full");
        expect(await times()).toEqual([0, 0, 0]);
      }
      expect((await broker.inspect(admin)).deliveries.map(d => d.status)).toEqual(["queued"]);
      expect(effects).toBe(0);
      seen.failing = "";
      expect(await broker.drain()).toBe(2);
      expect(await times()).toEqual([1000, 1000, 1000]);
      expect(effects).toBe(1);
    }));

  it("marks only this worker's own routes, on their current connection", () =>
    inStore(async db => {
      let clock = time;
      const other = { ...policy, id: "other-space", spaceId: "field" };
      const options = { ...config(db, [road, policy]), now: () => clock };
      const retired = createAddressEvents(options);
      const neighbour = createAddressEvents({ ...options, routes: [other] });
      const worker = createAddressEvents(options);
      await worker.rebind(admin, road.id, { ...road, generation: road.generation + 1 });
      const times = async (broker: typeof worker, ctx = admin) =>
        (await broker.inspect(ctx)).routes.map(r => r.workerAt && Date.parse(r.workerAt) - time);
      await retired.drain();
      expect(await times(worker)).toEqual([null, 0]);
      clock += 1000;
      await worker.drain();
      expect(await times(worker)).toEqual([1000, 1000]);
      expect(await times(neighbour, { ...admin, spaceId: "field" })).toEqual([null]);
    }));
});

describe("paused local event bindings", () => {
  const local: AddressEventRoute = {
    ...scope, id: "site", type: "location.changed", generation: 7, connectionId: "original", enabled: true,
    expiresAt: road.expiresAt, resourceId: "network",
  };
  const expected = { connectionId: local.connectionId, generation: local.generation };
  const refAt = (n: number) => ({ ...ref(n), revision: String(n + 20) });

  function setup(db: AddressEventDb) {
    db.exec("CREATE TABLE local_consent (body TEXT NOT NULL)");
    db.prepare("INSERT INTO local_consent VALUES(?)").run(JSON.stringify(local));
    const stored = () => JSON.parse((db.prepare("SELECT * FROM local_consent").get() as { body: string }).body) as AddressEventRoute;
    const state = { authorized: true, current: true, persist: true, writes: 0, read: 0 };
    const consume = (event: AddressEventRef) => { state.read++; return apply(event); };
    const options: AddressEventsOptions = {
      ...config(db, [local, road]),
      authorize: (who, op) => who.principalId === admin.principalId && (op === "events.view" || state.authorized),
      current: r => state.current && r.generation === stored().generation && r.connectionId === stored().connectionId,
      persistLocalBinding(previous, next) {
        expect(previous.connectionId).toBe(stored().connectionId);
        db.prepare("UPDATE local_consent SET body=?").run(JSON.stringify(next));
        if (!state.persist) throw new Error("Synthetic rollback");
        state.writes++;
        return true;
      },
    };
    const broker = createAddressEvents(options);
    const replace = (who = admin, check = async () => {}) =>
      broker.rebindLocal(who, local.id, expected, { work: consume }, check);
    return { broker, options, state, stored, replace, consume };
  }

  it("renews a drained local binding in place, keeping its expiry, effects and pause across restart", () =>
    inStore(async db => {
      const { broker, options, state, stored, replace, consume } = setup(db);
      const detachOld = broker.subscribe(local.id, "work", consume);
      broker.enqueue(local.id, refAt(1));
      await broker.drain();
      expect(state.read).toBe(1);
      expect((await broker.inspect(admin)).routes[0]?.canRebind).toBe(false);
      await broker.pause(admin, local.id);
      expect((await broker.inspect(admin)).routes[0]?.canRebind).toBe(true);
      await replace();
      detachOld();
      expect(stored()).toMatchObject({ ...local, generation: 8, connectionId: expect.any(String) });
      expect(stored().connectionId).not.toBe(local.connectionId);
      expect((await broker.inspect(admin)).routes[0]).toMatchObject({
        active: false, enabled: false, generation: 8, consumers: ["work"], lastEffect: null, lastReceipt: null,
      });
      await expect(replace()).rejects.toThrow("stale");
      expect(state.writes).toBe(1);
      const restarted = createAddressEvents({ ...options, routes: [stored()] });
      restarted.subscribe(local.id, "work", consume);
      expect((await restarted.inspect(admin)).routes[0]?.enabled).toBe(false);
      expect(restarted.invalidated(admin, local.id, "network", "20")).toBe(true);
      expect(restarted.enqueue(local.id, refAt(1))).toMatchObject({ queued: false });
      expect(() => restarted.enqueue(local.id, { ...refAt(1), revision: "99" })).toThrow("conflict");
      await restarted.enable(admin, local.id);
      restarted.enqueue(local.id, refAt(2));
      await restarted.drain();
      expect(state.read).toBe(2);
      const history = (await restarted.inspect(admin)).deliveries;
      expect(history.filter(row => row.status === "applied").map(row => row.generation)).toEqual([7, 8]);
      expect(history.filter(row => row.status === "rebound")).toHaveLength(1);
    }));

  it("rejects a stale or external route, lost access, missing consumers and a failed durable write", () =>
    inStore(async db => {
      const { broker, state, stored, replace, consume } = setup(db);
      await expect(replace()).rejects.toThrow();
      await broker.pause(admin, local.id);
      await expect(replace()).rejects.toThrow();
      broker.subscribe(local.id, "work", consume);
      await expect(replace({ ...admin, spaceId: "other" })).rejects.toThrow("permission");
      await expect(replace({ ...admin, actor: "agent" })).rejects.toThrow("permission");
      await expect(replace({ ...admin, principalId: "viewer" })).rejects.toThrow("permission");
      await expect(broker.rebindLocal(admin, road.id, expected, { work: consume }, async () => {})).rejects.toThrow();
      await expect(broker.rebindLocal(admin, local.id, expected, { other: consume }, async () => {})).rejects.toThrow();
      state.current = false;
      await expect(replace()).rejects.toThrow("permission");
      state.current = true;
      await expect(replace(admin, async () => { throw new Error("access changed"); })).rejects.toThrow("access changed");
      state.persist = false;
      await expect(replace()).rejects.toThrow("Synthetic rollback");
      expect(stored()).toEqual(local);
      expect((await broker.inspect(admin)).routes[0]).toMatchObject({ generation: 7, consumers: ["work"], enabled: false });
      expect(state.writes).toBe(0);
      state.persist = true;
      await replace();
      await broker.enable(admin, local.id);
      broker.enqueue(local.id, refAt(1));
      await broker.drain();
      expect(state.read).toBe(1);
    }));

  it("allows one of two concurrent replacements and leaves the new subscribers paused", () =>
    inStore(async db => {
      const { broker, state, stored, replace, consume } = setup(db);
      broker.subscribe(local.id, "work", consume);
      await broker.pause(admin, local.id);
      const outcomes = await Promise.allSettled([replace(), replace()]);
      expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
      expect(state.writes).toBe(1);
      expect(stored().generation).toBe(8);
      const status = await broker.inspect(admin);
      expect(status.routes[0]).toMatchObject({ enabled: false, generation: 8, consumers: ["work"] });
      expect(status.deliveries.filter(row => row.status === "rebound")).toHaveLength(1);
    }));

  it("does not renew expired consent, even when it expires during the permission check", () =>
    inStore(async db => {
      const { options, stored, consume } = setup(db);
      let clock = time;
      const worker = createAddressEvents({ ...options, now: () => clock });
      worker.subscribe(local.id, "work", consume);
      await worker.pause(admin, local.id);
      await expect(worker.rebindLocal(admin, local.id, expected, { work: consume }, async () => {
        clock = Date.parse(local.expiresAt);
      })).rejects.toThrow("stale");
      expect(stored()).toEqual(local);
      expect((await worker.inspect(admin)).routes[0]).toMatchObject({ generation: 7, canRebind: false });
    }));

  it("leaves the route paused if consent expires while enable is awaiting its caller", () =>
    inStore(async db => {
      const { options } = setup(db);
      let clock = time;
      const worker = createAddressEvents({ ...options, now: () => clock });
      await worker.pause(admin, local.id);
      const history = (await worker.inspect(admin)).deliveries.length;
      await expect(worker.enable(admin, local.id, async () => {
        clock = Date.parse(local.expiresAt);
      })).rejects.toThrow("permission");
      const after = await worker.inspect(admin);
      expect(after.routes[0]).toMatchObject({ generation: 7, enabled: false, active: false });
      expect(after.deliveries).toHaveLength(history);
    }));

  it("cannot enable a replacement made while the source was rechecking the previous binding", () =>
    inStore(async db => {
      const { broker, stored, replace, consume } = setup(db);
      broker.subscribe(local.id, "work", consume);
      await broker.pause(admin, local.id);
      await expect(broker.enable(admin, local.id, async () => {
        await replace();
      })).rejects.toThrow("stale");
      expect(stored().generation).toBe(8);
      expect((await broker.inspect(admin)).routes[0]).toMatchObject({ generation: 8, enabled: false });
    }));

  it("rechecks the queue after the final permission check and refuses to orphan an unmatched head", () =>
    inStore(async db => {
      const { broker, state, stored, replace, consume } = setup(db);
      const off = broker.subscribe(local.id, "work", consume);
      await broker.pause(admin, local.id);
      await expect(replace(admin, async () => { broker.enqueue(local.id, refAt(1)); })).rejects.toThrow("busy");
      off();
      await broker.enable(admin, local.id);
      await broker.drain();
      broker.subscribe(local.id, "work", consume);
      await broker.pause(admin, local.id);
      expect((await broker.inspect(admin)).routes[0]).toMatchObject({ outstanding: 0, canRebind: false });
      await expect(replace()).rejects.toThrow("busy");
      expect(stored()).toEqual(local);
      expect(state.writes).toBe(0);
      await broker.enable(admin, local.id);
      await broker.repair(admin, local.id, refAt(1).eventId, "work");
      await broker.drain();
      expect(state.read).toBe(1);
      await broker.pause(admin, local.id);
      await replace();
      expect(stored().generation).toBe(8);
    }));
});
