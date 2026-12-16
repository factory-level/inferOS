import {
  createExecutionContext,
  evictDurableObject,
  reset,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { makeUserStorage } from "../src/storage-schema/user-storage";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { discoveryBlueprintRevision } from "../src/discovery-native";

const profile = { type: "user" as const, id: "native-owner", name: "Owner" };
const metadata = {
  title: "Owned template",
  description: "Private prompt must not leave",
  author: profile,
  created: new Date(0),
  lastUpdated: new Date(0),
  version: 1,
  bindings: {},
};
afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});
async function fixture() {
  const ctx = createExecutionContext(),
    user = ctx.exports.UserDurableObject.getByName(crypto.randomUUID());
  await runInDurableObject(user, (_, state) => {
    const s = makeUserStorage(state.storage);
    s.created.put(true);
    s.profile.put(profile);
  });
  return { ctx, user };
}
it("cold reads only owned uploaded choices with stable bounded pagination, no hidden count and no storage writes", async () => {
  const { user } = await fixture();
  await runInDurableObject(user, (_, state) => {
    const s = makeUserStorage(state.storage);
    for (let i = 0; i < 24; i++)
      s.libraryBlueprints.put({
        id: `bp-${String(i).padStart(2, "0")}`,
        metadata: { ...metadata, title: `Template ${i}` },
        uploaded: true,
        addedAt: new Date(),
      });
    s.libraryBlueprints.put({
      id: "saved-other-owner",
      metadata,
      uploaded: false,
      addedAt: new Date(),
    });
    s.discoveryBlueprints.put({ id: "bp-00", version: 9, epoch: "retired", retired: true });
    s.blueprintDeletions.put({ id: "bp-01", state: "pending" });
  });
  await evictDurableObject(user);
  const before = await runInDurableObject(user, (_, state) => [...state.storage.kv.list()]);
  const one = await user.getDiscoveryEditorBlueprintChoices(profile.id, null);
  expect(one.choices).toHaveLength(20);
  expect(one.choices[0].id).toBe("bp-02");
  expect(one.nextCursor).toBe("bp-21");
  const two = await user.getDiscoveryEditorBlueprintChoices(profile.id, one.nextCursor);
  expect(two.choices.map((c) => c.id)).toEqual(["bp-22", "bp-23"]);
  expect(two.nextCursor).toBeNull();
  expect(Object.keys(one)).toEqual(["choices", "nextCursor"]);
  expect(Object.keys(one.choices[0])).toEqual(["id", "title", "bindingVersion"]);
  expect(JSON.stringify(one)).not.toContain("Private prompt");
  expect(await runInDurableObject(user, (_, state) => [...state.storage.kv.list()])).toEqual(
    before,
  );
  expect(
    await runInDurableObject(user, async (instance) => {
      try {
        await instance.getDiscoveryEditorBlueprintChoices("another-owner", null);
        return "accepted";
      } catch (error) {
        return String(error);
      }
    }),
  ).toContain("Not permitted");
});
it("checks current native published source and refuses old-schema proof without migration or partial results", async () => {
  const { ctx, user } = await fixture(),
    workspace = ctx.exports.OverseerDurableObject.getByName(crypto.randomUUID());
  await runInDurableObject(workspace, (_, state) => {
    const s = makeOverseerStorage(state.storage);
    s.version.put(OVERSEER_STORAGE_VERSION);
    s.ownerId.put(user.id.toString());
    s.blueprints.put({ id: "published", metadata, discoveryPublication: 1 });
  });
  await runInDurableObject(user, (_, state) => {
    const s = makeUserStorage(state.storage);
    s.blueprints.put({ id: "published", gadgetId: workspace.id.toString(), metadata });
    s.discoveryPublications.put({
      id: "published",
      workspaceId: workspace.id.toString(),
      generation: 1,
      ready: true,
      revision: discoveryBlueprintRevision(metadata),
    });
    s.libraryBlueprints.put({ id: "aaa-upload", metadata, uploaded: true, addedAt: new Date() });
  });
  expect(
    (await user.getDiscoveryEditorBlueprintChoices(profile.id, null)).choices.map((c) => c.id),
  ).toEqual(["aaa-upload", "published"]);
  await runInDurableObject(workspace, (_, state) =>
    makeOverseerStorage(state.storage).version.put(6),
  );
  expect(
    await runInDurableObject(user, async (instance) => {
      try {
        await instance.getDiscoveryEditorBlueprintChoices(profile.id, null);
        return "accepted";
      } catch (error) {
        return String(error);
      }
    }),
  ).toContain("unavailable");
  expect(
    await runInDurableObject(workspace, (_, state) =>
      makeOverseerStorage(state.storage).version.get(),
    ),
  ).toBe(6);
});
it("excludes dirty or retiring sources and preserves independent observed binding versions", async () => {
  const { ctx, user } = await fixture(),
    workspace = ctx.exports.OverseerDurableObject.getByName(crypto.randomUUID());
  await runInDurableObject(workspace, (_, state) => {
    const s = makeOverseerStorage(state.storage);
    s.version.put(OVERSEER_STORAGE_VERSION);
    s.ownerId.put(user.id.toString());
    s.blueprints.put({ id: "published", metadata, dirty: true, discoveryPublication: 1 });
  });
  await runInDurableObject(user, (_, state) => {
    const s = makeUserStorage(state.storage);
    s.blueprints.put({ id: "published", gadgetId: workspace.id.toString(), metadata });
    s.discoveryPublications.put({
      id: "published",
      workspaceId: workspace.id.toString(),
      generation: 1,
      ready: true,
      revision: discoveryBlueprintRevision(metadata),
    });
    s.discoveryBlueprints.put({ id: "published", epoch: "epoch", version: 8, retired: false });
  });
  expect((await user.getDiscoveryEditorBlueprintChoices(profile.id, null)).choices).toEqual([]);
  await runInDurableObject(workspace, (_, state) => {
    const s = makeOverseerStorage(state.storage);
    s.blueprints.put({ ...s.blueprints.get("published")!, dirty: false });
  });
  expect((await user.getDiscoveryEditorBlueprintChoices(profile.id, null)).choices).toEqual([
    { id: "published", title: metadata.title, bindingVersion: 8 },
  ]);
  await runInDurableObject(workspace, (_, state) => {
    const s = makeOverseerStorage(state.storage);
    s.blueprints.put({ ...s.blueprints.get("published")!, discoveryRetiring: true });
  });
  expect((await user.getDiscoveryEditorBlueprintChoices(profile.id, null)).choices).toEqual([]);
});

it('traverses excluded prefixes and merges both owner collections without skipping later eligible choices', async () => {
  const {user} = await fixture();
  await runInDurableObject(user,(_,state)=>{
    const s=makeUserStorage(state.storage);
    for(let i=0;i<96;i++)s.libraryBlueprints.put({id:`a-${String(i).padStart(3,'0')}`,metadata,uploaded:false,addedAt:new Date()});
    for(let i=0;i<45;i++){
      const id=`b-${String(i).padStart(3,'0')}`;
      if(i%2)s.blueprints.put({id,metadata});
      else s.libraryBlueprints.put({id,metadata,uploaded:true,addedAt:new Date()});
    }
  });
  let cursor:string|null=null;const seen:string[]=[];
  do{
    const page=await user.getDiscoveryEditorBlueprintChoices(profile.id,cursor);
    expect(page.choices.length).toBeLessThanOrEqual(20);
    seen.push(...page.choices.map(item=>item.id));cursor=page.nextCursor;
  }while(cursor!==null);
  expect(seen).toEqual(Array.from({length:45},(_,i)=>`b-${String(i).padStart(3,'0')}`));
});
