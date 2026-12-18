// The InferEval capture spool (FAC-451): the Workshop's SinkPort. It keeps each final event as
// encoded, refuses what would pass its byte bounds (a counted loss for the collector, never an error
// for the work), expires events at their retention, and gives them back only as a bounded JSONL
// export. The last test runs a real capture through `spoolSink` and validates what comes back.

import { describe, expect, it } from "vitest";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { createCapture, createCaptureCollector, staticPolicy } from "@inferlab/infereval-capture";
import { OperationalEventSchema } from "@inferlab/infereval-capture/shared";
import { AdminApiImpl } from "../src/admin-settings";
import { CAPTURE_APP, CAPTURE_RUNTIME } from "../src/infereval-capture";
import {
  type InferEvalSpoolDurableObject, MAX_EXPORT_EVENTS, type SpoolEntry, type SpoolLimits, spoolSink,
} from "../src/infereval-spool";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_INFEREVAL_SPOOL: DurableObjectNamespace<InferEvalSpoolDurableObject>;
  }
}

const LIMITS: SpoolLimits = { max_bytes: 1000, max_event_bytes: 400, retention_hours: 24 };
let counter = 0;
const freshSpool = () => env.TEST_INFEREVAL_SPOOL.getByName(`spool-${++counter}`);

function entry(runId: string, wire: string, at = Date.now()): SpoolEntry {
  return { runId, observedAt: at, retainUntil: Date.now() + 3_600_000, wire, size: wire.length };
}

describe("the capture spool", () => {
  it("keeps events as encoded and exports one run's, or a window's, as JSONL in order", async () => {
    let spool = freshSpool();
    await spool.append(entry("run-a", '{"n":1}', 1_000), LIMITS);
    await spool.append(entry("run-b", '{"n":2}', 2_000), LIMITS);
    await spool.append(entry("run-a", '{"n":3}', 3_000), LIMITS);

    expect(await spool.export({ runId: "run-a" })).toEqual({ jsonl: '{"n":1}\n{"n":3}\n', count: 2, truncated: false });
    expect(await spool.export({ since: new Date(1_500), until: new Date(3_000) }))
        .toEqual({ jsonl: '{"n":2}\n', count: 1, truncated: false });
    expect(await spool.export({ runId: "run-a", limit: 1 })).toEqual({ jsonl: '{"n":1}\n', count: 1, truncated: true });
    expect(await spool.export({ runId: "none" })).toEqual({ jsonl: "", count: 0, truncated: false });
  });

  it("refuses an event past the per-event or total bound, and keeps what it had", async () => {
    let spool = freshSpool();
    // Called on the instance: a refusal thrown back through the stub is also reported as an
    // unhandled rejection inside the object, which fails the run even though it was awaited.
    await runInDurableObject(spool, async (instance: InferEvalSpoolDurableObject) => {
      await expect(instance.append(entry("run", "x".repeat(401)), LIMITS)).rejects.toThrow("larger than the spool admits");
      await instance.append(entry("run", "x".repeat(400)), LIMITS);
      await instance.append(entry("run", "x".repeat(400)), LIMITS);
      await expect(instance.append(entry("run", "x".repeat(201)), LIMITS)).rejects.toThrow("spool is full");
    });
    expect(await spool.status()).toEqual({ events: 2, bytes: 800 });
  });

  it("never holds an event past its retention, nor past the configured hours", async () => {
    // Two seconds, not less: the checks below must finish before the first event's alarm can fire,
    // even on a loaded CI runner.
    const FIRST_RETENTION_MS = 2_000;
    let spool = freshSpool();
    let now = Date.now();
    await spool.append({ ...entry("run", '{"n":1}'), retainUntil: now + FIRST_RETENTION_MS }, LIMITS);
    // Asks for a year; the configuration allows one hour.
    await spool.append({ ...entry("run", '{"n":2}'), retainUntil: now + 365 * 86_400_000 },
        { ...LIMITS, retention_hours: 1 });
    await runInDurableObject(spool, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBe(now + FIRST_RETENTION_MS);
      let kept = state.storage.sql.exec<{ retain_until: number }>("SELECT retain_until FROM events ORDER BY seq").toArray();
      expect(kept).toHaveLength(2);
      expect(kept[1]!.retain_until).toBeLessThanOrEqual(Date.now() + 3_600_000);
    });
    await new Promise(resolve => setTimeout(resolve, FIRST_RETENTION_MS + 100));
    // The alarm is due: the runtime may already have run it, so run it if it has not.
    await runDurableObjectAlarm(spool);
    // Read the table directly (an export would purge on its own): the alarm deleted the expired
    // event and set itself for the next one.
    await runInDurableObject(spool, async (_instance, state) => {
      let kept = state.storage.sql.exec<{ wire: string, retain_until: number }>(
          "SELECT wire, retain_until FROM events").toArray();
      expect(kept.map(row => row.wire)).toEqual(['{"n":2}']);
      expect(await state.storage.getAlarm()).toBe(kept[0]!.retain_until);
    });
  });

  it("exports at most a thousand events", async () => {
    let spool = freshSpool();
    await runInDurableObject(spool, async (instance: InferEvalSpoolDurableObject) => {
      for (let n = 0; n <= MAX_EXPORT_EVENTS; n++) {
        await instance.append(entry("run", "{}"), { ...LIMITS, max_bytes: 1_000_000 });
      }
    });
    let result = await spool.export({ runId: "run", limit: 5_000 });
    expect(result.count).toBe(MAX_EXPORT_EVENTS);
    expect(result.truncated).toBe(true);
  });
});

