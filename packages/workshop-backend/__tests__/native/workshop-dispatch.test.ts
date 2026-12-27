import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { widgetReference, type RoadSeed } from "@gadgets/workshop-shared/dispatch";
import { createWorkshop, workshopOperation } from "../../src/dispatch/service";
import { controlBlueprintId, createBundledPublication } from "../../src/bundled-publication";
import { definition, dispatchFixture, preview, seed, testContext, widgetResponse } from "../dispatch-fixture";

const databases: DatabaseSync[] = [];
function setup() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return {...dispatchFixture(db), db};
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const input = {departure: "12:00", point: preview.point};
const roadRef = {networkId: seed.networkId};
const close = {...roadRef, revision: 1, edgeId: "e1", closed: true};
const badge = {...definition.layout, margin: "badge-above" as const, detour: "highlight" as const};

// Independent digest implementation, included to catch drift in working canonicalization.
function hash(value: object): string {
  return createHash("sha256").update(JSON.stringify(value, (_, child) =>
    child && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.keys(child).toSorted().map(key => [key, child[key]])) : child)).digest("hex");
}

describe("Workshop conversational releases", () => {
  it("starts empty, binds two distinct generations and keeps private drafts out of the reader and broker", async () => {
    const f = setup();
    const complete = vi.spyOn(f.deps, "complete");
    expect(await f.service.command(f.owner, {action: "list"})).toEqual([]);
    expect(await f.service.releases(f.broker)).toEqual([]);
    await f.install();
    const empty = await f.blank();
    expect(empty).toMatchObject({status: "blank", revision: 0, widgetId: null, turns: [], release: null});
    const first = await f.author(empty, "Private planning instruction");
    expect(first.commitId).not.toBe(empty.commitId);
    expect(await f.show(first)).toEqual(preview);
    expect(await f.service.command(f.owner, {action: "pins", appId: first.appId})).toEqual([
      {id: "pier", label: "Port", point: preview.point, revision: preview.locationRevision},
    ]);
    expect(await f.service.command(f.owner, {action: "preview", appId: first.appId,
      revision: first.revision, input})).toEqual(preview);
    complete.mockResolvedValueOnce({supported: true, changes: {margin: "badge-above", detour: "highlight"}});
    const second = await f.author(first, "Change the arrangement");
    expect(second).toMatchObject({revision: 2, widgetId: first.widgetId, previewed: false,
      definition: {layout: badge}, status: "valid"});
    expect(complete).toHaveBeenCalledTimes(2);
    expect(JSON.parse(complete.mock.calls[1][1].prompt)).toEqual({
      current: {...definition.layout, appTitle: definition.appTitle, title: definition.title,
        purpose: definition.purpose}, instruction: "Change the arrangement",
    });
    expect(complete.mock.calls[0][1].schema).toHaveProperty("properties.definition");
    expect(complete.mock.calls[1][1].schema).toHaveProperty("properties.changes");
    expect(complete.mock.calls[1][1].schema).not.toHaveProperty("properties.definition");
    expect(complete.mock.calls[1][1].schema).not.toHaveProperty("properties.changes.properties.reads");
    expect(complete.mock.calls[1][1].prompt).not.toContain("Private planning instruction");
    expect(complete.mock.calls[1][1].prompt).not.toContain(preview.locationName);
    await expect(f.publish(first)).rejects.toMatchObject({code: "CONFLICT"});
    await expect(f.publish(second)).rejects.toMatchObject({code: "PREVIEW_REQUIRED"});
    expect(await f.service.pending(f.broker)).toEqual([]);
    await f.show(second);
    const published = await f.publish(second);
    const {appId, widgetId, version, digest, appDigest} = published.release!;
    expect(digest).toBe(hash({appId, widgetId, version, definition: second.definition}));
    expect(appDigest).toBe(hash({appId, widgetId, version, title: second.title, digest}));
    expect(appDigest).not.toBe(digest);
    const handle = widgetReference(published.release!);
    f.readers.add(f.viewer.principalId);
    await expect(f.service.open(f.viewer, handle)).rejects.toMatchObject({code: "WITHDRAWN"});
    const widgetOnly = await f.select(published, "widget");
    expect(await f.service.releases(f.viewer)).toEqual([]);
    const ready = await f.select(widgetOnly, "app");
    const open = await f.service.open(f.viewer, handle);
    expect(open).toEqual({...handle, definition: second.definition});
    expect((await f.service.releases(f.viewer))[0]).toEqual(ready.release);
    expect(JSON.stringify(ready.release)).not.toContain("Private");
    const intents = await f.service.pending(f.broker);
    expect(intents.map(i => [i.type, i.ref.sequence, i.ref.revision])).toEqual([
      ["workshop.published", 1, 1], ["workshop.selected", 2, 1], ["workshop.selected", 3, 1],
    ]);
    for (const intent of intents) {
      expect(intent.ref.resourceId).toBe(widgetId);
      expect(intent.digest).toBe(digest);
    }
    expect(JSON.stringify(intents)).not.toMatch(/Private|Delivery|North|prompt|sessionId|points/);
    const reopened = createWorkshop(f.deps);
    expect(await reopened.pending(f.broker)).toEqual(intents);
    await reopened.delivered(f.broker, intents[0].ref.eventId);
    await reopened.delivered(f.broker, intents[0].ref.eventId);
    expect(await reopened.pending(f.broker)).toEqual(intents.slice(1));
    expect(await reopened.open(f.viewer, handle)).toEqual(open);
  });

  it("keeps the selected app readable with no child identifier after independent withdrawal or denial", async () => {
    const f = setup();
    await f.install();
    const draft = await f.author(await f.blank());
    await f.show(draft);
    const published = await f.publish(draft);
    const {appId, version, appDigest, widgetId} = published.release!;
    const ref = {appId, version, appDigest};
    const shell = {...ref, title: draft.title, widget: null};
    f.readers.add(f.viewer.principalId);
    await expect(f.service.openApp(f.viewer, ref)).rejects.toMatchObject({code: "WITHDRAWN"});
    const app = await f.select(published, "app");
    expect(await f.service.openApp(f.viewer, ref)).toEqual(shell);
    expect(workshopOperation({action: "openApp", ref})).toBe("workshop.read");
    expect(await f.service.command(f.viewer, {action: "openApp", ref})).toEqual(shell);
    await expect(f.service.openApp(f.viewer, {...ref, version: 2})).rejects.toMatchObject({code: "STALE"});
    const both = await f.select(app, "widget");
    expect(await f.service.openApp(f.viewer, ref)).toEqual({...shell, widget: widgetReference(both.release!)});
    const grant = f.deps.authorize;
    f.deps.authorize = async (ctx, operation, id) => id !== widgetId && grant(ctx, operation, id);
    expect(await f.service.openApp(f.viewer, ref)).toEqual(shell);
    await expect(f.service.open(f.viewer, widgetReference(both.release!))).rejects.toMatchObject({code: "FORBIDDEN"});
    f.deps.authorize = grant;
    const removed = await f.select(both, "widget", "withdraw");
    expect(await f.service.openApp(f.viewer, ref)).toEqual(shell);
    await f.select(removed, "app", "withdraw");
    await expect(f.service.openApp(f.viewer, ref)).rejects.toMatchObject({code: "WITHDRAWN"});
  });

  it("preserves every omitted field across independent edits, including a later layout change", async () => {
    const f = setup();
    await f.install();
    const complete = vi.spyOn(f.deps, "complete");
    const initial = await f.author(await f.blank());
    complete.mockResolvedValueOnce({supported: true, changes: {margin: "badge-above", detour: "highlight"}});
    const first = await f.author(initial, "Rearrange the panel");
    expect(first.definition).toEqual({...definition, layout: badge});
    complete.mockResolvedValueOnce({supported: true, changes: {margin: "badge-below"}});
    const moved = await f.author(first, "Move the badge to the opposite side");
    const below = {...badge, margin: "badge-below"};
    expect(moved.definition).toEqual({...definition, layout: below});
    expect(first.definition!.layout).toEqual(badge);
    complete.mockResolvedValueOnce({supported: true, changes: {mapHeight: "compact", routeLabel: "Roads"}});
    const small = await f.author(moved, "Make the map smaller and revise the route caption");
    expect(small.definition).toEqual({...definition, layout: {...below, mapHeight: "compact", routeLabel: "Roads"}});
    expect(complete).toHaveBeenCalledTimes(4);
    expect(small.turns.map(turn => turn.problem)).toEqual([null, null, null, null]);
    await expect(f.publish(small)).rejects.toMatchObject({code: "PREVIEW_REQUIRED"});
    await f.show(small);
    expect((await f.publish(small)).release!.definition).toEqual(small.definition);
  });

  it("gives both turns the route direction and keeps the heading the author asked for", async () => {
    const f = setup();
    await f.install();
    const complete = vi.spyOn(f.deps, "complete");
    const request = "Show the quickest route from our base";
    const initial = await f.author(await f.blank(), request);
    const title = "From our base to the visit";
    complete.mockResolvedValueOnce({supported: true, changes: {title}});
    const named = await f.author(initial, `Change the heading to "${title}"`);
    complete.mockResolvedValueOnce({supported: true, changes: {margin: "badge-above"}});
    const moved = await f.author(named, "Put the time above the map");
    const sent = complete.mock.calls.map(([, body]) => body);
    expect(sent.map(body => JSON.parse(body.prompt).instruction)).toEqual([
      request, `Change the heading to "${title}"`, "Put the time above the map",
    ]);
    for (const {system} of sent) {
      const rules = system.replace(/\s+/g, " ");
      expect(rules).toContain("Every route runs from the starting point to the chosen address or saved point.");
      expect(rules).toContain("If the user gives the wording for a field, use it unchanged");
      // The rule comes from the renderer. It never names the current trip.
      for (const place of [preview.originName, preview.locationName]) expect(rules).not.toContain(place);
    }
    expect(moved.definition).toEqual({...definition, title, layout: {...definition.layout, margin: "badge-above"}});
    await f.show(moved);
    expect((await f.publish(moved)).release!.definition.title).toBe(title);
  });

  it("requires a supported full declaration on a blank Gadget and never converts an edit to a template", async () => {
    const f = setup();
    const complete = vi.spyOn(f.deps, "complete");
    const empty = await f.blank();
    complete.mockResolvedValueOnce({supported: true, changes: {margin: "badge-above"}});
    const invalid = await f.author(empty);
    expect(invalid.turns.at(-1)?.problem).toBe("INVALID_DEFINITION");
    expect(invalid.widgetId).toBeNull();
    complete.mockResolvedValueOnce({...widgetResponse(), supported: false});
    const unsupported = await f.author(invalid);
    expect(unsupported.turns.at(-1)?.problem).toBe("UNSUPPORTED");
    expect(unsupported.definition).toBeNull();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await f.service.pending(f.broker)).toHaveLength(0);
  });

  it("rejects a malformed, unsupported or unchanged last turn and preserves the prior published version", async () => {
    const f = setup();
    const published = await f.release();
    f.readers.add(f.viewer.principalId);
    const ref = widgetReference(published.release!);
    let draft = published;
    for (const [response, problem] of [
      [{supported: true, definition: {...definition, action: "eval"}}, "INVALID_DEFINITION"],
      [widgetResponse({layout: badge}), "INVALID_DEFINITION"],
      [{supported: true, changes: {title: "<img src=x>"}}, "INVALID_DEFINITION"],
      [{supported: true, changes: {purpose: "Go to 123 address"}}, "INVALID_DEFINITION"],
      [{supported: true, changes: {margin: "overlay"}}, "INVALID_DEFINITION"],
      [{supported: true, changes: {reads: ["crm.contact.read"]}}, "INVALID_DEFINITION"],
      [{supported: true, changes: {marginLabel: "Timing", detour: "standard"}}, "UNCHANGED"],
      [{supported: true, changes: {}}, "UNCHANGED"],
      [{supported: false, changes: {}}, "UNSUPPORTED"],
    ] as const) {
      f.deps.complete = async () => response;
      draft = await f.author(draft);
      expect(draft.status).toBe("invalid");
      expect(draft.definition).toBeNull();
      expect(draft.turns.at(-1)?.problem).toBe(problem);
      await expect(f.show(draft)).rejects.toMatchObject({code: "INVALID_DRAFT"});
      await expect(f.publish(draft)).rejects.toMatchObject({code: "INVALID_DRAFT"});
      expect((await f.service.open(f.viewer, ref)).digest).toBe(ref.digest);
    }
    const provider = vi.fn(async () => { throw new Error("private upstream details"); });
    f.deps.complete = provider;
    const failure = await f.author(draft);
    expect(failure.turns.at(-1)?.problem).toBe("MODEL_UNAVAILABLE");
    expect(provider).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(failure)).not.toContain("private upstream details");
    expect(await f.service.pending(f.broker)).toHaveLength(3);
  });

  it("keeps a revision private, requires a fresh selection and invalidates an exact open immediately on withdrawal", async () => {
    const f = setup();
    const first = await f.release();
    const v1 = widgetReference(first.release!);
    f.readers.add(f.viewer.principalId);
    f.deps.complete = async () => ({supported: true, changes: {title: "My changed heading", margin: "badge-below"}});
    const privateEdit = await f.author(first);
    await f.show(privateEdit);
    expect((await f.service.open(f.viewer, v1)).definition.title).toBe(first.definition!.title);
    const updated = await f.publish(privateEdit);
    const v2 = widgetReference(updated.release!);
    expect(v2).toMatchObject({appId: v1.appId, widgetId: v1.widgetId, version: 2});
    expect(v2.digest).not.toBe(v1.digest);
    expect(v2.appDigest).not.toBe(v1.appDigest);
    expect(await f.service.releases(f.viewer)).toEqual([]);
    const current = await f.select(await f.select(updated, "app"), "widget");
    await expect(f.service.open(f.viewer, v1)).rejects.toMatchObject({code: "STALE"});
    await expect(f.service.open(f.viewer, {...v2, appDigest: v1.appDigest})).rejects.toMatchObject({code: "STALE"});
    expect((await f.service.open(f.viewer, v2)).definition).toEqual({
      ...definition, title: "My changed heading", layout: {...definition.layout, margin: "badge-below"},
    });
    const removed = await f.select(current, "widget", "withdraw");
    expect(removed.release).toMatchObject({
      sequence: 7, app: {selected: true, withdrawn: false}, widget: {selected: false, withdrawn: true},
    });
    await expect(f.service.open(f.viewer, v2)).rejects.toMatchObject({code: "WITHDRAWN"});
    await expect(f.select(removed, "widget")).rejects.toMatchObject({code: "CONFLICT"});
    expect(await f.service.releases(f.viewer)).toEqual([]);
    expect((await f.service.releases(f.broker))[0]).toEqual(removed.release);
    expect((await f.service.pending(f.broker)).at(-1)).toMatchObject({
      type: "workshop.withdrawn", ref: {resourceId: v2.widgetId, sequence: 7},
    });
    expect((await f.service.command(f.owner, {action: "list"}))).toMatchObject([{appId: v1.appId}]);
  });

  it("serializes competing submissions and refuses late or uncertain model outcomes without another call", async () => {
    const f = setup();
    const draft = await f.blank();
    const interrupted = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    const provider = vi.fn(() => { started.resolve(); return interrupted.promise; });
    f.deps.complete = provider;
    const response = f.author(draft);
    await started.promise;
    await expect(f.author(draft)).rejects.toMatchObject({code: "CONFLICT"});
    const afterRestart = createWorkshop(f.deps);
    const appId = draft.appId;
    expect(await afterRestart.command(f.owner, {action: "state", appId})).toMatchObject({
      status: "generating", revision: 1,
    });
    await afterRestart.command(f.owner, {action: "discard", appId, revision: 1});
    interrupted.resolve(widgetResponse());
    await expect(response).rejects.toMatchObject({code: "CONFLICT"});
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await f.edit({action: "state", appId})).toMatchObject({status: "invalid", definition: null});
  });

  it("rolls back a failed publication intent and accepts only one of two publishers", async () => {
    const f = setup();
    await f.install();
    const draft = await f.author(await f.blank());
    await f.show(draft);
    f.db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON workshop_outbox BEGIN SELECT RAISE(ABORT,'offline'); END;");
    await expect(f.publish(draft)).rejects.toThrow("offline");
    expect(await f.service.releases(f.broker)).toEqual([]);
    f.db.exec("DROP TRIGGER reject_event");
    const results = await Promise.allSettled([f.publish(draft), f.publish(draft)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await f.service.pending(f.broker)).toHaveLength(1);
  });
});

