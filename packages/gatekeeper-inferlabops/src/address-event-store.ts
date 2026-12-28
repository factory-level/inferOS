import {
  ADDRESS_EVENTS, AddressEventError, type AddressEventRef, type AddressEventRoute, bindingId, eventRef,
} from "./address-event-contract";
import type { AddressReceipt } from "./address-policy";

type SqlArg = string | number | null;
/** Synchronous SQLite surface shared by Durable Objects, Bun and Node. No async work in transactions. */
export type AddressEventDb = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...args: SqlArg[]): unknown;
    get(...args: SqlArg[]): unknown;
    all(...args: SqlArg[]): unknown[];
  };
  transactionSync?<T>(write: () => T): T;
};

/** In a Durable Object use its existing transactional SQL storage. */
export function addressEventStorage(storage: DurableObjectStorage): AddressEventDb {
  return {
    exec: sql => storage.sql.exec(sql),
    prepare: sql => ({
      run: (...args) => storage.sql.exec(sql, ...args),
      get: (...args) => storage.sql.exec(sql, ...args).toArray()[0],
      all: (...args) => storage.sql.exec(sql, ...args).toArray(),
    }),
    transactionSync: write => storage.transactionSync(write),
  };
}

const schema = [
  `CREATE TABLE IF NOT EXISTS address_routes (
    id TEXT PRIMARY KEY, binding TEXT NOT NULL, enabled INTEGER NOT NULL,
    checked_at INTEGER, worker_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS address_inbox (
    notice TEXT PRIMARY KEY, binding TEXT NOT NULL, stream TEXT NOT NULL, ref TEXT NOT NULL,
    created_at INTEGER NOT NULL, received_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS address_heads (
    stream TEXT PRIMARY KEY, sequence INTEGER NOT NULL, notice TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS address_cursors (
    stream TEXT NOT NULL, subscriber TEXT NOT NULL, sequence INTEGER NOT NULL, revision TEXT NOT NULL,
    PRIMARY KEY (stream, subscriber))`,
  // An empty subscriber is the outbound dispatch. A receipt only completes that job.
  `CREATE TABLE IF NOT EXISTS address_deliveries (
    notice TEXT NOT NULL, subscriber TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL,
    due INTEGER NOT NULL, lease TEXT, repair INTEGER NOT NULL, PRIMARY KEY (notice, subscriber))`,
  "CREATE INDEX IF NOT EXISTS address_due ON address_deliveries (status, due)",
  "CREATE INDEX IF NOT EXISTS address_bindings ON address_inbox (binding, stream)",
  "CREATE INDEX IF NOT EXISTS address_resource ON address_inbox (stream)",
  `CREATE TABLE IF NOT EXISTS address_history (
    id INTEGER PRIMARY KEY, route TEXT NOT NULL, binding TEXT NOT NULL, notice TEXT, subscriber TEXT,
    status TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL, revision TEXT, reread TEXT)`,
  "CREATE INDEX IF NOT EXISTS address_route_history ON address_history (route, id)",
  "CREATE INDEX IF NOT EXISTS address_notice_history ON address_history (notice, status, id)",
];

export type AddressHistoryStatus = "queued" | "received" | "duplicate" | "unmatched" | "matched" | "failed" |
  "retrying" | "retried" | "denied" | "superseded" | "applied" | "repaired" | "paused" | "enabled" |
  "rebound" | "probe" | "accepted";

type Notice = { notice: string; stream: string; binding: string; ref: string; created_at: number; received_at: number | null };
type Job = Notice & {
  subscriber: string; attempts: number; status: string; due: number; lease: string; repair: number;
};
type RouteRow = { binding: string; enabled: number; checked_at: number | null; worker_at: number | null };
export type History = {
  id: number; at: number; route: string; binding: string; subscriber: string | null;
  status: AddressHistoryStatus; reason: string | null; revision: string | null; reread: string | null;
  ref: string | null; received_at: number | null; created_at: number | null;
};
export type AddressJob = Job & { event: AddressEventRef; previous: number; key: string; reconcile: boolean };

