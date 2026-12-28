import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import type { AddressContext, AddressRevision, MaybePromise } from "./address-catalog";
import { isObject, reference, revision, sameScope, sequence } from "./address-catalog";
import type { AddressGatekeeper } from "./address-gatekeeper";
import type { AddressReceipt } from "./address-policy";
import {
  ADDRESS_EVENTS, type AddressEvent, type AddressEventBinding, AddressEventError,
  type AddressEventRef, type AddressEventRoute, type AddressSigner, addressed, authenticate,
  authenticateCrm, bindingId, bindingOf, eventRef, signedRequest, validateRoute,
} from "./address-event-contract";
import {
  type AddressEventDb, AddressEventStore, type AddressJob, type History, MAX_ATTEMPTS, LEASE_MS,
} from "./address-event-store";

/** Recheck the initiating adapter's own rights at the last asynchronous boundary.
 * Native callers without an adapter still use the route's management policy. */
type AssertCurrent = () => Promise<void>;
type Management = "events.manage" | "events.view" | "events.replay";
export type AddressEventsOptions = {
  db: AddressEventDb;
  routes: readonly AddressEventRoute[];
  /** Effective human permissions for this authenticated session. A viewer cannot replay. */
  authorize(ctx: AddressContext, operation: Management): MaybePromise<boolean>;
  /** Check the actual connection and current consent again on receipt, delivery and repair. */
  current(route: AddressEventBinding): MaybePromise<boolean>;
  /** Store local route consent and its audit record in the same database transaction. */
  persistLocalBinding?(previous: AddressEventBinding, next: AddressEventBinding, ctx: AddressContext): true;
  now?: () => number;
  /** Ops signs with its platform dispatch library. The default is the matching OS implementation. */
  signOps?: AddressSigner;
  /** Optional server transport for separate processes. The default passes the same signed HTTP request locally. */
  deliver?(binding: AddressEventBinding, request: Request): Promise<Response>;
};

export type AddressEffectResult = Readonly<{ revision: AddressRevision; sequence: number }>;
export type AddressDelivery = Readonly<{
  key: string;
  attempt: number;
  previous: number;
  gap: boolean;
  /** Read the latest permitted source, including when the original delivery had no matching hook. */
  reconcile: boolean;
  assertCurrent(): Promise<void>;
  /** For effects on the same SQLite database, commit the effect and receipt atomically. */
  commit(write: () => AddressEffectResult): AddressEffectResult;
}>;
export type AddressSubscriber =
  (event: AddressEvent, delivery: AddressDelivery) => MaybePromise<AddressEffectResult>;
export type AddressVisitHook<T> = {
  gate: Pick<AddressGatekeeper, "invoke" | "current">;
  visitId: string;
  context(): MaybePromise<AddressContext | null>;
  apply(ctx: AddressContext, visit: T, event: AddressEvent, delivery: AddressDelivery): MaybePromise<AddressEffectResult>;
};

type Subscription = {
  binding: string;
  resourceId?: string;
  run: (event: AddressEvent, delivery: AddressDelivery,
    bindRead: (receipt: AddressReceipt, current: () => Promise<boolean>) => void) => MaybePromise<AddressEffectResult>;
};
type Refusal = AddressEventError["reason"];
const reasonOf = (error: unknown): Refusal => error instanceof AddressEventError ? error.reason : "unavailable";
const at = (ms: number | null | undefined) => ms == null ? null : new Date(ms).toISOString();
const statusFor = (reason: Refusal) => {
  switch (reason) {
    case "unknown_route": case "wrong_transport": return 404;
    case "signature": return 401;
    case "scope": case "permission": return 403;
    case "schema": return 400;
    case "too_large": return 413;
    case "conflict": return 409;
    default: return 503;
  }
};

function checkEffect(result: AddressEffectResult, job: AddressJob): void {
  if (!isObject(result) || !revision(result.revision) || !sequence(result.sequence)
      || result.sequence < job.event.sequence) throw new AddressEventError("invalid_effect");
}

