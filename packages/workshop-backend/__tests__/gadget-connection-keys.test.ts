// Gadget connection keys (FAC-435): a key a collaborator who can build makes for one gadget lets a
// program outside the Workshop reach that gadget, as them, with no session. So signing out, and the
// end of the sign-in behind a session, leave it working; revoking it, its expiry, the gadget going
// and the creator losing access end it, each with a typed refusal. Through the real API Worker,
// user DO and workspace DO, with a sign-in account that stands in for the InferLab gatekeeper's.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import {
  CONNECTION_KEY_ERROR_CODES, MAX_CONNECTION_KEYS_PER_GADGET, getConnectionKeyErrorCode,
  type PublicApi,
} from "@gadgets/workshop-shared/api";
import server from "../src/server.js";
import type { LoginConnectCallbackImpl, PendingLogin } from "../src/auth/login-flow.js";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { SIGN_IN_CHECK_INTERVAL_MS } from "../src/user.js";
import type { Collection, Singleton } from "@gadgets/typed-storage";
import type {
  ActionRecord, GadgetConnectionKeyRecord, GadgetRecord,
} from "../src/storage-schema/overseer-storage.js";
import { putAction } from "./fixtures.js";
import type { LoginSessionRecord } from "../src/storage-schema/user-storage.js";
import type { FakeKeptSignInAccount } from "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_PENDING_LOGIN: DurableObjectNamespace<PendingLogin>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type AccountProps = { key: string; issuer: string; subject: string; email: string };
type Exports = {
  FakeKeptSignInAccount(options: { props: AccountProps }): Fetcher<FakeKeptSignInAccount>;
  TestSubjectLoginCallback(options: {
    props: { pendingId: string; vendorId: string; subject?: boolean; keeps?: boolean };
  }): Fetcher<LoginConnectCallbackImpl>;
};
type UserInternals = {
  ctx: DurableObjectState & { exports: Exports };
  storage: { sessions: { list(): Iterable<LoginSessionRecord>; put(record: LoginSessionRecord): void } };
};
type OverseerInternals = {
  impl: { storage: {
    gadgetConnectionKeys: {
      list(): Iterable<GadgetConnectionKeyRecord>; put(record: GadgetConnectionKeyRecord): void;
    };
    gadgets: { get(id: number): GadgetRecord | undefined; put(record: GadgetRecord): void };
    actions: Collection<ActionRecord, number>;
    nextActionId: Singleton<number>;
  } };
};

// The issuer TestSubjectLoginCallback trusts for the vendor `inferlab`.
const ISSUER = "http://localhost:23380";
const fresh = () => crypto.randomUUID().slice(0, 8);

/** Signs a new person in, keeping the provider sign-in. Returns their token and sign-in account key. */
async function signIn(): Promise<{ token: string; key: string }> {
  const subject = fresh();
  const key = fresh();
  const pending = env.TEST_PENDING_LOGIN.getByName(`connection-key-login-${fresh()}`);
  await pending.begin();
  let ticket = "";
  await runInDurableObject(env.TEST_USER.getByName(`host-${fresh()}`), async (instance: UserDurableObject) => {
    const exports = (instance as unknown as UserInternals).ctx.exports;
    const callback = exports.TestSubjectLoginCallback({
      props: { pendingId: pending.id.toString(), vendorId: "inferlab", subject: true, keeps: true },
    });
    const account = exports.FakeKeptSignInAccount({
      props: { key, issuer: ISSUER, subject, email: `ada-${subject}@example.test` },
    });
    ({ ticket } = await callback.complete(account as never));
  });
  await pending.confirm(ticket);
  return { token: (await pending.receive())!, key };
}

const userName = (token: string) => token.slice(0, token.lastIndexOf(":"));

/** Runs `body` inside the user DO `name`. */
const inUser = <R>(name: string, body: (internals: UserInternals) => R | Promise<R>) =>
  runInDurableObject(env.TEST_USER.getByName(name),
    async (instance: UserDurableObject) => body(instance as unknown as UserInternals));

