import { BUNDLED_BLUEPRINTS } from "./generated/bundled-blueprints";
import { discoveryDigest } from "./discovery-wire";
import { buildSnapshotRelease } from "./blueprint-release";
import { audience, check, requireGrant, type WorkshopContext, type WorkshopDependencies } from "./dispatch/contract";
import { WorkshopStore } from "./dispatch/store";

/** Existing, unrelated Blueprint used for the isolated pre-publication delivery check. */
export const controlBlueprintId = "inferlab.business-metrics";

type Receipt = {
  blueprintId: string; resourceId: string; title: string; commitId: string;
  revision: number; version: number; digest: string;
};

/** Use the same file fingerprint as the bundled Blueprint generator, and the same native commit. */
function bundle(id: string) {
  check(id === controlBlueprintId, "FORBIDDEN");
  const entry = BUNDLED_BLUEPRINTS.find(item => item.blueprintId === id);
  check(entry, "NOT_FOUND");
  const {created, version, lastUpdated, bindings, files, contentHash, title, revision} = entry;
  const digest = discoveryDigest(JSON.stringify({created, version, lastUpdated, bindings, files}));
  check(contentHash === digest && new Map(files).size === files.length, "UNAVAILABLE");
  const {commitId} = buildSnapshotRelease(new Map(files));
  const receipt: Receipt = {blueprintId: id, resourceId: id, title, commitId, revision, version, digest};
  return {receipt, files};
}

/** Committed, deployment-owned publication. No Gadget chat, child or discovery choice is created.
 * Only the trusted server may register these operations through Workshop Gatekeeper. */
export function createBundledPublication(deps: Pick<WorkshopDependencies, "db" | "authorize">) {
  const store = new WorkshopStore(deps.db);
  deps.db.exec(`CREATE TABLE IF NOT EXISTS workshop_bundle_receipts (
    scope TEXT NOT NULL, blueprint TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (scope,blueprint)
  )`);
  function verified(ctx: WorkshopContext, id: string) {
    const row = deps.db.prepare("SELECT body FROM workshop_bundle_receipts WHERE scope=? AND blueprint=?")
      .get(JSON.stringify(audience(ctx)), id);
    if (!row) return null;
    const {receipt, files} = bundle(id);
    check(typeof row === "object" && "body" in row && row.body === JSON.stringify(receipt), "STALE");
    const saved = store.files(ctx, id, receipt.commitId);
    check(saved.size === files.length && files.every(([path, source]) => saved.get(path) === source), "STALE");
    return receipt;
  }

  return {
    async publish(ctx: WorkshopContext, id: string): Promise<Receipt> {
      check(id === controlBlueprintId, "FORBIDDEN");
      await requireGrant(deps, ctx, "workshop.publish", id);
      return store.write(() => {
        const current = verified(ctx, id);
        if (current) return current;
        const {receipt, files} = bundle(id);
        check(store.snapshot(ctx, id, new Map(files)) === receipt.commitId, "UNAVAILABLE");
        deps.db.prepare("INSERT INTO workshop_bundle_receipts(scope,blueprint,body) VALUES (?,?,?)")
          .run(JSON.stringify(audience(ctx)), id, JSON.stringify(receipt));
        store.intent(ctx, "workshop.published", id, receipt.revision, 1, receipt.digest);
        return receipt;
      });
    },
    async read(ctx: WorkshopContext, id: string): Promise<Receipt> {
      check(id === controlBlueprintId, "FORBIDDEN");
      await requireGrant(deps, ctx, "events.receive");
      await requireGrant(deps, ctx, "workshop.read", id);
      const receipt = verified(ctx, id);
      check(receipt, "NOT_FOUND");
      return receipt;
    },
  };
}
