import { randomBytes } from "node:crypto";
import type { AuthorTurn, WorkshopGadget, WorkshopState } from "@gadgets/workshop-shared/dispatch";
import { newGadgetRecord } from "../gadget-record";
import { check, requireGrant, type WorkshopContext, type WorkshopDependencies } from "./contract";
import { generate } from "./definition";
import { publish, readDraft, readers, select, writeDraft } from "./publications";
import { roadSource, verifyRoute } from "./roads";
import { WorkshopStore, type Draft } from "./store";
import { identifier, parseCommand, pinList, request, validatedRoute, workshopOperation } from "./validation";

export { WorkshopError } from "./contract";
export type { WorkshopContext, WorkshopDependencies, WorkshopIntent, WorkshopOperation } from "./contract";
export { workshopOperation } from "./validation";

const summary = ({appId, revision, gadget: {title, commitId}}: Draft): WorkshopGadget =>
  ({appId, revision, title, commitId});

/**
 * Mounted behind the registered Workshop Gatekeeper operations. Commands accept choices from a
 * browser. Source installation, reconciliation and outbox methods are deliberately server-only.
 */
export function createWorkshop(deps: WorkshopDependencies) {
  const store = new WorkshopStore(deps.db);
  const roads = roadSource(deps, store);
  const published = readers(deps, store);

  function owned(ctx: WorkshopContext, appId: string, revision?: number): Draft {
    const draft = store.latest(ctx, "draft", appId);
    check(draft && draft.ownerId === ctx.principalId, "FORBIDDEN");
    check(revision === undefined || draft.revision === revision, "CONFLICT");
    return draft;
  }

  function state(ctx: WorkshopContext, draft: Draft): WorkshopState {
    const publication = store.latest(ctx, "publication", draft.appId);
    return {
      ...summary(draft), spaceId: ctx.spaceId, widgetId: draft.widgetId, status: draft.status,
      definition: draft.status === "valid" ? readDraft(store, ctx, draft) : null,
      turns: store.turns(ctx, draft.appId), previewed: draft.preview?.revision === draft.revision,
      publishedRevision: publication?.sourceRevision ?? 0, release: publication?.release ?? null,
    };
  }

  function create(ctx: WorkshopContext) {
    const gadget = newGadgetRecord(1, "Untitled Gadget", "GADGET");
    const appId = randomBytes(32).toString("hex") + "." + gadget.id;
    const commitId = store.snapshot(ctx, appId, new Map());
    const draft: Draft = {
      appId, ownerId: ctx.principalId, gadget: {...gadget, commitId, upstream: {}},
      revision: 0, status: "blank", widgetId: null,
    };
    store.append(ctx, "draft", appId, draft);
    return state(ctx, draft);
  }

  async function author(ctx: WorkshopContext, appId: string, revision: number, prompt: string) {
    // Reserve a generation before invoking the model. A duplicate submission has lost this CAS
    // before it can call the provider. A crashed process leaves an explicit interrupted turn.
    const previous = store.write(() => {
      const draft = owned(ctx, appId, revision);
      check(draft.status !== "generating", "CONFLICT");
      const base = draft.widgetId ? readDraft(store, ctx, draft) : null;
      draft.status = "generating";
      draft.revision++;
      delete draft.preview;
      delete draft.previewAttempt;
      store.beginTurn(ctx, appId, {
        revision: draft.revision, prompt, at: new Date().toISOString(), status: "generating", problem: null,
      });
      store.append(ctx, "draft", appId, draft);
      return base;
    });
    const result = await generate(deps, ctx, prompt, previous);
    await requireGrant(deps, ctx, "workshop.author", appId);
    return store.write(() => {
      const draft = owned(ctx, appId, revision + 1);
      check(draft.status === "generating", "CONFLICT");
      if (result.problem === null) writeDraft(store, ctx, draft, result.definition);
      return finish(ctx, draft, result.problem);
    });
  }

  function finish(ctx: WorkshopContext, draft: Draft, problem: AuthorTurn["problem"]) {
    draft.status = problem ? "invalid" : "valid";
    store.finishTurn(ctx, draft.appId, draft.revision, problem);
    store.append(ctx, "draft", draft.appId, draft);
    return state(ctx, draft);
  }

  async function command(ctx: WorkshopContext, body: unknown) {
    const req = parseCommand(body);
    switch (req.action) {
      case "roads": return roads.roads(ctx, {networkId: req.networkId, revision: req.revision});
      case "editRoad": {
        const {networkId, edgeId, revision, closed} = req;
        return roads.editRoad(ctx, {networkId, edgeId, revision, closed});
      }
      case "openApp": return published.openApp(ctx, req.ref);
      case "open": return published.open(ctx, req.ref);
      case "run": {
        await published.open(ctx, req.ref);
        const route = validatedRoute(await deps.route(ctx, req.input), req.input);
        await requireGrant(deps, ctx, "roads.read", route.networkId);
        await published.open(ctx, req.ref);
        verifyRoute(store, ctx, route);
        return route;
      }
      case "readPins": {
        await published.open(ctx, req.ref);
        const response = request(pinList, await deps.pins(ctx), "UNAVAILABLE");
        await published.open(ctx, req.ref);
        return response;
      }
      case "create":
        await requireGrant(deps, ctx, "workshop.author");
        return store.write(() => create(ctx));
      case "list": {
        await requireGrant(deps, ctx, "workshop.author");
        const allowed = new Set<string>();
        for (const {appId} of store.current(ctx, "draft", ctx.principalId)) {
          if (await deps.authorize(ctx, "workshop.author", appId) === true) allowed.add(appId);
        }
        await requireGrant(deps, ctx, "workshop.author");
        return store.current(ctx, "draft", ctx.principalId)
          .filter(draft => allowed.has(draft.appId)).map(summary);
      }
    }

    const appId = "ref" in req ? req.ref.appId : req.appId;
    await requireGrant(deps, ctx, "workshop.author", appId);
    switch (req.action) {
      case "state": return state(ctx, owned(ctx, appId));
      case "pins": {
        owned(ctx, appId);
        const pins = request(pinList, await deps.pins(ctx), "UNAVAILABLE");
        await requireGrant(deps, ctx, "workshop.author", appId);
        return pins;
      }
      case "author": return author(ctx, appId, req.revision, req.prompt);
      case "discard":
        return store.write(() => {
          const draft = owned(ctx, appId, req.revision);
          check(draft.status === "generating", "CONFLICT");
          return finish(ctx, draft, "INTERRUPTED");
        });
      case "preview": {
        const attempt = crypto.randomUUID();
        store.write(() => {
          const draft = owned(ctx, appId, req.revision);
          check(draft.status === "valid", "INVALID_DRAFT");
          readDraft(store, ctx, draft);
          draft.previewAttempt = attempt;
          delete draft.preview;
          store.append(ctx, "draft", appId, draft);
        });
        const route = validatedRoute(await deps.route(ctx, req.input), req.input);
        await requireGrant(deps, ctx, "roads.read", route.networkId);
        await requireGrant(deps, ctx, "workshop.author", appId);
        return store.write(() => {
          const draft = owned(ctx, appId, req.revision);
          check(draft.previewAttempt === attempt, "STALE");
          const {networkId, roadRevision, visitId, visitRevision} = route;
          verifyRoute(store, ctx, route);
          draft.preview = {revision: req.revision, networkId, roadRevision, visitId, visitRevision};
          delete draft.previewAttempt;
          store.append(ctx, "draft", appId, draft);
          return route;
        });
      }
      case "publish":
        await requireGrant(deps, ctx, "workshop.publish", appId);
        return store.write(() => {
          const draft = owned(ctx, appId, req.revision);
          check(draft.gadget.commitId === req.commitId, "CONFLICT");
          publish(store, ctx, draft);
          return state(ctx, draft);
        });
      case "select":
      case "withdraw":
        await requireGrant(deps, ctx, workshopOperation(req), req.target === "app" ? appId : req.ref.widgetId);
        return store.write(() => {
          const draft = owned(ctx, appId);
          select(store, ctx, req.ref, req.target, req.generation, req.action === "withdraw");
          return state(ctx, draft);
        });
    }
  }

  return {
    command, ...roads, ...published,
    async pending(ctx: WorkshopContext) {
      await requireGrant(deps, ctx, "events.receive");
      return store.pending(ctx);
    },
    async delivered(ctx: WorkshopContext, eventId: string) {
      await requireGrant(deps, ctx, "events.receive");
      store.delivered(ctx, request(identifier, eventId));
    },
  };
}
