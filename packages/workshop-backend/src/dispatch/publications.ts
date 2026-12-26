import {
  widgetReference, type AppOverview, type AppRef, type PublishedWidget, type WidgetDefinition,
  type WidgetRef, type WorkshopRelease,
} from "@gadgets/workshop-shared/dispatch";
import { audience, check, requireGrant, type WorkshopContext, type WorkshopDependencies } from "./contract";
import { buildWidget, canonical, definitionSchema } from "./definition";
import type { Draft, Publication, WorkshopStore } from "./store";
import { appReference, reference, request } from "./validation";

const definitionFile = "widget.json";

export function readDraft(store: WorkshopStore, ctx: WorkshopContext, draft: Draft): WidgetDefinition {
  const files = store.files(ctx, draft.appId, draft.gadget.commitId);
  const content = files.get(definitionFile);
  check(files.size === 1 && content, "INVALID_DRAFT");
  return request(definitionSchema, JSON.parse(content), "INVALID_DRAFT");
}

export function writeDraft(store: WorkshopStore, ctx: WorkshopContext, draft: Draft, definition: WidgetDefinition) {
  draft.gadget.title = definition.appTitle;
  draft.gadget.commitId = store.snapshot(ctx, draft.appId, new Map([[definitionFile, canonical(definition)]]));
  draft.widgetId ??= crypto.randomUUID();
}

function releaseFiles({appId, widgetId, version, definition, digest}: PublishedWidget) {
  return new Map([
    ["app.json", canonical({appId, version, title: definition.appTitle, widgetId, digest})],
    [definitionFile, canonical({appId, widgetId, version, definition})],
  ]);
}

function emit(store: WorkshopStore, ctx: WorkshopContext, release: WorkshopRelease,
  type: "workshop.published" | "workshop.selected" | "workshop.withdrawn") {
  store.intent(ctx, type, release.widgetId, release.version, release.sequence, release.digest);
}

export function publish(store: WorkshopStore, ctx: WorkshopContext, draft: Draft) {
  const {appId, widgetId, revision, gadget} = draft;
  check(draft.status === "valid" && widgetId, "INVALID_DRAFT");
  check(draft.preview?.revision === revision, "PREVIEW_REQUIRED");
  const road = store.latest(ctx, "road", draft.preview.networkId);
  check(road && road.revision === draft.preview.roadRevision, "PREVIEW_REQUIRED");
  const last = store.latest(ctx, "publication", appId);
  check(!last || last.sourceRevision < revision, "CONFLICT");
  const version = (last?.release.version ?? 0) + 1;
  const content = buildWidget(appId, widgetId, version, readDraft(store, ctx, draft));
  const releaseCommit = store.snapshot(ctx, appId, releaseFiles(content));
  const selection = (target: "app" | "widget") => ({
    selected: false, withdrawn: false, generation: (last?.release[target].generation ?? 0) + 1,
  });
  const release: WorkshopRelease = {
    ...content, ownerId: ctx.principalId, audience: audience(ctx), publishedAt: new Date().toISOString(),
    sequence: (last?.release.sequence ?? 0) + 1, app: selection("app"), widget: selection("widget"),
  };
  store.append(ctx, "publication", appId,
    {release, releaseCommit, sourceRevision: revision, sourceCommit: gadget.commitId});
  emit(store, ctx, release, "workshop.published");
}

function compare(current: WidgetRef, ref: WidgetRef) {
  check(ref.appId === current.appId && ref.widgetId === current.widgetId &&
    ref.version === current.version && ref.digest === current.digest && ref.appDigest === current.appDigest,
    "STALE");
}

/** Published snapshots stand alone. Resolving one never opens a connected Gadget or its chat. */
function verify(store: WorkshopStore, ctx: WorkshopContext, publication: Publication): PublishedWidget {
  const {release, releaseCommit} = publication;
  const {appId, widgetId, version, definition} = release;
  check(canonical(release.audience) === canonical(audience(ctx)), "FORBIDDEN");
  const content = buildWidget(appId, widgetId, version, request(definitionSchema, definition, "UNAVAILABLE"));
  compare(content, release);
  const files = store.files(ctx, appId, releaseCommit);
  const expected = releaseFiles(content);
  check(files.size === expected.size && [...expected].every(([key, value]) => files.get(key) === value), "STALE");
  return content;
}