/** Runs `body` inside the workspace DO `id`. */
const inWorkspace = <R>(id: string, body: (internals: OverseerInternals) => R | Promise<R>) =>
  runInDurableObject(env.TEST_OVERSEER.get(env.TEST_OVERSEER.idFromString(id)),
    async (instance: OverseerDurableObject) => body(instance as unknown as OverseerInternals));

/** Sets what a sign-in account answers when asked whether its sign-in is live. */
const answer = (key: string, value: "live" | "ended") => inUser(`host-${fresh()}`, ({ ctx }) =>
  ctx.exports.FakeKeptSignInAccount({ props: { key, issuer: ISSUER, subject: "", email: "" } })
    .setAnswer(value));

/**
 * A WebSocket API session with the Worker. The first /api request installs the bundled blueprints,
 * which needs storage these tests lack, so AdminSettings reports it done.
 */
async function connect(): Promise<RpcStub<PublicApi>> {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "exports", { value: Object.create(ctx.exports, {
    AdminSettings: { value: { getByName: () => ({ ensureBundledBlueprintsInstalled: async () => true }) } },
  }) });
  const response = await server.fetch(new Request("https://workshop.example/api", {
    headers: { Upgrade: "websocket" },
  }), env as never, ctx);
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new TypeError("Expected a WebSocket response.");
  socket.accept();
  return newWebSocketRpcSession<PublicApi>(socket);
}

/** An owner signed in with a workspace holding one gadget, and a connection key for it. */
async function ownerWithKey() {
  const owner = await signIn();
  const api = await connect();
  const user = await api.authenticate(owner.token);
  const workspace = await user.newWorkspace();
  const workspaceId = (await workspace.getMetadata()).id;
  const gadget = await workspace.createGadget("Work Sites");
  const { key, info } = await gadget.createConnectionKey("InferOps Work");
  return { owner, api, user, workspace, workspaceId, gadget, key, info };
}

/** "connected" once a fresh connection reaches the gadget with `key`, or the refusal's code. */
async function tryKey(key: string): Promise<string | undefined> {
  using api = await connect();
  return await api.connectGadget(key).listBindings()
    .then(() => "connected", (error: unknown) => getConnectionKeyErrorCode(error) ?? String(error));
}

const { invalid, forbidden } = CONNECTION_KEY_ERROR_CODES;

describe("making a connection key", () => {
  it("returns the key once and keeps only a hash of its secret", async () => {
    const { workspaceId, gadget, key, info } = await ownerWithKey();

    const [id, secret] = key.split(":");
    expect(id).toBe(workspaceId);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(info).toMatchObject({ label: "InferOps Work" });
    expect(info.expiresAt.getTime() - info.createdAt.getTime()).toBe(30 * 24 * 60 * 60 * 1000);

    const stored = await inWorkspace(workspaceId, ({ impl }) => [...impl.storage.gadgetConnectionKeys.list()]);
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(secret);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.fromHex(secret!))).toHex();
    expect(stored[0]!.hash).toBe(digest);

    // Listing shows who made it, never the secret or its hash.
    const listed = await gadget.listConnectionKeys();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: info.id, label: "InferOps Work" });
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain(digest);
    expect(Object.keys(listed[0]!).toSorted()).toEqual(["createdAt", "createdBy", "expiresAt", "id", "label"]);
  });

  it("refuses a label that is empty or too long, and more than the per-gadget limit", async () => {
    const { gadget } = await ownerWithKey();
    await expect(gadget.createConnectionKey("  ")).rejects.toThrow(/1 to 100 characters/);
    await expect(gadget.createConnectionKey("x".repeat(101))).rejects.toThrow(/1 to 100 characters/);
    for (let i = 1; i < MAX_CONNECTION_KEYS_PER_GADGET; i++) await gadget.createConnectionKey(`key ${i}`);
    await expect(gadget.createConnectionKey("one too many")).rejects.toThrow(/Revoke one first/);
  });

  it("is refused to a collaborator who may only use the gadget", async () => {
    const { workspace, workspaceId, gadget } = await ownerWithKey();
    const guest = await signIn();
    expect(await workspace.addCollaborator(userName(guest.token), { gadgetId: await gadget.getId() }))
      .not.toBeNull();

    using api = await connect();
    using user = await api.authenticate(guest.token);
    using shared = await user.openWorkspace(workspaceId);
    using usable = await shared.getGadget(await gadget.getId());
    await expect(usable.createConnectionKey("mine")).rejects.toThrow();
    await expect(usable.listConnectionKeys()).rejects.toThrow();
  });
});

