// FAC-438: an InferOS workspace's InferLab Space. A workspace goes into a Space only with the
// person's live grant there, checked through InferLab; it cannot move while an InferLab binding,
// made in its old Space, is still in it.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { RpcStub as NativeRpcStub } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { GatekeeperSubject } from "@gadgets/workshop-shared/gatekeeper";
import { OverseerDurableObject } from "../src/overseer.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations.js";
import { subjectAccountName } from "../src/account-subject.js";
import type { SpaceAuthority } from "../src/attention.js";
import { canonicalSpaceId, creationSpace } from "../src/workspace-space.js";
import { openFakeOverseer } from "./fixtures.js";

const ISSUER = "http://localhost:8080";
const SPACE = "00000000-0000-4000-8000-000000000011";
const OTHER_SPACE = "00000000-0000-4000-8000-000000000021";
const subject = (id: string): GatekeeperSubject => ({issuer: ISSUER, subject: id});

/** A storage singleton that tells its subscribers of each put. */
function singleton<T>(value: T) {
  let subscribers = new Set<{update(value: T): void}>();
  return {
    get: () => value,
    put(next: T) { value = next; for (let s of subscribers) s.update(next); },
    subscribe(s: {update(value: T): void}) { subscribers.add(s); },
    unsubscribe(s: {update(value: T): void}) { subscribers.delete(s); },
    subscribers: () => subscribers.size,
  };
}

/** An InferLab authority holding a fixed set of `account|space` grants. */
class FakeSpaces implements SpaceAuthority {
  grants = new Set<string>();
  asked: string[] = [];
  failing = false;
  async holdsSpace(who: GatekeeperSubject, spaceId: string) {
    this.asked.push(spaceId);
    if (this.failing) throw new Error("InferLab unavailable");
    return this.grants.has(`${subjectAccountName(who)}|${spaceId}`);
  }
}

type Impl = OverseerDurableObject["impl"];
const withImpl = <T>(stub: DurableObjectStub<OverseerDurableObject>, fn: (impl: Impl) => Promise<T> | T) =>
  runInDurableObject(stub, (instance: OverseerDurableObject) => fn(instance.impl));

/** A workspace owned by an InferLab person, in no Space, with the given Space authority. */
async function setup(spaces: SpaceAuthority | null) {
  let run = crypto.randomUUID();
  let ownerName = subjectAccountName(subject(`owner-${run}`));
  let owner = env.TEST_USER.getByName(ownerName);
  await runInDurableObject(owner, (_i, ctx) =>
    makeUserStorage(ctx.storage).profile.put({type: "user", id: ownerName, name: ownerName}));
  let workspace = env.TEST_OVERSEER.getByName(run);
  let workspaceId = workspace.id.toString();
  await owner.newWorkspace(workspaceId, "Workspace");
  await withImpl(workspace, impl => {
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(owner.id.toString());
    impl.ownerId = owner.id.toString();
    impl.ownerProfileId = ownerName;
  });
  const move = (spaceId: string | null) => withImpl(workspace, impl => {
    impl.spaceAuthority = () => spaces;
    return impl.changeSpace(spaceId);
  });
  const linked = () => withImpl(workspace, impl => impl.storage.spaceId.get());
  const listed = () => runInDurableObject(owner, (_i, ctx) => makeUserStorage(ctx.storage).gadgets.get(workspaceId));
  return {workspace, workspaceId, owner, ownerName, move, linked, listed};
}

