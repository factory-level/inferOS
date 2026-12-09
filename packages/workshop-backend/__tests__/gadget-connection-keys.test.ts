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
  type AiChatAuthorInfo, type PublicApi,
} from "@gadgets/workshop-shared/api";
import server from "../src/server.js";
import {
  ACTION_REPLAY_PAGE_SIZE, CONNECTION_KEY_PRUNE_MAX_PINGS, GADGET_ACTION_SCAN_CHUNKS,
} from "../src/overseer.js";
import type { LoginConnectCallbackImpl, PendingLogin } from "../src/auth/login-flow.js";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { SIGN_IN_CHECK_INTERVAL_MS } from "../src/user.js";
import type { Collection, Singleton } from "@gadgets/typed-storage";
import type {
  ActionRecord, CollaboratorRecord, GadgetConnectionKeyRecord, GadgetRecord,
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
  impl: {
    storage: {
      gadgetConnectionKeys: {
        list(): Iterable<GadgetConnectionKeyRecord>; put(record: GadgetConnectionKeyRecord): void;
      };
      gadgets: { get(id: number): GadgetRecord | undefined; put(record: GadgetRecord): void };
      actions: Collection<ActionRecord, number>;
      nextActionId: Singleton<number>;
      collaborators: { get(profileId: string): CollaboratorRecord | undefined; delete(profileId: string): void };
    };
    createConnectionKey(gadgetId: number, label: string, createdBy: AiChatAuthorInfo,
                        creatorUserId: string): Promise<unknown>;
    connectionKeySessionCount(hash: string): number;
    readonly connectionKeyPrunePings: number;
    pruneConnectionKeySessionsNow(): Promise<void>;
  };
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


/**
 * Removes a collaborator through the owner's own connection. Removal restarts the workspace to end
 * the sessions of whoever lost access, about 100ms after the change is saved (scheduleAccessRestart,
 * which predates connection keys). That delay only gives the reply a head start: on a loaded runner
 * the restart can still reach the owner first (as observer-exclusion.test.ts allows). So: a reply
 * that arrives must name the person removed; the restart's own error is the one failure accepted,
 * and each caller then checks the saved result itself.
 */
async function removeRacingRestart(
  workspace: { removeCollaborator(profileId: string, keepUsers: string[]): Promise<{ profile: { id: string } }[]> },
  profileId: string,
): Promise<void> {
  let affected: { profile: { id: string } }[];
  try {
    affected = await workspace.removeCollaborator(profileId, []);
  } catch (error) {
    if (error instanceof Error && error.message === "Gadget restarted to revoke access for a removed collaborator.") return;
    throw error;
  }
  expect(affected.map(a => a.profile.id)).toContain(profileId);
}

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

  it("lists and decides only its own gadget's actions, never another gadget's on a shared gatekeeper", async () => {
    const { workspaceId, workspace, gadget, key } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    using other = await workspace.createGadget("Other");
    const otherId = await other.getId();
    // Both gadgets bind gatekeeper 901; this one also proposes binding 903 in a chat.
    // 1: this gadget's, through 901. 2: the other gadget's, through 901. 3: this gadget's, through
    // the proposed 903. 4: this gadget's creation, through 901. 5: an agent's, through 901.
    await inWorkspace(workspaceId, ({ impl }) => {
      const mine = impl.storage.gadgets.get(gadgetId)!;
      impl.storage.gadgets.put({ ...mine, bindings: {
        PROJECT: { target: 901 }, PROPOSED: { target: 903, pending: { chatId: 1 } } as never,
      } });
      const theirs = impl.storage.gadgets.get(otherId)!;
      impl.storage.gadgets.put({ ...theirs, bindings: { PROJECT: { target: 901 } } });
      const raise = (id: number, gatekeeperId: number, caller: object, extra: object = {}) => {
        putAction(impl.storage, id, { gatekeeperId });
        impl.storage.actions.put({ ...impl.storage.actions.get(id)!, caller, ...extra } as never);
      };
      raise(1, 901, { from: "gadget", gadgetId });
      raise(2, 901, { from: "gadget", gadgetId: otherId });
      raise(3, 903, { from: "gadget", gadgetId });
      raise(4, 901, { from: "gadget", gadgetId }, { action: "create" });
      raise(5, 901, { from: "agent", chatId: 1 });
    });

    using api = await connect();
    using connection = await api.connectGadget(key);
    const page = await connection.listActions({ filter: "pending" });
    expect(page.entries.map(entry => entry.id).toSorted()).toEqual([1, 4]);
    expect(page.nextBeforeId).toBeUndefined();
    for (const id of [2, 3, 5]) {
      await expect(connection.approveAction(id)).rejects.toThrow(`No such action: ${id}`);
      await expect(connection.rejectAction(id)).rejects.toThrow(`No such action: ${id}`);
    }
    // A creation needs the approver's own account choice, so the key can't approve one.
    await expect(connection.approveAction(4)).rejects.toThrow(/No such action: 4/);
    const states = await inWorkspace(workspaceId, ({ impl }) =>
      [2, 3, 4, 5].map(id => impl.storage.actions.get(id)!.state));
    expect(states).toEqual(["pending", "pending", "pending", "pending"]);
  });

  it("pages over its own gadget's actions only", async () => {
    const { workspaceId, workspace, gadget, key } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    using other = await workspace.createGadget("Other");
    const otherId = await other.getId();
    // 60 of this gadget's actions, each after 10 of the other gadget's, on a shared gatekeeper.
    const mine: number[] = [];
    await inWorkspace(workspaceId, ({ impl }) => {
      for (const id of [gadgetId, otherId]) {
        const record = impl.storage.gadgets.get(id)!;
        impl.storage.gadgets.put({ ...record, bindings: { PROJECT: { target: 901 } } });
      }
      for (let id = 1; id <= 660; id++) {
        const own = id % 11 === 0;
        if (own) mine.push(id);
        putAction(impl.storage, id, { gatekeeperId: 901 });
        impl.storage.actions.put({ ...impl.storage.actions.get(id)!,
          caller: { from: "gadget", gadgetId: own ? gadgetId : otherId } } as never);
      }
    });

    using api = await connect();
    using connection = await api.connectGadget(key);
    const first = await connection.listActions();
    expect(first.entries.map(entry => entry.id)).toEqual(mine.toReversed().slice(0, 50));
    expect(first.nextBeforeId).toBe(mine.toReversed()[49]);
    const second = await connection.listActions({ beforeId: first.nextBeforeId });
    expect(second.entries.map(entry => entry.id)).toEqual(mine.toReversed().slice(50));
    expect(second.nextBeforeId).toBeUndefined();
  }, 30000);

  it("reads a bounded amount of history per call, however sparse its gadget's actions", async () => {
    const { workspaceId, workspace, gadget, key } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    using other = await workspace.createGadget("Other");
    const otherId = await other.getId();
    // This gadget's one action is the oldest of 5000; the rest are the other gadget's.
    await inWorkspace(workspaceId, ({ impl }) => {
      for (const id of [gadgetId, otherId]) {
        const record = impl.storage.gadgets.get(id)!;
        impl.storage.gadgets.put({ ...record, bindings: { PROJECT: { target: 901 } } });
      }
      for (let id = 1; id <= 5000; id++) {
        putAction(impl.storage, id, { gatekeeperId: 901 });
        impl.storage.actions.put({ ...impl.storage.actions.get(id)!,
          caller: { from: "gadget", gadgetId: id === 1 ? gadgetId : otherId } } as never);
      }
    });

    using api = await connect();
    using connection = await api.connectGadget(key);
    // Each call reads at most GADGET_ACTION_SCAN_CHUNKS chunks, then hands back where it stopped.
    const calls: { entries: number[], nextBeforeId?: number }[] = [];
    let beforeId: number | undefined;
    do {
      const page = await connection.listActions(beforeId === undefined ? undefined : { beforeId });
      calls.push({ entries: page.entries.map(entry => entry.id), nextBeforeId: page.nextBeforeId });
      beforeId = page.nextBeforeId;
    } while (beforeId !== undefined && calls.length < 10);
    const perCall = GADGET_ACTION_SCAN_CHUNKS * ACTION_REPLAY_PAGE_SIZE;
    expect(calls.length).toBe(Math.ceil(5000 / perCall));
    expect(calls[0]).toEqual({ entries: [], nextBeforeId: 5001 - perCall });
    expect(calls.flatMap(call => call.entries)).toEqual([1]);
  }, 30000);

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

/** How a call fails once the workspace has ended the API session a key was opened on. */
const sessionEnded = /Peer closed WebSocket/;

describe("ending a key", () => {
  it("revoking it refuses new connections and ends open ones at their next call", async () => {
    const { gadget, key, info } = await ownerWithKey();
    using api = await connect();
    using connection = await api.connectGadget(key);
    expect(await connection.listBindings()).toEqual([]);

    await gadget.revokeConnectionKey(info.id);

    // Revoking ends the whole session the connection was opened on, so its calls fail.
    const refusal = await connection.listBindings().then(() => null, (error: Error) => error);
    expect(refusal?.message).toMatch(sessionEnded);
    expect(await tryKey(key)).toBe(invalid);
    expect(await gadget.listConnectionKeys()).toEqual([]);
    // Revoking again does nothing.
    await gadget.revokeConnectionKey(info.id);
  });

  it("revoking it ends the session it was opened on, and every capability handed out there", async () => {
    const { gadget, key, info } = await ownerWithKey();
    using api = await connect();
    const connection = await api.connectGadget(key);
    using bridge = await connection.connectToGadget();
    const before = await (bridge as any).noSuchMethod().then(() => null, (error: Error) => error.message);
    // The connection is let go; the bridge it handed out is kept, and still reaches the gadget.
    connection[Symbol.dispose]();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await (bridge as any).noSuchMethod().then(() => null, (error: Error) => error.message))
      .toBe(before);

    await gadget.revokeConnectionKey(info.id);

    // The retained server-side stub never reaches the gadget again: the session itself is gone.
    await expect.poll(() => (bridge as any).noSuchMethod().then(() => null, (error: Error) => error.message))
      .not.toBe(before);
    const after = await (bridge as any).noSuchMethod().then(() => null, (error: Error) => error.message);
    expect(after).toMatch(sessionEnded);
  });

  it("its expiry ends a session left open", async () => {
    const { workspaceId, key } = await ownerWithKey();
    await inWorkspace(workspaceId, ({ impl }) => {
      for (const record of Array.from(impl.storage.gadgetConnectionKeys.list())) {
        impl.storage.gadgetConnectionKeys.put({ ...record, expiresAt: new Date(Date.now() + 1500) });
      }
    });
    using api = await connect();
    const connection = await api.connectGadget(key);
    using bridge = await connection.connectToGadget();
    expect(await connection.listBindings()).toEqual([]);
    connection[Symbol.dispose]();  // only the bridge is kept

    await expect.poll(() => (bridge as any).noSuchMethod().then(() => "", (error: Error) => error.message),
      { timeout: 5000 }).toMatch(sessionEnded);
    expect(await tryKey(key)).toBe(invalid);
  });

  it("forgets a session once it has closed", async () => {
    const { workspaceId, key } = await ownerWithKey();
    const hash = await inWorkspace(workspaceId, ({ impl }) => [...impl.storage.gadgetConnectionKeys.list()][0]!.hash);
    const count = () => inWorkspace(workspaceId, ({ impl }) => impl.connectionKeySessionCount(hash));
    {
      using api = await connect();
      using _connection = await api.connectGadget(key);
      expect(await count()).toBe(1);
    }
    // The next session's registration checks the others, and the closed one is gone.
    using api = await connect();
    using _connection = await api.connectGadget(key);
    await expect.poll(count).toBe(1);
  });

  it("checks sessions a bounded number of times, however many admissions come at once", async () => {
    const { workspaceId, key } = await ownerWithKey();
    const hash = await inWorkspace(workspaceId, ({ impl }) => [...impl.storage.gadgetConnectionKeys.list()][0]!.hash);
    using api = await connect();
    const connections = await Promise.all(Array.from({ length: 50 }, () => api.connectGadget(key)));
    try {
      const tracked = await inWorkspace(workspaceId, ({ impl }) => impl.connectionKeySessionCount(hash));
      const pings = await inWorkspace(workspaceId, ({ impl }) => impl.connectionKeyPrunePings);
      expect(tracked).toBe(50);
      // One run at most in the interval, of at most CONNECTION_KEY_PRUNE_MAX_PINGS pings: not one
      // ping per tracked session for every admission (about 50 * 49 / 2).
      expect(pings).toBeLessThanOrEqual(CONNECTION_KEY_PRUNE_MAX_PINGS);
    } finally {
      for (const connection of connections) connection[Symbol.dispose]();
    }
  });

  it("reaches every session in turn, so closed ones behind many live ones are forgotten", async () => {
    const { workspaceId, key } = await ownerWithKey();
    const hash = await inWorkspace(workspaceId, ({ impl }) => [...impl.storage.gadgetConnectionKeys.list()][0]!.hash);
    const count = () => inWorkspace(workspaceId, ({ impl }) => impl.connectionKeySessionCount(hash));
    // 40 sessions stay open, more than one pass checks (CONNECTION_KEY_PRUNE_MAX_PINGS)...
    using api = await connect();
    const live = await Promise.all(Array.from({ length: 40 }, () => api.connectGadget(key)));
    // ...and 10 later ones close.
    for (let i = 0; i < 10; i++) {
      using churned = await connect();
      using _connection = await churned.connectGadget(key);
    }
    expect(await count()).toBe(50);
    try {
      // Each pass checks the sessions checked longest ago; the 40 open ones alone would fill every
      // pass if checked sessions didn't move to the back.
      await expect.poll(async () => {
        await inWorkspace(workspaceId, ({ impl }) => impl.pruneConnectionKeySessionsNow());
        return count();
      }, { timeout: 10000, interval: 50 }).toBe(40);
    } finally {
      for (const connection of live) connection[Symbol.dispose]();
    }
  }, 30000);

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

  it("revokes a key whose creator can no longer build in the workspace, for good", async () => {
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

    // Removing them revokes their key in the same step: it is gone before anyone presents it.
    await removeRacingRestart(workspace, profileId);
    await expect.poll(() => inWorkspace(workspaceId, ({ impl }) =>
      [...impl.storage.gadgetConnectionKeys.list()].filter(record => record.createdBy.id === profileId).length),
    { timeout: 5000 }).toBe(0);

    // Restoring their "build" access, without the key presented in between, doesn't bring it back.
    // The removal's restart closed the owner's connection too, so the owner opens the workspace again.
    using ownerApi = await connect();
    using ownerUser = await ownerApi.authenticate(owner.token);
    using reopened = await ownerUser.openWorkspace(workspaceId);
    expect(await reopened.addCollaborator(userName(builder.token), "workspace")).not.toBeNull();
    await expect.poll(() => tryKey(key), { timeout: 5000 }).toBe(invalid);
  }, 15000);

  it("a key whose creator is found without build access at connect is revoked, not suspended", async () => {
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
    // Their grant disappears without a sharing call naming them; only the connect finds out.
    await inWorkspace(workspaceId, ({ impl }) => impl.storage.collaborators.delete(profileId));

    expect(await tryKey(key)).toBe(forbidden);
    expect(await inWorkspace(workspaceId, ({ impl }) => [...impl.storage.gadgetConnectionKeys.list()]
      .filter(record => record.createdBy.id === profileId).length)).toBe(0);
    using ownerApi = await connect();
    using ownerUser = await ownerApi.authenticate(owner.token);
    using reopened = await ownerUser.openWorkspace(workspaceId);
    expect(await reopened.addCollaborator(userName(builder.token), "workspace")).not.toBeNull();
    await expect.poll(() => tryKey(key), { timeout: 5000 }).toBe(invalid);
  });

  it("a mint in flight when its creator loses build access puts no key", async () => {
    const { workspace, workspaceId, gadget } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    const builder = await signIn();
    expect(await workspace.addCollaborator(userName(builder.token), "workspace")).not.toBeNull();
    using api = await connect();
    using user = await api.authenticate(builder.token);
    const profileId = (await user.whoami()).id;
    using shared = await user.openWorkspace(workspaceId);

    const outcome = await inWorkspace(workspaceId, async ({ impl }) => {
      const before = [...impl.storage.gadgetConnectionKeys.list()].length;
      const profile = impl.storage.collaborators.get(profileId)!.profile;
      // The mint starts, and while it waits the creator's grant goes.
      const mint = impl.createConnectionKey(gadgetId, "Racing", profile, "builder-user-do");
      impl.storage.collaborators.delete(profileId);
      const result = await mint.then(() => "minted", (error: Error) => error.message);
      return { result, added: [...impl.storage.gadgetConnectionKeys.list()].length - before };
    });
    expect(outcome.result).not.toBe("minted");
    expect(outcome.added).toBe(0);
    void shared;
  });

  it("a key lost through the permission graph stays revoked when the access comes back", async () => {
    const { owner, workspace, workspaceId, gadget } = await ownerWithKey();
    const gadgetId = await gadget.getId();
    // Alice is the owner's collaborator; Bob is Alice's, so Bob's access runs through Alice.
    const alice = await signIn();
    const bob = await signIn();
    expect(await workspace.addCollaborator(userName(alice.token), "workspace")).not.toBeNull();
    using aliceApi = await connect();
    using aliceUser = await aliceApi.authenticate(alice.token);
    const aliceId = (await aliceUser.whoami()).id;
    using aliceWorkspace = await aliceUser.openWorkspace(workspaceId);
    expect(await aliceWorkspace.addCollaborator(userName(bob.token), "workspace")).not.toBeNull();
    using bobApi = await connect();
    using bobUser = await bobApi.authenticate(bob.token);
    const bobId = (await bobUser.whoami()).id;
    using bobWorkspace = await bobUser.openWorkspace(workspaceId);
    using bobGadget = await bobWorkspace.getGadget(gadgetId);
    const { key } = await bobGadget.createConnectionKey("Bob's Work");
    expect(await tryKey(key)).toBe("connected");

    // Removing Alice takes Bob's access with her, and his key with it.
    await removeRacingRestart(workspace, aliceId);
    await expect.poll(() => inWorkspace(workspaceId, ({ impl }) =>
      [...impl.storage.gadgetConnectionKeys.list()].filter(record => record.createdBy.id === bobId).length),
    { timeout: 5000 }).toBe(0);

    // Bob's access comes back, directly from the owner; his key doesn't.
    using ownerApi = await connect();
    using ownerUser = await ownerApi.authenticate(owner.token);
    using reopened = await ownerUser.openWorkspace(workspaceId);
    expect(await reopened.addCollaborator(userName(bob.token), "workspace")).not.toBeNull();
    await expect.poll(() => tryKey(key), { timeout: 5000 }).toBe(invalid);
  }, 15000);

  it("allows no more than the per-gadget limit, even when minted at once", async () => {
    const { gadget } = await ownerWithKey();
    for (let i = 1; i < MAX_CONNECTION_KEYS_PER_GADGET - 1; i++) await gadget.createConnectionKey(`Key ${i}`);
    const results = await Promise.allSettled([
      gadget.createConnectionKey("Racer A"), gadget.createConnectionKey("Racer B"),
    ]);
    expect(results.map(result => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(await gadget.listConnectionKeys()).toHaveLength(MAX_CONNECTION_KEYS_PER_GADGET);
  });
});