describe("connecting with a key", () => {
  it("reaches the key's gadget and nothing else", async () => {
    const { user, workspaceId, gadget, key, info } = await ownerWithKey();
    using api = await connect();
    using connection = await api.connectGadget(key);

    const metadata = await connection.getMetadata();
    expect(metadata).toMatchObject({ workspaceId, gadgetId: await gadget.getId(), keyId: info.id });
    expect(metadata.connectedAs.id).toBe((await user.whoami()).id);

    expect(await connection.listBindings()).toEqual([]);
    expect((await connection.listActions()).entries).toEqual([]);
    // An action outside the gadget's bindings answers as one that doesn't exist.
    await expect(connection.approveAction(1)).rejects.toThrow(/No such action/);
    await expect(connection.rejectAction(1)).rejects.toThrow(/No such action/);
    // The connection is not a workspace or an account.
    const untyped = connection as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await expect(untyped.getGadget!(0)).rejects.toThrow();
    await expect(untyped.listCollaborators!()).rejects.toThrow();
    await expect(untyped.whoami!()).rejects.toThrow();

    // The same secret names nothing in another workspace, and a malformed key names nothing at all.
    const other = await ownerWithKey();
    expect(await tryKey(`${other.workspaceId}:${key.split(":")[1]}`)).toBe(invalid);
    expect(await tryKey(`${workspaceId}:${"0".repeat(64)}`)).toBe(invalid);
    expect(await tryKey("not a key")).toBe(invalid);
    expect(await tryKey(`${workspaceId}:${key.split(":")[1]}:extra`)).toBe(invalid);
  });

  it("lists and decides only the actions of gatekeepers its gadget binds, never a creation", async () => {
    const { workspaceId, gadget, key } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    // Action 1 is of a gatekeeper the gadget binds, action 2 of one it doesn't, action 3 of one only
    // a chat proposes binding.
    await inWorkspace(workspaceId, ({ impl }) => {
      const record = impl.storage.gadgets.get(gadgetId)!;
      impl.storage.gadgets.put({ ...record, bindings: {
        PROJECT: { target: 901 }, PROPOSED: { target: 903, pending: { chatId: 1 } } as never,
      } });
      putAction(impl.storage, 1, { gatekeeperId: 901 });
      putAction(impl.storage, 2, { gatekeeperId: 902 });
      putAction(impl.storage, 3, { gatekeeperId: 903 });
      putAction(impl.storage, 4, { gatekeeperId: 901 });
      impl.storage.actions.put({ ...impl.storage.actions.get(4)!, action: "create" } as never);
    });

    using api = await connect();
    using connection = await api.connectGadget(key);
    expect((await connection.listActions({ filter: "pending" })).entries.map(entry => entry.id).toSorted()).toEqual([1, 4]);
    await expect(connection.approveAction(2)).rejects.toThrow(/No such action: 2/);
    await expect(connection.rejectAction(3)).rejects.toThrow(/No such action: 3/);
    // A creation needs the approver's own account choice, so the key can't approve one.
    await expect(connection.approveAction(4)).rejects.toThrow(/No such action: 4/);
    const states = await inWorkspace(workspaceId, ({ impl }) =>
      [2, 3, 4].map(id => impl.storage.actions.get(id)!.state));
    expect(states).toEqual(["pending", "pending", "pending"]);
  });

  it("records when the key was last used", async () => {
    const { gadget, key } = await ownerWithKey();
    expect((await gadget.listConnectionKeys())[0]!.lastUsedAt).toBeUndefined();
    expect(await tryKey(key)).toBe("connected");
    expect((await gadget.listConnectionKeys())[0]!.lastUsedAt).toBeInstanceOf(Date);
  });
});