describe("the admin export", () => {
  it("passes a valid query through and refuses an out-of-range limit", async () => {
    let asked: unknown[] = [];
    let admin = { exportInferEvalCapture: async (query: unknown) => { asked.push(query); return { jsonl: "", count: 0, truncated: false }; } };
    let api = new AdminApiImpl(admin as never, "admin-user");
    await expect(api.exportInferEvalCapture({ runId: "run-a", limit: 10 })).resolves.toEqual({ jsonl: "", count: 0, truncated: false });
    for (let limit of [0, 1001, 2.5]) {
      await expect(api.exportInferEvalCapture({ limit })).rejects.toThrow("from 1 to 1000");
    }
    expect(asked).toEqual([{ runId: "run-a", limit: 10 }]);
  });
});

describe("spoolSink", () => {
  it("is where a real capture's events land, each a valid operational-event.v1", async () => {
    let namespace = env.TEST_INFEREVAL_SPOOL;
    let config = {
      enabled: true, payload: "filtered" as const, revision: "spool-test", retention_hours: 24,
      max_bytes: 1_000_000, max_event_bytes: 65_536, max_queue: 64,
      scopes: [{ app: CAPTURE_APP, company_id: "company-spool", space_id: "space-spool" }],
    };
    let capture = createCapture({
      app: CAPTURE_APP, runtime: CAPTURE_RUNTIME,
      collector: createCaptureCollector(config, spoolSink(namespace, config)),
      policy: staticPolicy({ revision: "spool-test", apps: { [CAPTURE_APP]: "filtered" } }),
    });
    let source = await capture.source({ tenantId: "company-spool", spaceId: "space-spool" },
        "overseer.helper.thread-title", {});
    await capture.model(source, "chat", () => ({ model: "m", input: [] }), async () => ({ output: { text: "Title" } }));
    expect(await capture.flush(2000)).toBe(true);

    let spool = namespace.getByName("");
    let { jsonl } = await spool.export({ since: new Date(0) });
    let events = jsonl.trim().split("\n").map(line => OperationalEventSchema.parse(JSON.parse(line)));
    expect(events.map(event => event.kind)).toEqual(
        ["catalog.offered", "model.request", "model.response", "run.terminal", "capture.seal"]);
    expect(new Set(events.map(event => event.run_id)).size).toBe(1);
  });
});
