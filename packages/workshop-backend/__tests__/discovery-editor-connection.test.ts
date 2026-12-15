// The discovery editor's writes go over the person's own InferLab operations connection (FAC-235),
// never over their sign-in (review H2 on inferOS#549, inferops agent-integration rule 6). The
// browser session only says who the person is, and must be their own InferLab sign-in; the kernel
// hands the request to the one connected account of the operations vendor whose subject is theirs,
// with live credentials. The sign-in's account is never called.
import { env } from "cloudflare:workers";
import { createExecutionContext, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subjectAccountName } from "../src/account-subject";
import { hashSecret } from "../src/connect-handoff";
import { OverseerDurableObject } from "../src/overseer";
import type { UserDurableObject } from "../src/user";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage";
import { makeUserStorage } from "../src/storage-schema/user-storage";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import type { FakeDiscoveryAccount } from "./test-worker.js";

const ISSUER = "https://identity.test";
const SPACE = "00000000-0000-4000-8000-000000000011";
type Props = { key: string; issuer: string; subject: string };
type Exports = { FakeDiscoveryAccount(options: { props: Props }): Fetcher<FakeDiscoveryAccount> };
type Account = { vendorId: string; who: "self" | "other"; key?: string; expired?: boolean };
/** The browser session's sign-in: the person's own (default), another person's, or none. */
type SignIn = "self" | "other" | "none";

afterEach(async () => { vi.restoreAllMocks(); await reset(); });

/** A person's Workshop account and one workspace in SPACE, with `accounts` connected to it. */
async function fixture(accounts: Account[], signIn: SignIn = "self") {
  const ctx = createExecutionContext();
  const viewer = { issuer: ISSUER, subject: crypto.randomUUID() };
  const name = subjectAccountName(viewer);
  const user = ctx.exports.UserDurableObject.getByName(name);
  const keys: string[] = [];
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const token = secret.toBase64();
  const signInKey = crypto.randomUUID();
  const tokenId = await hashSecret(secret);
  await runInDurableObject(user, (instance, state) => {
    const storage = makeUserStorage(state.storage);
    storage.created.put(true);
    storage.profile.put({ type: "user", id: name, name: "Ada" });
    const exports = (instance as unknown as { ctx: { exports: Exports } }).ctx.exports;
    // The session the browser holds: backed by an InferLab sign-in, as FAC-300 keeps one.
    storage.sessions.put({ tokenId, created: new Date(), expiresAt: new Date(Date.now() + 3_600_000),
      ...(signIn === "none" ? {} : { backing: { id: "backing", vendorId: "inferlab", checkedAt: new Date() } }) });
    if (signIn !== "none") {
      storage.signInBackings.put({ id: "backing", vendorId: "inferlab",
        account: exports.FakeDiscoveryAccount({ props: { key: signInKey, issuer: ISSUER,
          subject: signIn === "self" ? viewer.subject : crypto.randomUUID() } }) as never });
    }
    accounts.forEach((account, id) => {
      const key = account.key ?? crypto.randomUUID();
      keys.push(key);
      storage.connectedAccounts.put({
        id, vendorId: account.vendorId, description: { displayName: key, uniqueName: key },
        account: exports.FakeDiscoveryAccount({ props: { key, issuer: ISSUER,
          subject: account.who === "self" ? viewer.subject : crypto.randomUUID() } }) as never,
        ...(account.expired ? { credentialsExpired: true } : {}),
      });
    });
    storage.nextAccountId.put(accounts.length);
  });
  const workspace = ctx.exports.OverseerDurableObject.getByName(crypto.randomUUID());
  await runInDurableObject(workspace, (_, state) => {
    const storage = makeOverseerStorage(state.storage);
    storage.version.put(OVERSEER_STORAGE_VERSION);
    storage.ownerId.put(user.id.toString());
  });
  // The native source authority's own checks are covered by discovery-authority.test.ts.
  vi.spyOn(OverseerDurableObject.prototype, "getDiscoveryEditorSpace")
    .mockResolvedValue({ spaceId: SPACE, version: 1, sourceInstance: "test-os" });
  const edit = () => runInDurableObject(user, async (instance: UserDurableObject) => {
    // Session expiry and liveness checks are covered by session-sign-in.test.ts.
    vi.spyOn(instance, "authenticate").mockResolvedValue();
    return instance.discoveryEditor(token, workspace.id.toString(), 1, { kind: "load" })
      .then(value => ({ value }), (error: Error) => ({ error: error.message }));
  });
  const callsOf = (key: string) => runInDurableObject(user, (instance: UserDurableObject) =>
    (instance as unknown as { ctx: { exports: Exports } }).ctx.exports
      .FakeDiscoveryAccount({ props: { key, issuer: ISSUER, subject: "" } }).calls());
  return { viewer, workspaceId: workspace.id.toString(), keys, signInKey, edit, callsOf };
}

describe("the discovery editor's connection", () => {
  it("uses the person's own operations connection, never a sign-in account with the same subject", async () => {
    const f = await fixture([
      { vendorId: "inferlab", who: "self" },
      { vendorId: "inferlabops", who: "other" },
      { vendorId: "inferlabops", who: "self" },
    ]);
    expect(await f.edit()).toEqual({ value: { spaceId: SPACE, environment: "test", branch: null, entry: null, results: [] } });
    expect(await f.callsOf(f.keys[0]!)).toEqual([]);
    expect(await f.callsOf(f.keys[1]!)).toEqual([]);
    expect(await f.callsOf(f.keys[2]!)).toEqual([[
      { issuer: ISSUER, subject: f.viewer.subject }, SPACE, `${f.workspaceId}.1`, "test-os", { kind: "load" },
    ]]);
    expect(await f.callsOf(f.signInKey)).toEqual([]);
  });

  it("needs the browser session to be the person's own InferLab sign-in, connection or not", async () => {
    for (const signIn of ["none", "other"] as const) {
      const f = await fixture([{ vendorId: "inferlabops", who: "self" }], signIn);
      expect((await f.edit()).error).toMatch(signIn === "none" ? /Sign in with InferLab/ : /sign-in identity changed/);
      expect(await f.callsOf(f.keys[0]!)).toEqual([]);
    }
  });

  it("refuses without one: a sign-in alone grants nothing", async () => {
    const f = await fixture([{ vendorId: "inferlab", who: "self" }]);
    expect((await f.edit()).error).toMatch(/Connect InferLab operations/);
    expect(await f.callsOf(f.keys[0]!)).toEqual([]);
  });

  it("refuses another person's connection and one whose credentials have expired", async () => {
    const f = await fixture([
      { vendorId: "inferlabops", who: "other" },
      { vendorId: "inferlabops", who: "self", expired: true },
    ]);
    expect((await f.edit()).error).toMatch(/Connect InferLab operations/);
    expect(await f.callsOf(f.keys[0]!)).toEqual([]);
    expect(await f.callsOf(f.keys[1]!)).toEqual([]);
  });

  it("refuses to guess between two of the person's connections", async () => {
    const f = await fixture([{ vendorId: "inferlabops", who: "self" }, { vendorId: "inferlabops", who: "self" }]);
    expect((await f.edit()).error).toMatch(/More than one InferLab operations connection/);
  });
});