export function select(store: WorkshopStore, ctx: WorkshopContext, ref: WidgetRef, target: "app" | "widget",
  generation: number, withdraw: boolean) {
  const publication = store.latest(ctx, "publication", ref.appId);
  check(publication && publication.release.ownerId === ctx.principalId, "FORBIDDEN");
  const {release} = publication;
  compare(verify(store, ctx, publication), ref);
  const choice = release[target];
  check(choice.generation === generation && !choice.withdrawn, "CONFLICT");
  check(withdraw || (!choice.selected && !release.app.withdrawn), "CONFLICT");
  choice.selected = !withdraw;
  choice.withdrawn = withdraw;
  choice.generation++;
  release.sequence++;
  store.append(ctx, "publication", ref.appId, publication);
  emit(store, ctx, release, withdraw ? "workshop.withdrawn" : "workshop.selected");
}

const visible = ({app, widget}: WorkshopRelease) =>
  app.selected && widget.selected && !app.withdrawn && !widget.withdrawn;

export function readers(deps: WorkshopDependencies, store: WorkshopStore) {
  function currentApp(ctx: WorkshopContext, ref: AppRef) {
    const publication = store.latest(ctx, "publication", ref.appId);
    check(publication, "NOT_FOUND");
    const {release} = publication;
    check(release.app.selected && !release.app.withdrawn, "WITHDRAWN");
    check(ref.version === release.version && ref.appDigest === release.appDigest, "STALE");
    return publication;
  }

  return {
    async openApp(ctx: WorkshopContext, input: AppRef): Promise<AppOverview> {
      const ref = request(appReference, input);
      await requireGrant(deps, ctx, "workshop.read", ref.appId);
      const {release} = currentApp(ctx, ref);
      const childAllowed = visible(release) &&
        await deps.authorize(ctx, "workshop.read", release.widgetId) === true;
      await requireGrant(deps, ctx, "workshop.read", ref.appId);
      const current = currentApp(ctx, ref);
      const content = verify(store, ctx, current);
      const widget = childAllowed && visible(current.release) ? widgetReference(content) : null;
      return {...ref, title: content.definition.appTitle, widget};
    },

    async open(ctx: WorkshopContext, input: WidgetRef): Promise<PublishedWidget> {
      const ref = request(reference, input);
      await requireGrant(deps, ctx, "workshop.read", ref.appId);
      await requireGrant(deps, ctx, "workshop.read", ref.widgetId);
      const publication = currentApp(ctx, ref);
      check(visible(publication.release), "WITHDRAWN");
      const content = verify(store, ctx, publication);
      compare(content, ref);
      return content;
    },

    async releases(ctx: WorkshopContext): Promise<WorkshopRelease[]> {
      await requireGrant(deps, ctx, "workshop.read");
      const broker = ctx.actor === "service" && await deps.authorize(ctx, "events.receive") === true;
      const authorized = new Set<string>();
      for (const {release} of store.current(ctx, "publication")) {
        if (!broker && !visible(release)) continue;
        if (await deps.authorize(ctx, "workshop.read", release.appId) === true &&
            await deps.authorize(ctx, "workshop.read", release.widgetId) === true) {
          authorized.add(release.appId);
        }
      }
      // Never respond with metadata collected before an asynchronous authorization check.
      await requireGrant(deps, ctx, "workshop.read");
      if (broker) await requireGrant(deps, ctx, "events.receive");
      return store.current(ctx, "publication")
        .filter(({release}) => authorized.has(release.appId) && (broker || visible(release)))
        .map(publication => {
          verify(store, ctx, publication);
          return publication.release;
        });
    },
  };
}
