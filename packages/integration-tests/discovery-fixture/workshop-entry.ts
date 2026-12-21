// The real Workshop Worker (its validated build), with a token-guarded `/__fixture/*` control
// surface for the InferOps discovery suites. See README.md for what each control does.
//
// Nothing here replaces a production path. Seeding uses the Workshop's own methods (sign-in,
// newWorkspace, open, createGadget, importBlueprint, propagateBlueprint) and controls drive the
// same native transitions the unit suites drive (discovery-authority.test.ts). The few writes made
// straight to Durable Object storage are the ones there is no API for without another product
// (a workspace's InferLab Space, a gadget's head commit, a collaborator's grant), and they are
// the same writes the unit suites make.

import {
  OverseerDurableObject as RealOverseerDurableObject,
  UserDurableObject as RealUserDurableObject,
} from "../../workshop-backend/.wrangler/validate/src/server.ts";
import server from "../../workshop-backend/.wrangler/validate/src/server.ts";
import { subjectAccountName } from "../../workshop-backend/.wrangler/validate/src/account-subject.ts";

export * from "../../workshop-backend/.wrangler/validate/src/server.ts";

type Config = {
  viewerIssuer: string; tenantId: string; ownerKey: string; spaceIds: string[];
  [key: string]: unknown;
};

type Seeded = {
  ownerName: string; ownerUserId: string;
  workspaceId: string; gadgetId: number;
  blueprintKey: string;
  sourceWorkspaceId: string; sourceBlueprintKey: string;
  /** Who owns the scratch workspace now: the person, or a steward after a `role` control. */
  currentOwnerName: string;
  stewardName?: string; stewardUserId?: string;
};

// One Worker isolate runs the fetch handler and every Durable Object of this Worker, so what the
// seed wrote is what the Durable Objects read through `fixtureEnv`. A restarted isolate forgets it.
let authority: { config: Config; secret: string } | null = null;
let seeded: Seeded | null = null;

/** Pauses or fails the next KV `put`/`delete`, as the unit suites' KV mocks do. */
class KvGate {
  #next: { op: "put" | "delete"; kind: "pause" | "fail" } | null = null;
  #reached: PromiseWithResolvers<void> | null = null;
  #release: PromiseWithResolvers<void> | null = null;

  arm(op: "put" | "delete", kind: "pause" | "fail"): Promise<void> {
    this.#next = { op, kind };
    this.#reached = Promise.withResolvers();
    this.#release = Promise.withResolvers();
    return this.#reached.promise;
  }

  release(): void {
    this.#next = null;
    this.#release?.resolve();
  }

  async before(op: "put" | "delete"): Promise<void> {
    const next = this.#next;
    if (!next || next.op !== op) return;
    this.#next = null;
    this.#reached?.resolve();
    if (next.kind === "fail") throw new Error(`fixture: isolated KV ${op} failure`);
    await this.#release?.promise;
  }