export const MAX_ATTEMPTS = 5;
export const LEASE_MS = 120_000;

// Source, destination and scope, independent of the hook's current connection generation. A
// rebind cannot replay an already accepted id or make an old release newer than its withdrawal.
function origin(r: AddressEventRoute): string[] {
  const spec = ADDRESS_EVENTS[r.type];
  return [r.environment, r.companyId, r.spaceId, spec.source, r.instanceId ?? r.issuer ?? spec.source, spec.destination];
}
const identity = (r: AddressEventRoute, eventId: string) => JSON.stringify([...origin(r), eventId]);
const streamOf = (r: AddressEventRoute, ref: Pick<AddressEventRef, "resourceId">) =>
  JSON.stringify([...origin(r), ADDRESS_EVENTS[r.type].kind, ref.resourceId]);

export class AddressEventStore {
  readonly #db: AddressEventDb;
  readonly #now: () => number;

  constructor(db: AddressEventDb, now: () => number) {
    this.#db = db;
    this.#now = now;
    for (const sql of schema) db.exec(sql);
  }

  #write(sql: string, ...args: SqlArg[]) { this.#db.prepare(sql).run(...args); }
  #get<T>(sql: string, ...args: SqlArg[]) {
    return this.#db.prepare(sql).get(...args) as T | null | undefined;
  }

  /** A savepoint composes with a source transaction. Durable Objects provide transactionSync. */
  atomic<T>(write: () => T): T {
    if (this.#db.transactionSync) return this.#db.transactionSync(write);
    this.#db.exec("SAVEPOINT gatekeeper_address");
    try {
      const result = write();
      this.#db.exec("RELEASE gatekeeper_address");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK TO gatekeeper_address");
      this.#db.exec("RELEASE gatekeeper_address");
      throw error;
    }
  }

  bind(r: AddressEventRoute, previous?: AddressEventRoute) {
    this.atomic(() => {
      if (previous) {
        if (!this.route(previous)) throw new AddressEventError("stale");
        // Retire undelivered work under its own binding. A replacement cannot silently
        // adopt credentials or a hook from the old generation.
        this.#write(`INSERT INTO address_history (route,binding,notice,subscriber,status,reason,at)
          SELECT ?,n.binding,n.notice,nullif(d.subscriber,''),'superseded','rebound',?
          FROM address_inbox n JOIN address_deliveries d ON d.notice=n.notice
          WHERE n.binding=? AND d.status IN ('queued','handling','retrying')`,
          previous.id, this.#now(), bindingId(previous));
        this.#write(`UPDATE address_deliveries SET status='superseded',lease=NULL
          WHERE status IN ('queued','handling','retrying')
          AND notice IN (SELECT notice FROM address_inbox WHERE binding=?)`, bindingId(previous));
        this.#write("UPDATE address_routes SET binding=?, enabled=?, checked_at=NULL, worker_at=NULL WHERE id=?",
          bindingId(r), +r.enabled, r.id);
        this.log(r, "rebound");
      } else {
        this.#write("INSERT OR IGNORE INTO address_routes (id,binding,enabled) VALUES (?,?,?)",
          r.id, bindingId(r), +r.enabled);
        const stored = this.route(r);
        if (!stored) throw new AddressEventError("stale");
        if (!r.enabled && stored.enabled) {
          this.#write("UPDATE address_routes SET enabled=0,checked_at=NULL WHERE id=?", r.id);
          this.log(r, "paused");
        }
      }
    });
  }

  route(r: AddressEventRoute) {
    return this.#get<RouteRow>("SELECT * FROM address_routes WHERE id=? AND binding=?", r.id, bindingId(r));
  }

  /** Read-only invalidation floor for the source's own monotone counter.
   * A committed local outbox entry can precede callback acceptance. Include the
   * current binding's outstanding intents without acknowledging or applying them.
   * Provider channels with no local outbox contribute only authenticated heads. */
  ahead(r: AddressEventRoute, resourceId: string, observed: number|string): boolean {
    const stream = streamOf(r, { resourceId });
    // Location edits have their own delivery counter. A site's version comes from
    // the project head, so the first delivery can invalidate e.g. revision 133.
    // Fail closed on a malformed version, even while the outbox is paused.
    if (r.type === "location.changed") {
      return !!this.#get(`SELECT 1 FROM (
        SELECT json_extract(ref, '$.revision') AS value FROM address_inbox
          WHERE notice=(SELECT notice FROM address_heads WHERE stream=?)
        UNION ALL
        SELECT json_extract(ref, '$.revision') AS value FROM address_inbox
          WHERE stream=? AND binding=? AND received_at IS NULL
      ) WHERE value IS NULL OR typeof(value) NOT IN ('text','integer')
        OR CAST(value AS INTEGER)<0 OR CAST(CAST(value AS INTEGER) AS TEXT)<>CAST(value AS TEXT)
        OR CAST(value AS INTEGER)>CAST(? AS INTEGER) LIMIT 1`, stream, stream, bindingId(r), observed);
    }
    if (this.#get("SELECT 1 FROM address_heads WHERE stream=? AND sequence>?", stream, observed)) return true;
    if (ADDRESS_EVENTS[r.type].mode === "paired") return false;
    return !!this.#get(`SELECT 1 FROM address_inbox WHERE stream=? AND binding=? AND received_at IS NULL
      AND json_extract(ref, '$.sequence')>? LIMIT 1`, stream, bindingId(r), observed);
  }

  /** A pause stops delivery, but producers can still enqueue. Check the complete source
   * streams, including a received head for which there was never a matching subscriber. */
  settledPause(r: AddressEventRoute, subscribers: readonly string[]) {
    if (!subscribers.length || this.route(r)?.enabled !== 0 || this.pending(r).outstanding) return false;
    const binding = bindingId(r);
    if (this.#get("SELECT 1 FROM address_inbox WHERE binding=? AND received_at IS NULL LIMIT 1", binding)) return false;
    return subscribers.every(name => !this.#get(`SELECT 1 FROM address_inbox n
      JOIN address_heads h ON h.stream=n.stream AND h.notice=n.notice
      WHERE n.binding=? AND NOT EXISTS (SELECT 1 FROM address_deliveries d
        WHERE d.notice=n.notice AND d.subscriber=? AND d.status='applied') LIMIT 1`, binding, name));
  }

  /** The host's durable consent, pause, new binding and audit must survive as one unit. */
  replacePaused(r: AddressEventRoute, next: AddressEventRoute, subscribers: readonly string[], persist: () => true) {
    this.atomic(() => {
      if (!this.route(r) || Date.parse(r.expiresAt) <= this.#now()) throw new AddressEventError("stale");
      if (!this.settledPause(r, subscribers)) throw new AddressEventError("busy");
      this.#write(`UPDATE address_routes SET binding=?,checked_at=NULL,worker_at=NULL
        WHERE id=? AND binding=? AND enabled=0`, bindingId(next), r.id, bindingId(r));
      if (this.route(next)?.enabled !== 0 || persist() !== true) throw new AddressEventError("stale");
      this.log(next, "rebound");
    });
  }

  enabled(r: AddressEventRoute, enabled: boolean) {
    this.atomic(() => {
      if (!this.route(r)) throw new AddressEventError("stale");
      this.#write("UPDATE address_routes SET enabled=?,checked_at=NULL WHERE id=?", +enabled, r.id);
      this.log(r, enabled ? "enabled" : "paused");
    });
  }

  heartbeat(r: AddressEventRoute, probe = false) {
    if (probe) {
      this.#write("UPDATE address_routes SET checked_at=? WHERE id=? AND binding=?", this.#now(), r.id, bindingId(r));
      this.log(r, "probe");
    } else {
      this.#write("UPDATE address_routes SET worker_at=? WHERE id=? AND binding=?", this.#now(), r.id, bindingId(r));
    }
  }

  log(r: AddressEventRoute, status: AddressHistoryStatus, notice?: string, subscriber?: string,
      reason?: string, rev?: string, reread?: AddressReceipt) {
    this.#write(`INSERT INTO address_history (route,binding,notice,subscriber,status,reason,at,revision,reread)
      VALUES (?,?,?,?,?,?,?,?,?)`, r.id, bindingId(r), notice ?? null, subscriber || null, status, reason ?? null,
      this.#now(), rev ?? null, reread ? JSON.stringify(reread) : null);
  }

  #notice(r: AddressEventRoute, ref: AddressEventRef) {
    const notice = identity(r, ref.eventId);
    const stream = streamOf(r, ref);
    const binding = bindingId(r);
    const raw = JSON.stringify(ref);
    this.#write("INSERT OR IGNORE INTO address_inbox (notice,binding,stream,ref,created_at) VALUES (?,?,?,?,?)",
      notice, binding, stream, raw, this.#now());
    const row = this.#get<Notice>("SELECT * FROM address_inbox WHERE notice=?", notice);
    if (!row || row.ref !== raw) throw new AddressEventError("conflict");
    if (row.binding !== binding) {
      // A delayed local outbox retry can name an already received event from before
      // a rebind. It earns no new delivery. Callback and paired identities stay exact.
      if (row.received_at === null || ADDRESS_EVENTS[r.type].mode !== "local") throw new AddressEventError("conflict");
      const [, , , , , connectionId, generation] = JSON.parse(row.binding);
      if (!Number.isSafeInteger(generation) || generation < 0 || generation >= r.generation ||
          bindingId({ ...r, connectionId, generation }) !== row.binding) throw new AddressEventError("conflict");
    }
    return row;
  }

  #queue(row: Notice, subscriber: string, repair = false) {
    this.#write(`INSERT OR IGNORE INTO address_deliveries (notice,subscriber,status,attempts,due,repair)
      VALUES (?,?,'queued',0,?,?)`, row.notice, subscriber, this.#now(), +repair);
  }

  enqueue(r: AddressEventRoute, ref: AddressEventRef) {
    return this.atomic(() => {
      const row = this.#notice(r, ref);
      const exists = this.#get("SELECT 1 FROM address_deliveries WHERE notice=? AND subscriber=''", row.notice);
      if (exists || row.received_at !== null) return false;
      this.#queue(row, "");
      this.log(r, "queued", row.notice);
      return true;
    });
  }

  /** Inbox, event-id checkpoint, latest known source sequence and effect jobs commit as one. */
  accept(r: AddressEventRoute, ref: AddressEventRef, subscribers: string[],
         native?: { superseded: boolean; gap: boolean }) {
    return this.atomic(() => {
      const row = this.#notice(r, ref);
      const { notice, stream } = row;
      const duplicate = row.received_at !== null;
      if (duplicate) {
        this.log(r, "duplicate", notice);
        return { accepted: true, duplicate };
      }
      this.#write("UPDATE address_inbox SET received_at=? WHERE notice=?", this.#now(), notice);
      this.log(r, "received", notice);
      // The paired inbox may already have a newer relationship that this worker missed.
      // A superseded sequence is a floor, never a valid head for a repair or a subscriber.
      this.#write(`INSERT INTO address_heads (stream,sequence,notice) VALUES (?,?,?)
        ON CONFLICT(stream) DO UPDATE SET sequence=excluded.sequence,notice=excluded.notice
        WHERE excluded.sequence > address_heads.sequence`, stream, ref.sequence, native?.superseded ? "" : notice);
      if (!this.#latest(row)) this.log(r, "superseded", notice);
      else if (!subscribers.length) this.log(r, "unmatched", notice);
      else for (const subscriber of subscribers) {
        this.#queue(row, subscriber, native?.gap);
        this.log(r, "matched", notice, subscriber);
      }
      return { accepted: true, duplicate };
    });
  }

  #latest(row: Notice) {
    return !!this.#get("SELECT 1 FROM address_heads WHERE stream=? AND notice=?", row.stream, row.notice);
  }

  #previous(row: Notice, subscriber: string): number {
    return this.#get<{ sequence: number }>(
      "SELECT sequence FROM address_cursors WHERE stream=? AND subscriber=?", row.stream, subscriber)?.sequence ?? 0;
  }

  claim(r: AddressEventRoute): AddressJob | undefined {
    return this.atomic(() => {
      const now = this.#now();
      const row = this.#get<Job>(`SELECT n.*,d.subscriber,d.attempts,d.status,d.due,d.repair FROM address_deliveries d
        JOIN address_inbox n ON n.notice=d.notice WHERE n.binding=? AND d.due<=?
        AND d.status IN ('queued','retrying','handling')
        ORDER BY d.due,n.created_at,d.rowid LIMIT 1`, bindingId(r), now);
      if (!row) return;
      if (row.attempts >= MAX_ATTEMPTS) {
        this.#write("UPDATE address_deliveries SET status='failed',lease=NULL WHERE notice=? AND subscriber=?",
          row.notice, row.subscriber);
        this.log(r, "failed", row.notice, row.subscriber, "stalled");
        return;
      }
      const lease = crypto.randomUUID();
      const claimed = this.#get<{ attempts: number }>(`UPDATE address_deliveries SET
        status='handling',attempts=attempts+1,lease=?,due=? WHERE notice=? AND subscriber=? AND due<=?
        AND status IN ('queued','retrying','handling') RETURNING attempts`,
        lease, now + LEASE_MS, row.notice, row.subscriber, now);
      if (!claimed) return;
      if (claimed.attempts > 1) this.log(r, "retried", row.notice, row.subscriber);
      const previous = this.#previous(row, row.subscriber);
      const prior = previous > 0 && this.#get<{ binding: string }>(
        `SELECT h.binding FROM address_history h JOIN address_inbox n ON n.notice=h.notice
          WHERE n.stream=? AND h.subscriber=? AND h.status='applied' ORDER BY h.id DESC LIMIT 1`,
        row.stream, row.subscriber);
      const reconcile = !!row.repair || claimed.attempts > 1 || now - row.created_at >= LEASE_MS
        || (previous > 0 && (!prior || prior.binding !== row.binding));
      return { ...row, attempts: claimed.attempts, lease, event: eventRef(JSON.parse(row.ref)),
        previous, reconcile, key: JSON.stringify([row.notice, row.subscriber]) };
    });
  }

  owns(job: AddressJob) {
    return !!this.#get(`SELECT 1 FROM address_deliveries WHERE notice=? AND subscriber=?
      AND status='handling' AND lease=? AND due>?`, job.notice, job.subscriber, job.lease, this.#now());
  }

  assertCurrent(r: AddressEventRoute, job: AddressJob) {
    if (this.route(r)?.enabled !== 1 || Date.parse(r.expiresAt) <= this.#now()) throw new AddressEventError("inactive");
    if (!this.owns(job)) throw new AddressEventError("stale");
    if (job.subscriber && (!this.#latest(job) || this.#previous(job, job.subscriber) >= job.event.sequence)) {
      throw new AddressEventError("superseded");
    }
  }

  /** Finish while holding the same write transaction as an optional synchronous local effect. */
  finish(r: AddressEventRoute, job: AddressJob, status: "applied" | "accepted" | "superseded" |
      "denied" | "unmatched" | "failed", options: {
    reason?: string; revision?: string; sequence?: number; reread?: AddressReceipt; retry?: boolean;
  } = {}) {
    if (!this.owns(job)) throw new AddressEventError("stale");
    if (status === "applied") {
      this.#write(`INSERT INTO address_cursors (stream,subscriber,sequence,revision) VALUES (?,?,?,?)
        ON CONFLICT(stream,subscriber) DO UPDATE SET sequence=excluded.sequence,revision=excluded.revision
        WHERE excluded.sequence > address_cursors.sequence`,
        job.stream, job.subscriber, options.sequence!, options.revision!);
    }
    const retry = options.retry && job.attempts < MAX_ATTEMPTS;
    const due = this.#now() + (retry ? 1000 * 2 ** (job.attempts - 1) : 0);
    const state = retry ? "retrying" : status;
    this.#write("UPDATE address_deliveries SET status=?,due=?,lease=NULL WHERE notice=? AND subscriber=? AND lease=?",
      state, due, job.notice, job.subscriber, job.lease);
    this.log(r, state, job.notice, job.subscriber, options.reason, options.revision, options.reread);
  }

  repair(r: AddressEventRoute, eventId: string, matching: (resourceId: string) => string[]) {
    return this.atomic(() => {
      const row = this.#get<Notice>("SELECT * FROM address_inbox WHERE notice=? AND binding=?",
        identity(r, eventId), bindingId(r));
      if (!row) throw new AddressEventError("missing_event");
      if (row.received_at !== null && !this.#latest(row)) {
        this.log(r, "superseded", row.notice);
        return 0;
      }
      const targets = row.received_at === null ? [""] : matching(eventRef(JSON.parse(row.ref)).resourceId);
      if (!targets.length) throw new AddressEventError("unmatched");
      let count = 0;
      for (const subscriber of targets) {
        const prior = this.#get<{ status: string; due: number }>(
          "SELECT status,due FROM address_deliveries WHERE notice=? AND subscriber=?", row.notice, subscriber);
        if (!prior) this.#queue(row, subscriber, true);
        else if (["failed", "denied", "unmatched"].includes(prior.status)
            || (prior.status === "handling" && prior.due <= this.#now())) {
          this.#write(`UPDATE address_deliveries SET status='queued',attempts=0,due=?,repair=1,lease=NULL
            WHERE notice=? AND subscriber=?`, this.#now(), row.notice, subscriber);
        } else continue;
        this.log(r, "repaired", row.notice, subscriber);
        count++;
      }
      return count;
    });
  }

  history(routeId: string, limit: number): History[] {
    // A successful redelivery cannot retroactively give an earlier attempt a signed receipt.
    return this.#db.prepare(`SELECT h.*,n.ref,n.created_at,
      CASE WHEN EXISTS(SELECT 1 FROM address_history a
        WHERE a.notice=h.notice AND a.status='received' AND a.id<=h.id) THEN n.received_at END AS received_at
      FROM address_history h
      LEFT JOIN address_inbox n ON n.notice=h.notice WHERE h.route=? ORDER BY h.id DESC LIMIT ?`)
      .all(routeId, limit) as History[];
  }

  /** Health must not depend on how many diagnostics the operator requested. */
  latest(r: AddressEventRoute, status: "received" | "applied") {
    return this.#get<Pick<History, "at" | "revision">>(
      "SELECT at,revision FROM address_history WHERE route=? AND binding=? AND status=? ORDER BY id DESC LIMIT 1",
      r.id, bindingId(r), status);
  }

  pending(r: AddressEventRoute) {
    return this.#get<{ outstanding: number; oldest: number | null; stalled: number }>(`
      SELECT count(*) AS outstanding,min(n.created_at) AS oldest,
        count(CASE WHEN d.due<=? AND (d.status='handling' OR d.due<=?) THEN 1 END) AS stalled
      FROM address_deliveries d JOIN address_inbox n ON n.notice=d.notice
      WHERE n.binding=? AND d.status IN ('queued','retrying','handling')`,
      this.#now(), this.#now() - LEASE_MS, bindingId(r))!;
  }
}