describe("creating a workspace in a Space", () => {
  it("creates in no Space when none is asked for, without asking InferLab", async () => {
    let spaces = new FakeSpaces();
    expect(await creationSpace(spaces, subjectAccountName(subject("a")), undefined)).toBeNull();
    expect(await creationSpace(null, subjectAccountName(subject("a")), {})).toBeNull();
    expect(spaces.asked).toEqual([]);
  });

  it("creates in a Space the creator holds a live grant in, in canonical form", async () => {
    let spaces = new FakeSpaces();
    let me = subjectAccountName(subject("creator"));
    spaces.grants.add(`${me}|${SPACE}`);
    expect(await creationSpace(spaces, me, {spaceId: SPACE.toUpperCase()})).toBe(SPACE);
  });

  it("refuses a Space without a grant, without an InferLab identity or authority, and when InferLab fails", async () => {
    let spaces = new FakeSpaces();
    let me = subjectAccountName(subject("creator"));
    await expect(creationSpace(spaces, me, {spaceId: SPACE})).rejects.toThrow("You don't have access to that InferLab Space.");
    await expect(creationSpace(spaces, "not-an-inferlab-account", {spaceId: SPACE})).rejects.toThrow(/no InferLab identity/);
    await expect(creationSpace(null, me, {spaceId: SPACE})).rejects.toThrow(/can't check InferLab Space access/);
    await expect(creationSpace(spaces, me, {spaceId: "drone"})).rejects.toThrow("An InferLab Space id is a UUID.");
    spaces.failing = true;
    await expect(creationSpace(spaces, me, {spaceId: SPACE})).rejects.toThrow("InferLab unavailable");
  });

  it("sets a new workspace's Space once, before anything is bound", async () => {
    let fixture = await setup(new FakeSpaces());
    await fixture.workspace.adoptCreationSpace(SPACE);
    expect(await fixture.linked()).toBe(SPACE);
    await expect(withImpl(fixture.workspace, impl => impl.adoptCreationSpace(OTHER_SPACE))).rejects.toThrow(/set only once/);
    expect(await fixture.linked()).toBe(SPACE);
  });
});

describe("moving a workspace between Spaces", () => {
  it("moves into a Space the owner holds, and the owner's list follows", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    await fixture.move(SPACE);
    expect(await fixture.linked()).toBe(SPACE);
    expect((await fixture.listed())?.spaceId).toBe(SPACE);
    await fixture.move(null);
    expect(await fixture.linked()).toBeNull();
    expect((await fixture.listed())?.spaceId).toBeNull();
  });

  // FAC-438 round 2: Attention admitted under one link publishes only while its version holds.
  it("bumps the link version on every change, and not on a no-op", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    const version = () => withImpl(fixture.workspace, impl => impl.storage.spaceVersion.get());
    expect(await version()).toBe(0);
    await fixture.move(SPACE);
    expect(await version()).toBe(1);
    await fixture.move(SPACE);
    expect(await version()).toBe(1);
    await fixture.move(null);
    await fixture.move(SPACE);
    expect(await version()).toBe(3);
  });

  // FAC-438 round 2: the suite links only an unlinked workspace, and never overwrites another link.
  it("moves with an expected Space only if the workspace is still in it", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    spaces.grants.add(`${fixture.ownerName}|${OTHER_SPACE}`);
    const cas = (spaceId: string | null, expected: string | null) => withImpl(fixture.workspace, impl => {
      impl.spaceAuthority = () => spaces;
      return impl.changeSpace(spaceId, expected);
    });
    await cas(SPACE, null);
    expect(await fixture.linked()).toBe(SPACE);
    await cas(SPACE, null);  // already there: idempotent
    expect(await fixture.linked()).toBe(SPACE);
    await expect(cas(OTHER_SPACE, null)).rejects.toThrow(`This workspace is already in InferLab Space ${SPACE}.`);
    expect(await fixture.linked()).toBe(SPACE);
  });

  it("refuses a compare-and-set when another link lands while InferLab is being asked", async () => {
    let fixture = await setup(null);
    let refused = await withImpl(fixture.workspace, async impl => {
      impl.spaceAuthority = () => ({holdsSpace: async () => {
        // The owner links the workspace elsewhere while the script's grant check is in flight.
        impl.storage.spaceId.put(OTHER_SPACE);
        return true;
      }});
      return impl.changeSpace(SPACE, null).then(() => "(moved)", (error: Error) => error.message);
    });
    expect(refused).toBe(`This workspace is already in InferLab Space ${OTHER_SPACE}.`);
    expect(await fixture.linked()).toBe(OTHER_SPACE);
  });

  it("refuses a move into a Space the owner holds no grant in, and changes nothing", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    await fixture.move(SPACE);
    await expect(fixture.move(OTHER_SPACE)).rejects.toThrow("You don't have access to that InferLab Space.");
    expect(await fixture.linked()).toBe(SPACE);
    expect((await fixture.listed())?.spaceId).toBe(SPACE);
  });

  it("refuses any move while an InferLab binding is in the workspace, and keeps its Space", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    spaces.grants.add(`${fixture.ownerName}|${OTHER_SPACE}`);
    await fixture.move(SPACE);
    await withImpl(fixture.workspace, impl => {
      impl.storage.gatekeepers.put({id: 7, class: {vendorId: "inferlabops"}, resourceTitle: "Main yard",
        resourceUrl: `inferops://project/location/${SPACE}`} as never);
    });
    for (let target of [OTHER_SPACE, null]) {
      await expect(fixture.move(target)).rejects.toThrow(/Remove this workspace's InferLab bindings first \(Main yard\)/);
    }
    expect(await fixture.linked()).toBe(SPACE);
    await expect(withImpl(fixture.workspace, impl => impl.adoptCreationSpace(OTHER_SPACE))).rejects.toThrow(/set only once/);
  });

  // FAC-438 round 2: what each firing of the workspace's hook reports, which the InferLab gatekeeper
  // checks before delivering, still names the Space after a refused move.
  it("keeps reporting its Space to each hook firing after a refused move", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    spaces.grants.add(`${fixture.ownerName}|${OTHER_SPACE}`);
    await fixture.move(SPACE);
    await withImpl(fixture.workspace, impl => {
      impl.storage.gatekeepers.put({id: 7, class: {vendorId: "inferlabops"}, resourceTitle: "Main yard",
        resourceUrl: `inferops://project/location/${SPACE}`} as never);
      impl.storage.boundHooks.put({id: 1, gatekeeperId: 7, vendorId: "inferlabops", enabled: true} as never);
    });
    await expect(fixture.move(OTHER_SPACE)).rejects.toThrow(/Remove this workspace's InferLab bindings first/);
    // No admin config is stored: a firing reads the defaults, as on a fresh deployment.
    const fire = (hookId: number) => runInDurableObject(fixture.workspace, (instance: OverseerDurableObject) => {
      Object.assign(instance, {env: {...(instance as unknown as {env: object}).env, BLUEPRINTS: {get: async () => null}}});
      return instance.startHook(hookId);
    });
    expect((await fire(1)).spaceId).toBe(SPACE);
    await withImpl(fixture.workspace, impl => {
      impl.storage.boundHooks.delete(1);
      impl.storage.gatekeepers.delete(7);
    });
    await fixture.move(OTHER_SPACE);
    await withImpl(fixture.workspace, impl => {
      impl.storage.boundHooks.put({id: 2, gatekeeperId: 8, vendorId: "email", enabled: true} as never);
    });
    let firing = await fire(2);
    expect(firing.spaceId).toBe(OTHER_SPACE);
  });

  it("refuses a move when the binding arrives while InferLab is being asked", async () => {
    let fixture = await setup(null);
    await expect(withImpl(fixture.workspace, impl => {
      impl.spaceAuthority = () => ({
        holdsSpace: async () => {
          impl.storage.gatekeepers.put({id: 8, class: {vendorId: "inferlabops"}, resourceTitle: "Late",
            resourceUrl: `inferops://project/location/${SPACE}`} as never);
          return true;
        },
      });
      return impl.changeSpace(SPACE);
    })).rejects.toThrow(/Remove this workspace's InferLab bindings first \(Late\)/);
    expect(await fixture.linked()).toBeNull();
  });

  it("keeps a non-InferLab binding out of the way of a move", async () => {
    let spaces = new FakeSpaces();
    let fixture = await setup(spaces);
    spaces.grants.add(`${fixture.ownerName}|${SPACE}`);
    await withImpl(fixture.workspace, impl => {
      impl.storage.gatekeepers.put({id: 9, class: {vendorId: "github"}, resourceTitle: "repo",
        resourceUrl: "https://github.com/example/repo"} as never);
    });
    await fixture.move(SPACE);
    expect(await fixture.linked()).toBe(SPACE);
  });
});

