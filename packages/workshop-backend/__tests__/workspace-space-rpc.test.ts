// FAC-438 round 2: the Space checks, exercised through the real authenticated API a browser uses
// (`/api`, a WebSocket Cap'n Web session), not by calling the helpers directly. Each create path
// checks the creator's live grant before any workspace exists; `setSpace` is owner-only and
// refused with the reason (no InferLab identity, no InferLab connection, no grant).

import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import type { PublicApi } from "@gadgets/workshop-shared/api";
import type { GatekeeperSubject } from "@gadgets/workshop-shared/gatekeeper";
import { describe, expect, it } from "vitest";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { subjectAccountName } from "../src/account-subject.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import server from "../src/server.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const ORIGIN = "https://workshop.example";
const ISSUER = "http://localhost:8080";
const SPACE = "00000000-0000-4000-8000-00000000c100";
const OTHER_SPACE = "00000000-0000-4000-8000-00000000c200";
const BLUEPRINT = "space-rpc-blueprint";
const NO_CONNECTION = "You have no InferLab connection in this deployment, so your InferLab Space access can't be checked. Connect InferLab first.";

/** The real gatekeeper's `holdsSpace` answers, by `account|space`: granted, or no connection. */
class Spaces {
  grants = new Set<string>();
  unconnected = new Set<string>();
  asked: string[] = [];
  async holdsSpace(who: GatekeeperSubject, spaceId: string): Promise<boolean> {
    let name = subjectAccountName(who);
    this.asked.push(spaceId);
    if (this.unconnected.has(name)) throw new Error(NO_CONNECTION);
    return this.grants.has(`${name}|${spaceId}`);
  }
}

const BLUEPRINTS = {
  get: async (key: string) => key === BLUEPRINT ? JSON.stringify({ metadata: {
    title: "Starter", description: "", author: { type: "user", id: "a", name: "A" },
    created: new Date(0), version: 1, lastUpdated: new Date(0), bindings: {},
  } }) : null,
} as unknown as KVNamespace;

/** An authenticated session on a deployment whose Space authority is `spaces`, as `username`. */
async function session(spaces: Spaces, username: string) {
  let deployment = { ...env, BLUEPRINTS, ATTENTION_AUTHORITY: spaces } as unknown as Cloudflare.Env;
  let ctx = createExecutionContext();
  Object.defineProperty(ctx, "exports", { value: Object.create(ctx.exports, {
    AdminSettings: { value: { getByName: () => ({ ensureBundledBlueprintsInstalled: async () => true }) } },
  }) });
  let response = await server.fetch(new Request(`${ORIGIN}/api`,
      { headers: { Upgrade: "websocket", Origin: ORIGIN } }), deployment, ctx);
  expect(response.status).toBe(101);
  let socket = response.webSocket!;
  socket.accept();
  let api = newWebSocketRpcSession<PublicApi>(socket);
  let secret = await env.TEST_USER.getByName(username).createAccount(username, username, new Uint8Array([1]));
  if (secret === null) throw new Error(`${username} exists already.`);
  return { api, user: api.authenticate(`${username}:${secret}`) as RpcStub<ReturnType<PublicApi["authenticate"]>> };
}

/** Every workspace record `username`'s user DO holds, created fully or not. */
const records = (username: string) => runInDurableObject(env.TEST_USER.getByName(username),
    (_i, ctx) => [...makeUserStorage(ctx.storage).gadgets.list()].map(r => r.spaceId));

const person = () => subjectAccountName({ issuer: ISSUER, subject: crypto.randomUUID() });
const refusal = (promise: Promise<unknown>) =>
  promise.then(() => "(resolved)", (error: unknown) => String((error as Error).message));

describe("creating a workspace in a Space, through the API", () => {
  it("creates a blank workspace in a Space the creator holds, and lists it there", async () => {
    let spaces = new Spaces();
    let name = person();
    spaces.grants.add(`${name}|${SPACE}`);
    let { user } = await session(spaces, name);
    let workspace = await user.newWorkspace({ spaceId: SPACE.toUpperCase() });
    expect((await workspace.getMetadata()).spaceId).toBe(SPACE);
    expect(await records(name)).toEqual([SPACE]);
  });

  it("refuses both create paths without a grant, a connection or an identity, and creates nothing", async () => {
    for (let [label, setup, message] of [
      ["no grant", (_s: Spaces, _n: string) => {}, "You don't have access to that InferLab Space."],
      ["no connection", (s: Spaces, n: string) => { s.unconnected.add(n); }, NO_CONNECTION],
      ["no identity", null, "Your account has no InferLab identity, so it can't put a workspace in a Space."],
    ] as const) {
      let spaces = new Spaces();
      let name = setup ? person() : `plain${crypto.randomUUID().replaceAll("-", "")}`;
      setup?.(spaces, name);
      let { user } = await session(spaces, name);
      expect(await refusal(user.newWorkspace({ spaceId: SPACE })), label).toBe(message);
      expect(await refusal(user.newWorkspaceFromBlueprint(BLUEPRINT, {}, { spaceId: SPACE })), label).toBe(message);
      expect(await records(name), label).toEqual([]);
    }
  });
});

describe("moving a workspace, through the API", () => {
  it("refuses a move without a grant or a connection, says which, and keeps the link", async () => {
    let spaces = new Spaces();
    let name = person();
    spaces.grants.add(`${name}|${SPACE}`);
    let { user } = await session(spaces, name);
    let workspace = await user.newWorkspace({ spaceId: SPACE });
    let id = (await workspace.getMetadata()).id;
    // The workspace's own Durable Object asks the deployment's authority: here, the same fake.
    await runInDurableObject(env.TEST_OVERSEER.get(env.TEST_OVERSEER.idFromString(id)),
        (instance: OverseerDurableObject) => { instance.impl.spaceAuthority = () => spaces; });
    expect(await refusal(workspace.setSpace(OTHER_SPACE))).toBe("You don't have access to that InferLab Space.");
    spaces.unconnected.add(name);
    expect(await refusal(workspace.setSpace(OTHER_SPACE))).toBe(NO_CONNECTION);
    expect(await refusal(workspace.setSpace(OTHER_SPACE, null)))
        .toBe(`This workspace is already in InferLab Space ${SPACE}.`);
    expect((await workspace.getMetadata()).spaceId).toBe(SPACE);
    expect(await records(name)).toEqual([SPACE]);
    // Unlinking needs no grant in any Space.
    await workspace.setSpace(null);
    expect((await workspace.getMetadata()).spaceId).toBeNull();
    expect(await records(name)).toEqual([null]);
  });
});