/** One worker for registered committed notices, never a business operation or task launcher. */
export class AddressEvents {
  readonly #options: AddressEventsOptions;
  readonly #routes = new Map<string, AddressEventRoute>();
  readonly #hooks = new Map<string, Map<string, Subscription>>();
  readonly #store: AddressEventStore;
  readonly #now: () => number;

  constructor(options: AddressEventsOptions) {
    this.#options = Object.freeze({ ...options });
    this.#now = options.now ?? Date.now;
    this.#store = new AddressEventStore(options.db, this.#now);
    for (const item of options.routes) {
      const r = Object.freeze({ ...item });
      validateRoute(r);
      if (this.#routes.has(r.id)) throw new AddressEventError("duplicate");
      this.#routes.set(r.id, r);
      this.#store.bind(r);
    }
  }

  #route(id: string) {
    const r = this.#routes.get(id);
    if (!r) throw new AddressEventError("unknown_route");
    return r;
  }

  /** Internal, negative-only check after the viewer has passed answer.read and
   * the binding and per-resource checks. Accept references from server claims
   * only. This cannot authorize a read, reveal a value or deliver a notice. */
  invalidated(ctx: AddressContext, id: string, resourceId: string, observed: number|string, instanceId?: string) {
    const r = this.#route(id);
    const location = r.type === "location.changed" && typeof observed === "string" &&
      /^(0|[1-9]\d{0,18})$/.test(observed) && (observed.length < 19 || observed <= "9223372036854775807");
    if (ctx.actor !== "human" || !sameScope(r, ctx) || !reference(resourceId) ||
        (!location && !sequence(observed)) || r.instanceId !== instanceId ||
        (r.resourceId !== undefined && r.resourceId !== resourceId)) throw new AddressEventError("scope");
    if (!this.#store.route(r)) throw new AddressEventError("stale");
    return this.#store.ahead(r, resourceId, observed);
  }

  #active(r: AddressEventRoute) {
    if (this.#routes.get(r.id) !== r || this.#store.route(r)?.enabled !== 1
        || Date.parse(r.expiresAt) <= this.#now()) throw new AddressEventError("inactive");
  }

  async #consent(r: AddressEventRoute) {
    this.#active(r);
    if (await this.#options.current(bindingOf(r, true)) !== true) throw new AddressEventError("permission");
    this.#active(r);
  }

  async #require(ctx: AddressContext, operation: Management, r?: AddressEventRoute) {
    if (ctx.actor !== "human" || (r && !sameScope(r, ctx))
        || await this.#options.authorize(ctx, operation) !== true) throw new AddressEventError("permission");
  }

  #subscribe(r: AddressEventRoute, name: string, hook: Subscription) {
    if (!reference(name)) throw new AddressEventError("subscriber");
    const hooks = this.#hooks.get(r.id) ?? new Map<string, Subscription>();
    if (hooks.has(name)) throw new AddressEventError("duplicate");
    hooks.set(name, hook);
    this.#hooks.set(r.id, hooks);
    return () => { if (hooks.get(name) === hook) hooks.delete(name); };
  }

  /** Register trusted handlers during server composition. Returns a targeted unsubscribe. */
  subscribe(id: string, name: string, subscriber: AddressSubscriber) {
    const r = this.#route(id);
    if (r.type === "project.visit.scheduled" || typeof subscriber !== "function") throw new AddressEventError("subscriber");
    return this.#subscribe(r, name, { binding: bindingId(r), run: subscriber });
  }