describe("who may move a workspace", () => {
  it("lets only the owner ask, in canonical form", async () => {
    let changeSpace = vi.fn(async () => {});
    let owner = await openFakeOverseer({}, {impl: {changeSpace}});
    await owner.setSpace(SPACE.toUpperCase());
    await owner.setSpace(null);
    await owner.setSpace(SPACE, OTHER_SPACE.toUpperCase());
    expect(changeSpace.mock.calls).toEqual([[SPACE, undefined], [null, undefined], [SPACE, OTHER_SPACE]]);

    let shared = {chatMeta: {list: () => []}, nextChatSequences: {get: () => undefined}};
    let builder = await openFakeOverseer(shared, {userId: "builder-id", impl: {changeSpace}});
    await expect(builder.setSpace(SPACE)).rejects.toThrow("Only the workspace's owner can change its InferLab Space.");
    let viewer = await openFakeOverseer({}, {role: "use", impl: {changeSpace}});
    await expect(viewer.setSpace(SPACE)).rejects.toThrow();
    await expect(owner.setSpace("drone")).rejects.toThrow("An InferLab Space id is a UUID.");
    expect(changeSpace).toHaveBeenCalledTimes(3);
  });

  // FAC-438 round 2: a viewer sees a move as it happens, as a builder does.
  it("tells both build and use subscribers when the link changes, until they unsubscribe", async () => {
    for (let role of ["build", "use"] as const) {
      let space = singleton<string | null>(null);
      let storage = {spaceId: space, totalCost: singleton(undefined),
        ownerInvitesOnly: singleton(undefined), title: singleton("Test Workspace"),
        containsRestrictedData: singleton(false), deleting: {get: () => false},
        chatMeta: {list: () => []}, nextChatSequences: {get: () => undefined}};
      let overseer = await openFakeOverseer(storage, {role, userId: "viewer-id",
        impl: {storage: storage as never}});
      // The fixture puts plain title and restricted-data reads in; these tests subscribe to them.
      Object.assign(storage, {title: singleton("Test Workspace"), containsRestrictedData: singleton(false)});
      let seen: (string | null | undefined)[] = [];
      let lease = await overseer.subscribeToMetadata(new NativeRpcStub(
          (metadata: {spaceId?: string | null}) => { seen.push(metadata.spaceId); }) as never);
      space.put(SPACE);
      await vi.waitFor(() => expect(seen, role).toEqual([null, SPACE]));
      (lease as unknown as Disposable)[Symbol.dispose]();
      await vi.waitFor(() => expect(space.subscribers(), role).toBe(0));
    }
  });

  it("reads a workspace stored before the link existed as in no Space", async () => {
    let fixture = await setup(new FakeSpaces());
    expect(await fixture.linked()).toBeNull();
  });
});

describe("canonicalSpaceId", () => {
  it("lower-cases a UUID and refuses anything else", () => {
    expect(canonicalSpaceId(SPACE.toUpperCase())).toBe(SPACE);
    expect(() => canonicalSpaceId("not-a-space")).toThrow("An InferLab Space id is a UUID.");
  });
});