describe("a key and the sign-in of the person who made it", () => {
  it("keeps working after they sign out", async () => {
    const { owner, user, key } = await ownerWithKey();
    await user.signOut();

    using api = await connect();
    await expect(api.authenticate(owner.token).then(u => u.whoami())).rejects.toThrow(/invalid session token/);
    expect(await tryKey(key)).toBe("connected");
  });

  it("keeps working after the sign-in behind their session ends", async () => {
    const { owner, key } = await ownerWithKey();
    await answer(owner.key, "ended");
    await inUser(userName(owner.token), ({ storage }) => {
      for (const session of Array.from(storage.sessions.list())) {
        if (session.backing) {
          storage.sessions.put({ ...session, backing: {
            ...session.backing, checkedAt: new Date(Date.now() - SIGN_IN_CHECK_INTERVAL_MS - 1000),
          } });
        }
      }
    });

    using api = await connect();
    await expect(api.authenticate(owner.token).then(u => u.whoami())).rejects.toThrow(/invalid session token/);
    expect(await tryKey(key)).toBe("connected");
  });
});

describe("ending a key", () => {
  it("revoking it refuses new connections and ends open ones at their next call", async () => {
    const { gadget, key, info } = await ownerWithKey();
    using api = await connect();
    using connection = await api.connectGadget(key);
    expect(await connection.listBindings()).toEqual([]);

    await gadget.revokeConnectionKey(info.id);

    const refusal = await connection.listBindings().then(() => null, (error: unknown) => error);
    expect(getConnectionKeyErrorCode(refusal)).toBe(invalid);
    expect(await tryKey(key)).toBe(invalid);
    expect(await gadget.listConnectionKeys()).toEqual([]);
    // Revoking again does nothing.
    await gadget.revokeConnectionKey(info.id);
  });

  it("a gadget can't revoke another gadget's key", async () => {
    const { workspace, key, info } = await ownerWithKey();
    using other = await workspace.createGadget("Other");
    await other.revokeConnectionKey(info.id);
    expect(await tryKey(key)).toBe("connected");
  });

  it("refuses an expired key", async () => {
    const { workspaceId, gadget, key } = await ownerWithKey();
    await inWorkspace(workspaceId, ({ impl }) => {
      for (const record of Array.from(impl.storage.gadgetConnectionKeys.list())) {
        impl.storage.gadgetConnectionKeys.put({ ...record, expiresAt: new Date(Date.now() - 1000) });
      }
    });
    expect(await tryKey(key)).toBe(invalid);
    expect(await gadget.listConnectionKeys()).toEqual([]);
  });

  it("removing the gadget removes its keys", async () => {
    const { workspaceId, gadget, key } = await ownerWithKey();
    await gadget.remove();
    expect(await tryKey(key)).toBe(invalid);
    expect(await inWorkspace(workspaceId, ({ impl }) => [...impl.storage.gadgetConnectionKeys.list()]))
      .toEqual([]);
  });

  it("refuses a key whose creator can no longer build in the workspace", async () => {
    const { owner, workspace, workspaceId, gadget } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    const builder = await signIn();
    expect(await workspace.addCollaborator(userName(builder.token), "workspace")).not.toBeNull();

    using api = await connect();
    using user = await api.authenticate(builder.token);
    const profileId = (await user.whoami()).id;
    using shared = await user.openWorkspace(workspaceId);
    using theirs = await shared.getGadget(gadgetId);
    const { key } = await theirs.createConnectionKey("Builder's Work");
    expect(await tryKey(key)).toBe("connected");

    // Removal restarts the workspace (see docs/sharing.md); a connect during the restart is refused
    // with the restart's own error, so ask until it has landed.
    await workspace.removeCollaborator(profileId, []);
    await expect.poll(() => tryKey(key), { timeout: 5000 }).toBe(forbidden);

    // Given only use of the gadget, they still can't build, so the key stays refused. The restart
    // closed the owner's connection too, so the owner opens the workspace again.
    using ownerApi = await connect();
    using ownerUser = await ownerApi.authenticate(owner.token);
    using reopened = await ownerUser.openWorkspace(workspaceId);
    expect(await reopened.addCollaborator(userName(builder.token), { gadgetId })).not.toBeNull();
    await expect.poll(() => tryKey(key), { timeout: 5000 }).toBe(forbidden);
  });
});