  /** A visit hook is an acquired read for one visit under a live viewer, never the event actor. */
  bindVisit<T>(id: string, name: string, hook: AddressVisitHook<T>) {
    const r = this.#route(id);
    const visitId = hook.visitId;
    if (r.type !== "project.visit.scheduled" || !reference(visitId)
        || (r.resourceId !== undefined && r.resourceId !== visitId)) throw new AddressEventError("scope");
    return this.#subscribe(r, name, {
      binding: bindingId(r), resourceId: visitId,
      run: async (event, effect, bindRead) => {
        const viewer = await hook.context();
        if (!viewer || !sameScope(viewer, r) || viewer.actor !== "human") throw new AddressEventError("permission");
        const ctx = Object.freeze({ ...viewer });
        const result = await hook.gate.invoke<T>(ctx, "visit.read", { visitId });
        if (!result.ok) throw new AddressEventError(result.error ? "unavailable" : "permission");
        const { receipt } = result;
        if (receipt.target !== visitId || !receipt.revision || !/^\d+$/.test(receipt.revision)
            || Number(receipt.revision) < event.sequence) throw new AddressEventError("stale");
        bindRead(receipt, () => hook.gate.current(ctx, receipt));
        await effect.assertCurrent();
        return hook.apply(ctx, result.value, event, effect);
      },
    });
  }

  #matching(r: AddressEventRoute, resourceId?: string) {
    const hooks = this.#hooks.get(r.id);
    if (!hooks) return [];
    return [...hooks].filter(([, hook]) => hook.binding === bindingId(r)
      && (!resourceId || !hook.resourceId || hook.resourceId === resourceId)).map(([name]) => name);
  }

  /** Capture in the source transaction or relay its immutable committed outbox. No network I/O. */
  enqueue(id: string, input: AddressEventRef) {
    const r = this.#route(id);
    if (ADDRESS_EVENTS[r.type].mode === "paired") throw new AddressEventError("wrong_transport");
    const ref = eventRef(input);
    addressed(r, ref);
    if (!this.#store.route(r)) throw new AddressEventError("stale");
    // Pausing stops delivery, not the producer's durable intent.
    return { eventId: ref.eventId, queued: this.#store.enqueue(r, ref) };
  }

  #accept(r: AddressEventRoute, ref: AddressEventRef, native?: { superseded: boolean; gap: boolean }) {
    this.#active(r);
    return { ...this.#store.accept(r, ref, this.#matching(r, ref.resourceId), native),
      eventId: ref.eventId, destination: r.id };
  }

  #refuse(r: AddressEventRoute | undefined, error: unknown) {
    const reason = reasonOf(error);
    if (r) this.#store.log(r, "denied", undefined, undefined, reason);
    return new Response(null, { status: statusFor(reason), headers: { "cache-control": "no-store" } });
  }

  /** Dedicated callback endpoint. An accepted transport receipt says nothing about effects. */
  async receive(id: string, request: Request): Promise<Response> {
    const r = this.#routes.get(id);
    try {
      if (!r) throw new AddressEventError("unknown_route");
      this.#active(r);
      const { ref, probe } = await authenticate(r, request, this.#now());
      await this.#consent(r);
      if (probe) {
        this.#store.heartbeat(r, true);
        return Response.json({ accepted: true, probe: true, eventId: ref.eventId, destination: r.id }, { status: 202 });
      }
      return Response.json(this.#accept(r, ref), { status: 202 });
    } catch (error) {
      return this.#refuse(r, error);
    }
  }

  /** CRM has its own signature headers, pairing and durable source event. Never accept it as a generic callback. */
  async receiveCrm(id: string, request: Request,
                   receive: (original: Request, binding: AddressEventBinding) => Promise<Response>): Promise<Response> {
    const r = this.#routes.get(id);
    try {
      if (!r) throw new AddressEventError("unknown_route");
      this.#active(r);
      const { ref, original } = await authenticateCrm(r, request, this.#now());
      await this.#consent(r);
      const response = await receive(original, bindingOf(r, true));
      if (!response.ok) {
        this.#store.log(r, "denied", undefined, undefined, "paired_receiver");
        return new Response(null, { status: response.status });
      }
      const native: unknown = JSON.parse(await readTextCapped(response, 1024));
      if (!isObject(native) || native.received !== true || typeof native.duplicate !== "boolean"
          || typeof native.gap !== "boolean" || (native.outcome !== "published" && native.outcome !== "superseded")) {
        throw new AddressEventError("unavailable");
      }
      await this.#consent(r);
      const receipt = this.#accept(r, ref, { superseded: native.outcome === "superseded", gap: native.gap });
      return Response.json(receipt, { status: 202 });
    } catch (error) {
      return this.#refuse(r, error);
    }
  }

  async #send(r: AddressEventRoute, ref: AddressEventRef, probe: boolean, assertCurrent?: AssertCurrent) {
    const request = await signedRequest(r, ref, this.#now(), probe,
      ADDRESS_EVENTS[r.type].source === "InferOps" ? this.#options.signOps : undefined);
    await this.#consent(r);
    if (assertCurrent) {
      await assertCurrent();
      this.#active(r);
    }
    const response = this.#options.deliver ? await this.#options.deliver(bindingOf(r, true), request)
      : await this.receive(r.id, request);
    if (response.status === 409) throw new AddressEventError("conflict");
    if (response.status >= 400 && response.status < 500) throw new AddressEventError("permission");
    if (response.status !== 202) throw new AddressEventError("unavailable");
    const body: unknown = JSON.parse(await readTextCapped(response, 1024));
    if (!isObject(body) || body.accepted !== true || body.eventId !== ref.eventId || body.destination !== r.id
        || (probe && body.probe !== true)
        || (!probe && typeof body.duplicate !== "boolean")) throw new AddressEventError("unavailable");
  }

  async #work(r: AddressEventRoute, job: AddressJob) {
    const store = this.#store;
    const hook = this.#hooks.get(r.id)?.get(job.subscriber);
    let reread: AddressReceipt | undefined;
    let current: (() => Promise<boolean>) | undefined;
    const check = () => {
      store.assertCurrent(r, job);
      if (job.subscriber && (!hook || this.#hooks.get(r.id)?.get(job.subscriber) !== hook
          || hook.binding !== bindingId(r) || (hook.resourceId && hook.resourceId !== job.event.resourceId))) {
        throw new AddressEventError("unmatched");
      }
    };
    const assertCurrent = async () => {
      await this.#consent(r);
      if (current && !await current()) throw new AddressEventError("permission");
      check();
    };
    let committed = false;
    const commit = (write: () => AddressEffectResult) => {
      const result = store.atomic(() => {
        check();
        const out = write();
        checkEffect(out, job);
        if (reread && (String(out.revision) !== reread.revision || out.sequence !== Number(reread.revision))) {
          throw new AddressEventError("invalid_effect");
        }
        check();
        store.finish(r, job, "applied", { revision: String(out.revision), sequence: out.sequence, reread });
        return out;
      });
      committed = true;
      return result;
    };

    try {
      await assertCurrent();
      if (!job.subscriber) {
        if (ADDRESS_EVENTS[r.type].mode === "local") this.#accept(r, job.event);
        else await this.#send(r, job.event, false);
        store.atomic(() => store.finish(r, job, "accepted"));
        return;
      }
      if (!hook) throw new AddressEventError("unmatched");
      const gap = job.event.sequence > job.previous + 1;
      const effect = Object.freeze({
        key: job.key, attempt: job.attempts, previous: job.previous, gap,
        reconcile: gap || job.reconcile, assertCurrent, commit,
      });
      const outcome = await hook.run(addressed(r, job.event), effect, (read, verify) => {
        reread = read;
        current = verify;
      });
      if (!committed) {
        await assertCurrent();
        commit(() => outcome);
      }
    } catch (error) {
      // A crash after an atomic effect must not turn the completed delivery back into a retry.
      if (committed || !store.owns(job)) return;
      const reason = reasonOf(error);
      const status = reason === "superseded" || reason === "unmatched" ? reason
        : reason === "permission" || reason === "inactive" ? "denied" : "failed";
      store.atomic(() => store.finish(r, job, status, { reason, retry: reason === "unavailable" || reason === "stale" }));
    }
  }

  /** Bounded worker tick. The host owns scheduling. Leased jobs survive a dead process. */
  async drain(limit = 32): Promise<number> {
    if (!sequence(limit) || limit < 1 || limit > 100) throw new AddressEventError("schema");
    let processed = 0;
    const routes = [...this.#routes.values()];
    // One commit for all routes. On a host's SQLite file each commit waits for the disk and blocks the process.
    this.#store.atomic(() => { for (const r of routes) this.#store.heartbeat(r); });
    while (processed < limit) {
      let progress = false;
      for (const r of routes) {
        if (this.#store.route(r)?.enabled !== 1 || Date.parse(r.expiresAt) <= this.#now()) continue;
        const job = this.#store.claim(r);
        if (!job) continue;
        progress = true;
        await this.#work(r, job);
        if (++processed === limit) break;
      }
      if (!progress) break;
    }
    return processed;
  }

  async pause(ctx: AddressContext, id: string, assertCurrent?: AssertCurrent) {
    const r = this.#route(id);
    await this.#require(ctx, "events.manage", r);
    if (assertCurrent) await assertCurrent();
    this.#store.enabled(r, false);
  }

  async enable(ctx: AddressContext, id: string, assertCurrent?: AssertCurrent) {
    const r = this.#route(id);
    await this.#require(ctx, "events.manage", r);
    if (Date.parse(r.expiresAt) <= this.#now() || await this.#options.current(bindingOf(r, true)) !== true) {
      throw new AddressEventError("permission");
    }
    await this.#require(ctx, "events.manage", r);
    if (assertCurrent) await assertCurrent();
    if (Date.parse(r.expiresAt) <= this.#now()) throw new AddressEventError("permission");
    this.#store.enabled(r, true);
  }

  #local(r: AddressEventRoute) {
    return ADDRESS_EVENTS[r.type].mode === "local" && r.enabled && r.secret === undefined && r.instanceId === undefined
      && Date.parse(r.expiresAt) > this.#now() && this.#options.persistLocalBinding !== undefined;
  }

  /** Replace only a suspended local connection. Do not extend its consent or change the endpoint.
   * The trusted host supplies the full subscriber set and a final authorization check. */
  async rebindLocal(ctx: AddressContext, id: string,
    expected: Pick<AddressEventBinding, "connectionId" | "generation">,
    consumers: Readonly<Record<string, AddressSubscriber>>, assertCurrent: () => Promise<void>) {
    const r = this.#route(id);
    const persist = this.#options.persistLocalBinding;
    const registered = Object.entries(consumers);
    const connection = expected.connectionId;
    const generation = expected.generation;
    await this.#require(ctx, "events.manage", r);
    if (!persist || !this.#local(r)) throw new AddressEventError("permission");
    if (connection !== r.connectionId || generation !== r.generation) throw new AddressEventError("stale");
    if (await this.#options.current(bindingOf(r, true)) !== true) throw new AddressEventError("permission");
    const next = Object.freeze({ ...r, connectionId: crypto.randomUUID(), generation: r.generation + 1 });
    validateRoute(next);
    await this.#require(ctx, "events.manage", r);
    await assertCurrent();
    if (this.#routes.get(id) !== r) throw new AddressEventError("stale");
    const names = this.#matching(r);
    if (!names.length || names.length !== registered.length) throw new AddressEventError("subscriber");
    const hooks = new Map<string, Subscription>();
    for (const [name, run] of registered) {
      if (!names.includes(name) || typeof run !== "function") throw new AddressEventError("subscriber");
      hooks.set(name, { binding: bindingId(next), run });
    }
    this.#store.replacePaused(r, next, names, () => persist(r, next, ctx));
    // No await between the durable commit and installing the replacement. An old
    // unsubscribe function can touch only the old map.
    this.#hooks.set(id, hooks);
    this.#routes.set(id, next);
  }

  async rebind(ctx: AddressContext, id: string, replacement: AddressEventRoute) {
    const r = this.#route(id);
    const next = Object.freeze({ ...replacement });
    await this.#require(ctx, "events.manage", r);
    validateRoute(next);
    if (next.id !== id || next.type !== r.type || !sameScope(next, r)
        || next.generation <= r.generation || Date.parse(next.expiresAt) <= this.#now()
        || await this.#options.current(bindingOf(next)) !== true) throw new AddressEventError("scope");
    await this.#require(ctx, "events.manage", r);
    this.#store.bind(next, r);
    this.#hooks.delete(id);
    this.#routes.set(id, next);
  }

  /** Target only this committed id. An unmatched receipt is re-evaluated against current hooks. */
  async repair(ctx: AddressContext, id: string, eventId: string, subscriber?: string, assertCurrent?: AssertCurrent) {
    const r = this.#route(id);
    await this.#require(ctx, "events.replay", r);
    await this.#consent(r);
    await this.#require(ctx, "events.replay", r);
    if (assertCurrent) await assertCurrent();
    this.#active(r);
    return this.#store.repair(r, eventId, resourceId =>
      this.#matching(r, resourceId).filter(name => subscriber === undefined || name === subscriber));
  }

  /** A harmless signed loop through the receiver. Does not create a business event or invoke a subscriber. */
  async probe(ctx: AddressContext, id: string, assertCurrent?: AssertCurrent) {
    const r = this.#route(id);
    await this.#require(ctx, "events.manage", r);
    await this.#consent(r);
    if (ADDRESS_EVENTS[r.type].mode !== "callback") throw new AddressEventError("wrong_transport");
    const eventId = crypto.randomUUID();
    await this.#send(r, {
      eventId, resourceId: "probe", revision: 1, sequence: 1, occurredAt: new Date(this.#now()).toISOString(),
      actorId: ctx.principalId, correlationId: eventId, causationId: eventId,
    }, true, assertCurrent);
    return { accepted: true, consumers: this.#matching(r).length };
  }

  async inspect(ctx: AddressContext, limit = 100) {
    await this.#require(ctx, "events.view");
    if (!sequence(limit) || limit < 1 || limit > 1000) throw new AddressEventError("schema");
    const routes = [];
    const deliveries = [];
    for (const r of this.#routes.values()) {
      if (!sameScope(ctx, r)) continue;
      const row = this.#store.route(r);
      if (!row) continue;
      const history = this.#store.history(r.id, limit);
      const matching = history.filter(h => h.binding === bindingId(r));
      const pending = this.#store.pending(r);
      let active = false;
      try { await this.#consent(r); active = true; } catch { /* disclose only the bounded state */ }
      const consumers = this.#matching(r);
      const last = this.#store.latest(r, "applied");
      routes.push({
        ...bindingOf(r), ...ADDRESS_EVENTS[r.type], enabled: !!row.enabled, active, consumers,
        canRebind: this.#local(r) && !row.enabled && this.#store.settledPause(r, consumers),
        paused: !row.enabled, workerAt: at(row.worker_at), checkedAt: at(row.checked_at),
        lastReceipt: at(this.#store.latest(r, "received")?.at),
        lastEffect: at(last?.at), appliedRevision: last?.revision ?? null, outstanding: pending.outstanding,
        stalled: pending.stalled, lagMs: pending.oldest === null ? 0 : this.#now() - pending.oldest,
        failure: matching.find(h => h.reason)?.reason ?? null,
      });
      for (const h of history) deliveries.push(historyEntry(r, h));
    }
    await this.#require(ctx, "events.view");
    return { routes, deliveries: deliveries.toSorted((a, b) => a.cursor - b.cursor),
      maxAttempts: MAX_ATTEMPTS, leaseMs: LEASE_MS };
  }
}

function historyEntry(r: AddressEventRoute, row: History) {
  const ref = row.ref ? eventRef(JSON.parse(row.ref)) : undefined;
  const spec = ADDRESS_EVENTS[r.type];
  const [, , , , , connectionId, generation, issuer] = JSON.parse(row.binding) as
    [string, string, string, string, string, string, number, string];
  return {
    cursor: row.id, routeId: r.id, type: r.type, companyId: r.companyId, spaceId: r.spaceId,
    environment: r.environment, connectionId, generation, status: row.status, subscriber: row.subscriber,
    reason: row.reason, at: at(row.at), source: spec.source, destination: spec.destination,
    kind: spec.kind, version: spec.version, issuer,
    ...(ref && {
      eventId: ref.eventId, intentId: ref.eventId, resourceId: ref.resourceId, revision: String(ref.revision),
      sequence: ref.sequence, actorId: ref.actorId, causationId: ref.causationId, correlationId: ref.correlationId,
      committedAt: ref.occurredAt, receivedAt: at(row.received_at),
      signed: row.received_at !== null && spec.mode !== "local",
    }),
    ...(row.status === "applied" && { appliedAt: at(row.at), appliedRevision: row.revision }),
    ...(row.reread && { reread: JSON.parse(row.reread) as AddressReceipt }),
  };
}

export function createAddressEvents(options: AddressEventsOptions): AddressEvents {
  return new AddressEvents(options);
}