describe("source and connection enforcement", () => {
  it("delivers the bundled Blueprint's real commit through the outbox without creating a Gadget or search target", async () => {
    const f = setup();
    const bundle = createBundledPublication(f.deps);
    const id = controlBlueprintId;
    await expect(bundle.read(f.broker, id)).rejects.toMatchObject({code: "NOT_FOUND"});
    await expect(bundle.publish(f.viewer, id)).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(bundle.publish({...f.owner, mode: "ask"}, id)).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(bundle.publish(f.owner, "different")).rejects.toMatchObject({code: "FORBIDDEN"});
    f.db.exec("CREATE TRIGGER stop_bundle BEFORE INSERT ON workshop_outbox BEGIN SELECT RAISE(ABORT,'test'); END;");
    await expect(bundle.publish(f.owner, id)).rejects.toThrow("test");
    await expect(bundle.read(f.broker, id)).rejects.toMatchObject({code: "NOT_FOUND"});
    f.db.exec("DROP TRIGGER stop_bundle");
    const result = await bundle.publish(f.owner, id);
    expect(result.commitId).toMatch(/^[a-f0-9]{40}$/);
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await bundle.publish(f.owner, id)).toEqual(result);
    expect(await bundle.read(f.broker, id)).toEqual(result);
    await expect(bundle.read(f.owner, id)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(bundle.read({...f.broker, spaceId:"other"}, id)).rejects.toMatchObject({code:"NOT_FOUND"});
    expect(await f.service.command(f.owner, {action:"list"})).toEqual([]);
    expect(await f.service.releases(f.broker)).toEqual([]);
    expect(await f.service.pending(f.broker)).toMatchObject([{
      type:"workshop.published", digest:result.digest, ref:{resourceId:id,revision:result.revision,sequence:1},
    }]);
    f.db.exec("UPDATE workshop_bundle_receipts SET body='{}'");
    await expect(bundle.read(f.broker,id)).rejects.toMatchObject({code:"STALE"});
  });

  it("removes a denied private title from the owner's library while retaining other Gadgets", async () => {
    const f = setup();
    const blocked = await f.author(await f.blank());
    const allowed = await f.blank();
    const grant = f.deps.authorize;
    f.deps.authorize = async (ctx, op, id) => id !== blocked.appId && grant(ctx, op, id);
    expect(await f.service.command(f.owner, {action: "list"})).toMatchObject([{appId: allowed.appId}]);
    await expect(f.edit({action: "state",appId:blocked.appId})).rejects.toMatchObject({code:"FORBIDDEN"});
    f.deps.authorize = grant;
    expect(await f.service.command(f.owner, {action: "list"})).toHaveLength(2);
  });

  it("keeps saved identity, decimal revision and point through both governed route calls", async () => {
    const f = setup();
    await f.install();
    const draft = await f.author(await f.blank());
    const savedPin = {id: preview.locationId, revision: preview.locationRevision, point: preview.point};
    const {departure} = input;
    const show = (pin: typeof savedPin) => f.service.command(f.owner, {
      action: "preview", appId: draft.appId, revision: draft.revision, input: {departure, savedPin: pin},
    });
    await expect(show({...savedPin, revision: "16"})).rejects.toMatchObject({code: "STALE"});
    await expect(show(savedPin)).resolves.toEqual(preview);
    const released = await f.select(await f.select(await f.publish(draft), "app"), "widget");
    const ref = widgetReference(released.release!);
    f.readers.add(f.viewer.principalId);
    const run = (pin: typeof savedPin) => f.service.command(f.viewer, {
      action: "run", ref, input: {departure, savedPin: pin},
    });
    await expect(run(savedPin)).resolves.toEqual(preview);
    await expect(run({...savedPin, id: "other"})).rejects.toMatchObject({code: "STALE"});
    await expect(run({...savedPin, point: [-75, 42]})).rejects.toMatchObject({code: "STALE"});
    await expect(run({...savedPin, revision: "16"})).rejects.toMatchObject({code: "STALE"});
  });

  it("vetoes stale, revoked, delegated or cross-Space access and rechecks after asynchronous route calls", async () => {
    const f = setup();
    const ref = widgetReference((await f.release()).release!);
    const task = testContext(f.viewer.principalId, "agent");
    await expect(f.service.open(task, ref)).rejects.toMatchObject({code: "FORBIDDEN"});
    f.readers.add(f.viewer.principalId);
    await expect(f.service.command(f.viewer, {action: "state", appId: ref.appId})).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.open({...task, generation: 2}, ref)).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.open({...task, taskId: undefined}, ref)).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.open({...task, spaceId: "other"}, ref)).rejects.toMatchObject({code: "NOT_FOUND"});
    await expect(f.service.open({...task, connectionId: f.owner.connectionId}, ref)).rejects.toMatchObject({code: "FORBIDDEN"});
    expect((await f.service.open(task, ref)).digest).toBe(ref.digest);
    expect(await f.service.command(task, {action: "run", ref, input})).toEqual(preview);
    expect(f.calls.at(-1)).toEqual(task);
    f.deps.route = async () => { f.readers.clear(); return preview; };
    await expect(f.service.command(task, {action: "run", ref, input})).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.pending(f.owner)).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.command({...f.owner, mode: "ask"}, {action: "create"}))
      .rejects.toMatchObject({code: "FORBIDDEN"});
  });

  it("accepts exact whitelisted commands only, without actor, credential, provider URL or arbitrary geometry", async () => {
    expect(workshopOperation({action: "roads", ...roadRef})).toBe("roads.read");
    expect(workshopOperation({action: "editRoad", ...close})).toBe("roads.edit");
    expect(workshopOperation({action: "author", appId: "new", revision: 0, prompt: "Arrange"}))
      .toBe("workshop.author");
    for (const body of [
      {action: "read", actor: "service"}, {action: "list", principalId: "builder"},
      {action: "roads", networkId: "https://third-party"}, {action: "editRoad", ...close, points: []},
      {action: "preview", appId: "new", revision: 1, input: {...input, address: "ambiguous"}},
      {action: "preview", appId: "new", revision: 1, input: {...input, departure: "33:00"}},
      {action: "create", connectionId: "owner"},
    ]) {
      expect(() => workshopOperation(body)).toThrow("INVALID_REQUEST");
    }
  });
});