  wrap(kv: KVNamespace): KVNamespace {
    return new Proxy(kv, {
      get: (target, key) => {
        if (key === "put" || key === "delete") {
          return async (...args: unknown[]) => {
            await this.before(key);
            return (target[key] as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

function fixtureEnv<E extends object>(env: E, gate?: KvGate): E {
  let blueprints: KVNamespace | undefined;
  return new Proxy(env, {
    get(target, key, receiver) {
      if (key === "DISCOVERY_AUTHORITY" && authority) return authority.config;
      if (key === "DISCOVERY_AUTHORITY_SECRET" && authority) return authority.secret;
      if (key === "BLUEPRINTS" && gate) {
        blueprints ??= gate.wrap(Reflect.get(target, key, receiver) as KVNamespace);
        return blueprints;
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

const profile = (id: string) => ({ type: "user" as const, id, name: "Discovery fixture user" });

const metadataFor = (ownerName: string, title: string) => ({
  title, description: "Discovery fixture Blueprint", author: profile(ownerName),
  created: new Date(0), lastUpdated: new Date(0), version: 1, bindings: {},
});

export class UserDurableObject extends RealUserDurableObject {
  #gate: KvGate;
  #deletion: Promise<unknown> | null = null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    const gate = new KvGate();
    super(ctx, fixtureEnv(env, gate));
    this.#gate = gate;
  }

  /**
   * Keeps `account` as this person's connected account of `vendorId`, as a finished connect does
   * once the browser confirms it (connect-handoff.ts), in place of any earlier one of that vendor,
   * which is forgotten as a disconnect forgets it; returns its id.
   */
  async fixtureConnect(vendorId: string, account: Fetcher<never>): Promise<number> {
    const storage = (this as unknown as { storage: {
      nextAccountId: { get(): number; put(value: number): void };
      connectedAccounts: { get(id: number): { vendorId: string } | undefined; put(record: object): void; delete(id: number): void };
    } }).storage;
    for (let earlier = 0; earlier < storage.nextAccountId.get(); earlier++) {
      if (storage.connectedAccounts.get(earlier)?.vendorId === vendorId) storage.connectedAccounts.delete(earlier);
    }
    const id = storage.nextAccountId.get();
    storage.nextAccountId.put(id + 1);
    storage.connectedAccounts.put({ id, account, vendorId,
      description: { displayName: "InferLab operations", uniqueName: `InferLab operations ${id}` } });
    return id;
  }

  /** Upload an independent Blueprint to this person's library. */
  async fixtureUploadBlueprint(id: string, title: string): Promise<void> {
    await this.importBlueprint(id, metadataFor(this.#name(), title));
  }

  /** Retire the uploaded Blueprint and upload it again under the same id. */
  async fixtureBlueprintLifecycle(id: string, title: string): Promise<void> {
    await this.removeBlueprintFromLibrary(id);
    await this.importBlueprint(id, metadataFor(this.#name(), title));
  }

  /** Owner deletion of a source-published Blueprint: pause | fail | resume | retry. */
  async fixtureOwnerDeletion(id: string, step: string): Promise<void> {
    if (step === "pause" || step === "fail") {
      const reached = this.#gate.arm("delete", step);
      const deletion = this.deleteOwnedBlueprint(id).then(() => undefined, (error: unknown) => error);
      this.#deletion = deletion;
      await Promise.race([reached, deletion]);
      if (step === "fail") await deletion;
    } else if (step === "resume") {
      this.#gate.release();
      const deletion = this.#deletion;
      this.#deletion = null;
      const error = await deletion;
      if (error) throw error;
    } else if (step === "retry") {
      this.#gate.release();
      await this.deleteOwnedBlueprint(id);
    } else {
      throw new Error(`Unknown ownerDeletion step: ${step}`);
    }
  }

  #name(): string {
    return (this as unknown as { storage: { profile: { get(): { id: string } } } }).storage.profile.get().id;
  }
}

type OverseerInternals = {
  impl: {
    ownerId: string | null;
    ownerProfileId?: string;
    storage: {
      ownerId: { get(): string | undefined; put(value: string): void };
      spaceId: { get(): string | undefined; put(value: string): void };
      spaceVersion: { get(): number | undefined; put(value: number): void };
      gadgets: { get(id: number): any; put(value: any): void; list(): Iterable<any> };
      collaborators: { get(id: string): any; put(value: any): void; delete(id: string): void };
      blueprints: { get(id: string): any };
    };
    propagateBlueprint(record: unknown): Promise<void>;
    deleteBlueprintPropagation(record: unknown): Promise<void>;
  };
};

export class OverseerDurableObject extends RealOverseerDurableObject {
  #gate: KvGate;
  #transition: Promise<unknown> | null = null;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    const gate = new KvGate();
    super(ctx, fixtureEnv(env, gate));
    this.#gate = gate;
  }

  get #impl() {
    return (this as unknown as OverseerInternals).impl;
  }

  fixtureGadgets(): { id: number; title: string; commitId?: string }[] {
    return [...this.#impl.storage.gadgets.list()]
      .filter(gadget => gadget.type === "gadget")
      .map(gadget => ({ id: gadget.id, title: gadget.title, commitId: gadget.commitId }));
  }

  /** Put the workspace in an InferLab Space (a new binding version, as setSpace makes one). */
  fixtureSpace(spaceId: string): void {
    const storage = this.#impl.storage;
    storage.spaceId.put(spaceId);
    storage.spaceVersion.put((storage.spaceVersion.get() ?? 0) + 1);
  }

  /**
   * Leave the trace each way an app comes to exist leaves on its record, as
   * workshop-backend/__tests__/discovery-editor-matrix.test.ts does: a Blueprint template
   * instance, an imported upload, an agent-created app, or an agent's app not yet accepted.
   */
  fixtureOrigin(gadgetId: number, origin: string): void {
    const gadget = this.#impl.storage.gadgets.get(gadgetId);
    if (gadget?.type !== "gadget") throw new Error(`No gadget ${gadgetId}`);
    const traces: Record<string, object> = {
      template: { upstream: { blueprintId: randomHex(16), commitId: "c".repeat(40) } },
      imported: { upstream: { blueprintId: randomHex(16) } },
      "agent-created": { upstream: undefined },
      "agent-pending": { upstream: undefined, pending: { chatId: 1 }, commitId: undefined },
    };
    const trace = traces[origin];
    if (!trace) throw new Error(`Unknown origin: ${origin}`);
    this.#impl.storage.gadgets.put({ ...gadget, ...trace } as typeof gadget);
  }

  /** Move a gadget's head commit, as a commit to it would. */
  fixtureRevision(gadgetId: number, revision: string): void {
    const gadget = this.#impl.storage.gadgets.get(gadgetId);
    if (gadget?.type !== "gadget") throw new Error(`No gadget ${gadgetId}`);
    this.#impl.storage.gadgets.put({ ...gadget, commitId: revision });
  }

  /**
   * Hand the workspace to `ownerUserId`/`ownerName`, and give `collaborator` the `role` grant
   * ("use" for `gadgetId` only, "build" for the workspace, "none" for no grant).
   */
  fixtureOwner(ownerUserId: string, ownerName: string, collaborator: string, role: string, gadgetId: number): void {
    const impl = this.#impl;
    impl.storage.ownerId.put(ownerUserId);
    impl.ownerId = ownerUserId;
    impl.ownerProfileId = ownerName;
    this.fixtureCollaborator(collaborator, role, ownerName, gadgetId);
  }

  /** Grant, change or remove a collaborator's role, shared by `sharer` (the owner). */
  fixtureCollaborator(name: string, role: string, sharer: string, gadgetId: number): void {
    const collaborators = this.#impl.storage.collaborators;
    collaborators.delete(name);
    if (role === "none" || role === "owner") return;
    if (role !== "use" && role !== "build") throw new Error(`Unknown role: ${role}`);
    collaborators.put({
      profile: profile(name),
      addedBy: [{ type: "user", sharer, role, created: new Date(), ...(role === "use" ? { gadgetId } : {}) }],
    });
  }

  /** Publish a Blueprint from this workspace, as a gadget's Publish does. */
  async fixturePublish(id: string, metadata: unknown): Promise<void> {
    await this.#impl.propagateBlueprint({ id, metadata });
  }

  /** A source-published Blueprint's transitions; see README.md. */
  async fixtureSourceTransition(id: string, step: string, metadata: unknown): Promise<void> {
    const impl = this.#impl;
    const record = () => impl.storage.blueprints.get(id);
    const start = (op: "put" | "delete", kind: "pause" | "fail", run: () => Promise<void>) => {
      const reached = this.#gate.arm(op, kind);
      const transition = run().then(() => undefined, (error: unknown) => error);
      this.#transition = transition;
      return { reached, transition };
    };
    switch (step) {
      case "dirty": {
        const current = record();
        if (!current) throw new Error("Nothing published to republish.");
        const { reached, transition } = start("put", "pause", () => impl.propagateBlueprint(current));
        await Promise.race([reached, transition]);
        return;
      }
      case "retire": {
        const current = record();
        if (!current) throw new Error("Nothing published to retire.");
        const { reached, transition } = start("delete", "pause", () => impl.deleteBlueprintPropagation(current));
        await Promise.race([reached, transition]);
        return;
      }
      case "resume": {
        this.#gate.release();
        const transition = this.#transition;
        this.#transition = null;
        await transition;
        return;
      }
      case "fail-dirty": {
        const current = record();
        if (!current) throw new Error("Nothing published to republish.");
        await start("put", "fail", () => impl.propagateBlueprint(current)).transition;
        return;
      }
      case "fail-retire": {
        const current = record();
        if (!current) throw new Error("Nothing published to retire.");
        await start("delete", "fail", () => impl.deleteBlueprintPropagation(current)).transition;
        return;
      }
      case "retry": {
        this.#gate.release();
        const current = record();
        if (current?.discoveryRetiring) await impl.deleteBlueprintPropagation(current);
        else await impl.propagateBlueprint(current ?? { id, metadata });
        return;
      }
      case "republish": {
        const current = record();
        await impl.propagateBlueprint(current ? { ...current, metadata: { ...current.metadata, version: current.metadata.version + 1 } }
          : { id, metadata });
        return;
      }
      default:
        throw new Error(`Unknown sourceTransition: ${step}`);
    }
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a), right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

type FixtureEnv = Cloudflare.Env & {
  DISCOVERY_FIXTURE_TOKEN?: string;
  DISCOVERY_FIXTURE_SIGN_IN: Fetcher & {
    configure(settings: { issuer: string; tenantId: string; baseUrl: string }): Promise<void>;
    mint(subject: { issuer: string; subject: string }, refreshToken: string): Promise<unknown>;
  };
  DISCOVERY_FIXTURE_OPERATIONS: Fetcher & {
    configure(settings: { issuer: string; tenantId: string; baseUrl: string; owner: string }): Promise<void>;
    mintConnection(subject: { issuer: string; subject: string }, refreshToken: string): Promise<unknown>;
  };
};

function nameOf(subject: string): string {
  if (!authority) throw new Error("Seed the fixture first.");
  return subjectAccountName({ issuer: authority.config.viewerIssuer, subject });
}

/** The person's Workshop account, created on first sign-in as a gatekeeper sign-in creates it. */
async function ensureUser(ctx: ExecutionContext, name: string) {
  const user = ctx.exports.UserDurableObject.getByName(name);
  await user.loginOrCreateViaGatekeeper(name, true, null);
  return user;
}

async function openAndClose(ctx: ExecutionContext, workspaceId: string, userId: string, name: string,
    work: (overseer: any) => Promise<void> = async () => {}) {
  const namespace = ctx.exports.OverseerDurableObject;
  const opened: any = await namespace.get(namespace.idFromString(workspaceId)).open(userId, name, () => {}, undefined, undefined);
  try {
    await work(opened);
  } finally {
    opened[Symbol.dispose]?.();
  }
}

async function seed(body: any, env: FixtureEnv, ctx: ExecutionContext, origin: string) {
  authority = { config: body.config, secret: body.secret };
  await env.DISCOVERY_FIXTURE_SIGN_IN.configure({
    issuer: body.config.viewerIssuer, tenantId: body.config.tenantId, baseUrl: `${origin}/gatekeeper/inferlab`,
  });
  await env.DISCOVERY_FIXTURE_OPERATIONS.configure({
    issuer: body.config.viewerIssuer, tenantId: body.config.tenantId,
    baseUrl: `${origin}/gatekeeper/inferlabops`, owner: body.config.ownerKey,
  });
  const ownerName = nameOf(body.subject);
  const owner = await ensureUser(ctx, ownerName);
  const ownerUserId = owner.id.toString();
  const overseers = ctx.exports.OverseerDurableObject;

  // The scratch workspace: two permanent gadgets, through the real API. Gadget ids count from 0,
  // and the suites address "Site handover" as gadget 1, so it is created second.
  const workspaceId = overseers.newUniqueId().toString();
  await owner.newWorkspace(workspaceId, "Discovery scratch workspace", null);
  await openAndClose(ctx, workspaceId, ownerUserId, ownerName, async opened => {
    await opened.createGadget("Unselected scratch app", undefined, "UNSELECTED_SCRATCH");
    await opened.createGadget("Site handover", undefined, "SITE_HANDOVER");
  });
  const workspace = overseers.get(overseers.idFromString(workspaceId));
  const gadget = (await workspace.fixtureGadgets()).find((g: { title: string }) => g.title === "Site handover");
  if (!gadget) throw new Error("The scratch gadget was not created.");
  await workspace.fixtureSpace(body.spaceId);
  // A workspace is listed (and so are its Outputs) once it has been active, as a chat makes it.
  await owner.setWorkspaceLastActive(workspaceId, new Date(), undefined);

  // An independent uploaded Blueprint, owned by the person, in no workspace.
  const blueprintKey = randomHex(16);
  await owner.fixtureUploadBlueprint(blueprintKey, "Uploaded discovery Blueprint");

  // A Blueprint published from a second workspace of the person's.
  const sourceWorkspaceId = overseers.newUniqueId().toString();
  await owner.newWorkspace(sourceWorkspaceId, "Discovery Blueprint source", null);
  await openAndClose(ctx, sourceWorkspaceId, ownerUserId, ownerName);
  const sourceBlueprintKey = randomHex(16);
  const source = overseers.get(overseers.idFromString(sourceWorkspaceId));
  await source.fixturePublish(sourceBlueprintKey, metadataFor(ownerName, "Published discovery Blueprint"));
  const screenshot = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nUwAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  await env.BLUEPRINT_CONTENT.put(`screenshots/${sourceBlueprintKey}`, screenshot,
    { httpMetadata: { contentType: "image/png" } });


  seeded = {
    ownerName, ownerUserId, currentOwnerName: ownerName, workspaceId, gadgetId: gadget.id, blueprintKey,
    sourceWorkspaceId, sourceBlueprintKey,
  };
  return {
    gadgetKey: `${workspaceId}.${gadget.id}`,
    blueprintKey,
    containerKey: workspaceId,
    gadgetId: gadget.id,
    sourceBlueprintKey,
    sourceContainerKey: sourceWorkspaceId,
  };
}

async function control(body: any, ctx: ExecutionContext) {
  if (!seeded || !authority) throw new Error("Seed the fixture first.");
  const s = seeded;
  const overseers = ctx.exports.OverseerDurableObject;
  const workspace = overseers.get(overseers.idFromString(s.workspaceId));
  const source = overseers.get(overseers.idFromString(s.sourceWorkspaceId));
  const owner = ctx.exports.UserDurableObject.getByName(s.ownerName);
  const sourceMetadata = metadataFor(s.ownerName, "Published discovery Blueprint");

  if (typeof body.role === "string") {
    if (!s.stewardName) {
      s.stewardName = nameOf(`discovery-fixture-steward-${randomHex(8)}`);
      s.stewardUserId = (await ensureUser(ctx, s.stewardName)).id.toString();
    }
    await workspace.fixtureOwner(s.stewardUserId, s.stewardName, s.ownerName, body.role, s.gadgetId);
    s.currentOwnerName = s.stewardName;
  }
  if (body.restoreOwner === true) {
    await workspace.fixtureOwner(s.ownerUserId, s.ownerName, s.ownerName, "owner", s.gadgetId);
    s.currentOwnerName = s.ownerName;
  }
  if (body.reader) {
    const name = nameOf(String(body.reader.subject));
    await ensureUser(ctx, name);
    await workspace.fixtureCollaborator(name, String(body.reader.role), s.currentOwnerName, s.gadgetId);
  }
  if (typeof body.spaceId === "string") await workspace.fixtureSpace(body.spaceId);
  if (typeof body.revision === "string") await workspace.fixtureRevision(s.gadgetId, body.revision);
  if (body.blueprintLifecycle === true) await owner.fixtureBlueprintLifecycle(s.blueprintKey, "Uploaded discovery Blueprint");
  if (typeof body.sourceTransition === "string") {
    await source.fixtureSourceTransition(s.sourceBlueprintKey, body.sourceTransition, sourceMetadata);
  }
  if (typeof body.ownerDeletion === "string") await owner.fixtureOwnerDeletion(s.sourceBlueprintKey, body.ownerDeletion);
  if (typeof body.removeApp === "string") {
    // Deletes one app of the scratch workspace through the real API. InferOS records a `deleted`
    // signal in its outbox (FAC-480), which this fixture does not relay to InferOps: a test that
    // needs the signal posts the owner's signed signal itself.
    const [container, gadgetId] = body.removeApp.split(".");
    if (container !== s.workspaceId || Number(gadgetId) === s.gadgetId) throw new Error("Remove only a created app.");
    await openAndClose(ctx, s.workspaceId, s.ownerUserId, s.ownerName, async opened => {
      const gadget = await opened.getGadget(Number(gadgetId));
      try { await gadget.remove(); } finally { gadget[Symbol.dispose]?.(); }
    });
    return { ok: true };
  }
  if (body.missingWorkspace === true) {
    // A well-formed workspace ID that was never created: the same native state as one wiped after
    // deletion. Nothing is stored for it, so its discovery inventory must answer "no target".
    return { ok: true, containerKey: overseers.newUniqueId().toString() };
  }
  if (typeof body.origin === "string") {
    // A new app in the scratch workspace, created through the real API, then given its origin.
    const title = `Discovery ${body.origin} app ${randomHex(4)}`;
    await openAndClose(ctx, s.workspaceId, s.ownerUserId, s.ownerName, async opened => {
      await opened.createGadget(title, undefined, `ORIGIN_${randomHex(4).toUpperCase()}`);
    });
    const gadget = (await workspace.fixtureGadgets()).find((g: { title: string }) => g.title === title);
    if (!gadget) throw new Error("The origin gadget was not created.");
    await workspace.fixtureOrigin(gadget.id, body.origin);
    return { ok: true, gadgetKey: `${s.workspaceId}.${gadget.id}` };
  }
  return { ok: true };
}

async function signIn(body: any, env: FixtureEnv, ctx: ExecutionContext) {
  if (!authority) throw new Error("Seed the fixture first.");
  const name = nameOf(String(body.subject));
  const user = ctx.exports.UserDurableObject.getByName(name);
  let secret: string | null;
  if (body.withoutBacking === true) {
    secret = await user.loginOrCreateViaGatekeeper(name, true, null);
  } else {
    const account = await env.DISCOVERY_FIXTURE_SIGN_IN.mint(
      { issuer: authority.config.viewerIssuer, subject: String(body.backingSubject ?? body.subject) },
      String(body.refreshToken));
    secret = await user.loginOrCreateViaGatekeeper(name, true, null, { vendorId: "inferlab", account } as never);
  }
  if (!secret) throw new Error("Sign-in refused.");
  return { token: `${name}:${secret}` };
}

/**
 * Connects `subject`'s InferLab operations connection (FAC-235), holding `refreshToken`: an
 * InferOps refresh token the test opened as an operations connection (FAC-435). The discovery
 * editor sends every request over it. `connectionSubject` connects another person's instead.
 */
async function connectOperations(body: any, env: FixtureEnv, ctx: ExecutionContext) {
  if (!authority) throw new Error("Seed the fixture first.");
  const user = ctx.exports.UserDurableObject.getByName(nameOf(String(body.subject)));
  const account = await env.DISCOVERY_FIXTURE_OPERATIONS.mintConnection(
    { issuer: authority.config.viewerIssuer, subject: String(body.connectionSubject ?? body.subject) },
    String(body.refreshToken));
  return { accountId: await user.fixtureConnect("inferlabops", account) };
}

async function handleFixture(req: Request, env: FixtureEnv, ctx: ExecutionContext): Promise<Response> {
  const expected = env.DISCOVERY_FIXTURE_TOKEN;
  const presented = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!expected || req.method !== "POST" || !timingSafeEqual(presented, expected)) return json({ error: "not found" }, 404);
  const action = new URL(req.url).pathname.slice("/__fixture/".length);
  const body = await req.json();
  try {
    if (action === "seed") return json(await seed(body, env, ctx, new URL(req.url).origin));
    if (action === "control") return json(await control(body, ctx));
    if (action === "sign-in") return json(await signIn(body, env, ctx));
    if (action === "connect-operations") return json(await connectOperations(body, env, ctx));
    return json({ error: "not found" }, 404);
  } catch (error) {
    console.error(`fixture ${action} failed`, error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

export default {
  ...server,
  async fetch(req: Request, env: FixtureEnv, ctx: ExecutionContext) {
    if (new URL(req.url).pathname.startsWith("/__fixture/")) return handleFixture(req, env, ctx);
    return server.fetch(req, fixtureEnv(env), ctx);
  },
};
