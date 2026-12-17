// The Workshop's InferEval SinkPort (FAC-451): one SQLite-backed spool Durable Object per
// deployment that keeps each final `operational-event.v1` exactly as the collector encoded it,
// bounded in bytes and in time, and gives it back only through the admin export. Nothing is
// uploaded anywhere: evidence stays in the deployment's own account until an admin exports it.
// See docs/infereval-capture-binding.md, "SinkPort".

import { DurableObject } from "cloudflare:workers";
import type { CaptureCollectorConfig, CaptureSink, CaptureSinkHost } from "@inferlab/infereval-capture";
import type { InferEvalCaptureExport, InferEvalCaptureExportQuery } from "@gadgets/workshop-shared/api";

/** The spool's one instance name: a deployment has a single spool. */
export const SPOOL_NAME = "";

/** The most events one export returns; a larger selection is cut off and says so. */
export const MAX_EXPORT_EVENTS = 1000;

/**
 * The spool's absolute ceiling, whatever the collector configuration asks for: the configured
 * `max_bytes` can only lower it.
 */
export const SPOOL_CEILING_BYTES = 64 * 1024 * 1024;

/** What bounds the spool: the collector configuration's own limits. */
export type SpoolLimits = Pick<CaptureCollectorConfig, "max_bytes" | "max_event_bytes" | "retention_hours">;

/** One final event to keep: its encoded line and what it is found and expired by. */
export type SpoolEntry = {
  runId: string;
  observedAt: number;
  retainUntil: number;
  wire: string;
  size: number;
};

/** The spool's own counters. */
export type SpoolStatus = {events: number; bytes: number};

/**
 * The spool. `append` refuses (throws) an event that would pass the byte bound, which the
 * collector counts as a loss; expired events are deleted on every write, export and alarm.
 */
export class InferEvalSpoolDurableObject extends DurableObject<Cloudflare.Env> {
  #sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      retain_until INTEGER NOT NULL,
      size INTEGER NOT NULL,
      wire TEXT NOT NULL)`);
    this.#sql.exec("CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq)");
    this.#sql.exec("CREATE INDEX IF NOT EXISTS events_observed ON events (observed_at, seq)");
    this.#sql.exec("CREATE INDEX IF NOT EXISTS events_retain ON events (retain_until)");
  }

  /** Keeps one final event, or throws when it would pass the spool's bounds. */
  async append(entry: SpoolEntry, limits: SpoolLimits): Promise<void> {
    let now = Date.now();
    this.#purge(now);
    if (entry.size > limits.max_event_bytes) throw new Error("The event is larger than the spool admits.");
    let maxBytes = Math.min(limits.max_bytes, SPOOL_CEILING_BYTES);
    if (this.status().bytes + entry.size > maxBytes) throw new Error("The capture spool is full.");
    let retainUntil = Math.min(entry.retainUntil, now + limits.retention_hours * 3_600_000);
    this.#sql.exec("INSERT INTO events (run_id, observed_at, retain_until, size, wire) VALUES (?, ?, ?, ?, ?)",
        entry.runId, entry.observedAt, retainUntil, entry.size, entry.wire);
    let alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > retainUntil) await this.ctx.storage.setAlarm(retainUntil);
  }

  /**
   * The kept events of one run, or of a time window, in the order they were kept, as JSONL (the
   * format `infereval:collection inspect` reads): at most `MAX_EXPORT_EVENTS`.
   */
  export(query: InferEvalCaptureExportQuery): InferEvalCaptureExport {
    this.#purge(Date.now());
    let limit = Math.max(1, Math.min(query.limit ?? MAX_EXPORT_EVENTS, MAX_EXPORT_EVENTS));
    let rows = query.runId !== undefined
      ? this.#sql.exec<{wire: string}>("SELECT wire FROM events WHERE run_id = ? ORDER BY seq LIMIT ?",
          query.runId, limit + 1).toArray()
      : this.#sql.exec<{wire: string}>(
          "SELECT wire FROM events WHERE observed_at >= ? AND observed_at < ? ORDER BY seq LIMIT ?",
          query.since?.getTime() ?? 0, query.until?.getTime() ?? Number.MAX_SAFE_INTEGER, limit + 1).toArray();
    let truncated = rows.length > limit;
    let kept = rows.slice(0, limit);
    return {jsonl: kept.map(row => row.wire).join("\n") + (kept.length ? "\n" : ""), count: kept.length, truncated};
  }

  /** How many events and bytes the spool holds. */
  status(): SpoolStatus {
    let row = this.#sql.exec<{events: number, bytes: number | null}>(
        "SELECT COUNT(*) AS events, SUM(size) AS bytes FROM events").one();
    return {events: row.events, bytes: row.bytes ?? 0};
  }

  async alarm(): Promise<void> {
    this.#purge(Date.now());
    let next = this.#sql.exec<{at: number | null}>("SELECT MIN(retain_until) AS at FROM events").one().at;
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  #purge(now: number): void {
    this.#sql.exec("DELETE FROM events WHERE retain_until <= ?", now);
  }
}

/**
 * The SinkPort over the deployment's spool: each final event, exactly as encoded, is one
 * `append`. A refused or failed append is the collector's counted loss, never the caller's error.
 */
export function spoolSink(namespace: DurableObjectNamespace<InferEvalSpoolDurableObject>, limits: SpoolLimits)
    : (host: CaptureSinkHost) => CaptureSink {
  return () => {
    let spool = namespace.getByName(SPOOL_NAME);
    return {
      async write(event, wire, size) {
        await spool.append({
          runId: event.run_id,
          observedAt: Date.parse(event.observed_at),
          retainUntil: Date.parse(event.evidence.retention_until),
          wire,
          size,
        }, limits);
      },
    };
  };
}