describe("editable road source", () => {
  it("closes just one direction, handles conflicts and reopening, preserves revisions, and emits reference-only intents", async () => {
    const f = setup();
    const initial = await f.install();
    await expect(f.install()).rejects.toMatchObject({code: "CONFLICT"});
    await expect(f.service.roads(f.viewer, roadRef)).rejects.toMatchObject({code: "FORBIDDEN"});
    f.readers.add(f.viewer.principalId);
    const changed = await f.service.editRoad(f.owner, close);
    expect(changed).toMatchObject({revision: 2, edges: [{closed: true}, {closed: false}]});
    expect(changed.digest).not.toBe(initial.digest);
    expect(await f.service.roads(f.viewer, roadRef)).toMatchObject({revision: 2, digest: changed.digest});
    await expect(f.service.roads(f.viewer, initial.open)).rejects.toMatchObject({code: "STALE"});
    await expect(f.service.editRoad(f.owner, close)).rejects.toMatchObject({code: "CONFLICT"});
    await expect(f.service.roads({...f.viewer, companyId: "other"}, roadRef)).rejects.toMatchObject({code: "NOT_FOUND"});
    const same = await f.service.editRoad(f.owner, {...close, revision: 2});
    expect(same.revision).toBe(2);
    const reopened = await f.service.editRoad(f.owner, {...close, revision: 2, closed: false});
    expect(reopened.edges).toEqual(initial.edges);
    expect((await f.service.pending(f.broker)).map(event => [event.type, event.ref.sequence])).toEqual([
      ["roads.changed", 2], ["roads.changed", 3],
    ]);
    const permits = f.deps.authorize;
    f.deps.authorize = async (ctx, operation) =>
      ctx.actor !== "agent" && (operation === "roads.edit" || permits(ctx, operation));
    await expect(f.service.roads(testContext(f.viewer.principalId, "agent"), roadRef))
      .rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.editRoad(f.viewer, {...close, revision: 3})).rejects.toMatchObject({code: "FORBIDDEN"});
    expect((await f.service.roads(f.viewer, roadRef)).revision).toBe(3);
  });

  it("validates geometry, graph topology, intervals and limits, while distinguishing an empty source", async () => {
    const f = setup();
    await expect(f.service.roads(f.owner, roadRef)).rejects.toMatchObject({code: "NOT_FOUND"});
    for (const patch of [
      {id: "e2"}, {minutes: -4}, {points: [[10, 95], [1, 1]]}, {points: [[10, 10]]},
      {points: [[10, 10], [10, 10]]}, {points: [[10, 10], [-75, 41]]},
      {points: Array.from({length: 257}, () => [10, 10])}, {closed: 0}, {url: "external"},
      {activeFrom: "2027-08-01T00:00:00Z", activeUntil: "2027-07-01T00:00:00Z"},
    ]) {
      await expect(f.service.installRoads(f.owner, {...seed, edges: [{...seed.edges[0], ...patch}, seed.edges[1]]} as RoadSeed))
        .rejects.toMatchObject({code: "INVALID_REQUEST"});
    }
    await f.service.installRoads(f.owner, {...seed, edges: []});
    expect((await f.service.roads(f.owner, roadRef)).edges).toEqual([]);
  });

  it("atomically refuses a change when outbox persistence fails", async () => {
    const f = setup();
    await f.install();
    f.db.exec("CREATE TRIGGER reject_change BEFORE INSERT ON workshop_outbox BEGIN SELECT RAISE(ABORT,'offline'); END;");
    await expect(f.service.editRoad(f.owner, close)).rejects.toThrow("offline");
    expect(await f.service.roads(f.owner, roadRef)).toMatchObject({revision: 1, edges: seed.edges});
    expect(await f.service.pending(f.broker)).toEqual([]);
  });

  it("binds a reader's route to authorized source geometry, directed costs, revision and closure status", async () => {
    const f = setup();
    const ref = widgetReference((await f.release()).release!);
    f.readers.add(f.viewer.principalId);
    const run = () => f.service.command(f.viewer, {action: "run", ref, input});
    const grant = f.deps.authorize;
    f.deps.authorize = async (ctx, op, id) => op !== "roads.read" && grant(ctx, op, id);
    await expect(run()).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(f.service.editRoad(f.owner, close)).rejects.toMatchObject({code: "FORBIDDEN"});
    f.deps.authorize = grant;
    const first = preview.segments[0];
    for (const invalid of [
      {...preview, locationId: "other"},
      {...preview, segments: [{...first, id: "unrelated"}]},
      {...preview, segments: [{...first, name: "Changed"}]},
      {...preview, segments: [{...first, points: [preview.originPoint, preview.point, preview.point]}]},
      {...preview, alternate: {name: "Other", segments: preview.segments, durationMinutes: 6}},
      {...preview, durationMinutes: 8, arrival: "2027-05-01T12:08:00Z", marginMinutes: 2},
    ]) {
      f.deps.route = async () => invalid;
      await expect(run()).rejects.toMatchObject({code: "INVALID_ROUTE"});
    }
    f.deps.route = async () => {
      await f.service.editRoad(f.owner, close);
      return preview;
    };
    await expect(run()).rejects.toMatchObject({code: "STALE"});
    f.deps.route = async () => ({...preview, roadRevision: 2});
    await expect(run()).rejects.toMatchObject({code: "INVALID_ROUTE"});
  });

  it("accepts the authorized detour and its entry-time window only with the current closure set", async () => {
    const f = setup();
    const main = seed.edges[0];
    const bend: [number,number] = [-75.5,40.5];
    const entrance = {...main, id: "entry", name: "West", to: "fork", minutes: 3,
      points: [preview.originPoint, bend]};
    const exit = {...main, id: "exit", name: "West", from: "fork", minutes: 5,
      activeFrom: "2027-05-01T12:03:00Z", activeUntil: "2027-05-01T12:10:00Z", points: [bend, preview.point]};
    await f.service.installRoads(f.owner, {...seed, edges: [main,entrance,exit]});
    const detour = {name: "West", durationMinutes: 8,
      segments: [entrance,exit].map(({id,name,points}) => ({id,name,points}))};
    f.deps.complete = async () => widgetResponse({layout: {...badge, marginLabel: "Early/Late"}});
    f.deps.route = async () => ({...preview, alternate: detour});
    const draft = await f.author(await f.blank());
    expect(await f.show(draft)).toEqual({...preview,alternate:detour});
    const selected = await f.select(await f.select(await f.publish(draft),"app"),"widget");
    const ref = widgetReference(selected.release!);
    f.readers.add(f.viewer.principalId);
    const run = () => f.service.command(f.viewer, {action: "run", ref, input});
    await f.service.editRoad(f.owner,close);
    const rerouted = {...preview,...detour, arrival: "2027-05-01T12:08:00Z", marginMinutes: 2, roadRevision: 2};
    f.deps.route = async () => rerouted;
    await expect(run()).rejects.toMatchObject({code: "INVALID_ROUTE"});
    const current = {...rerouted, closures: preview.segments};
    f.deps.route = async () => current;
    expect(await run()).toEqual(current);
    f.deps.route = async () => ({...current, departure:"2027-05-01T12:07:00Z",
      arrival:"2027-05-01T12:15:00Z", marginMinutes:-5});
    await expect(run()).rejects.toMatchObject({code: "INVALID_ROUTE"});
    await f.service.editRoad(f.owner,{...close, revision:2, closed:false});
    f.deps.route = async () => ({...preview, roadRevision:3, alternate:detour});
    expect(await run()).toMatchObject({roadRevision:3,segments:preview.segments});
    expect((await f.service.open(f.viewer,ref)).digest).toBe(ref.digest);
  });

  it("withholds malformed provider responses and invalidates preview certification after a road edit", async () => {
    const f = setup();
    await f.install();
    const draft = await f.author(await f.blank());
    for (const invalid of [
      {...preview, marginMinutes: -99}, {...preview, zone: "Unrecognized"},
      {...preview, closures: preview.segments}, {...preview, segments: []}, {...preview, durationMinutes: 8},
    ]) {
      f.deps.route = async () => invalid;
      await expect(f.show(draft)).rejects.toMatchObject({code: "INVALID_ROUTE"});
      await expect(f.publish(draft)).rejects.toMatchObject({code: "PREVIEW_REQUIRED"});
    }
    f.deps.route = async () => preview;
    await f.show(draft);
    await f.service.editRoad(f.owner, close);
    await expect(f.publish(draft)).rejects.toMatchObject({code: "PREVIEW_REQUIRED"});
    await expect(f.show(draft)).rejects.toMatchObject({code: "STALE"});
  });
});
