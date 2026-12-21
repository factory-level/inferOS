// The Space connection client: what it keeps, what it refuses and hands back to end, and how a
// sealed grant is bound to its account and connection.

import { describe, expect, it } from "vitest";
import {
  SpaceConnectFailure, SpaceConnectionUnavailable, exchangeSpaceCode, refreshSpaceGrant, seal, sealingKey,
  signOutSpace, spaceConnectionRequestUrl, tokenExpiry, unseal,
} from "../src/space-connection";

const AUTH = "https://auth.inferlab.example";
const CONNECTION = "8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d";
const TENANT = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";
const SPACE = "2c3d4e5f-6071-4829-93a4-b5c6d7e8f901";
const PERSON = "3d4e5f60-7182-4930-a4b5-c6d7e8f90123";

const b64url = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (claims: Record<string, unknown>) => `${b64url({ alg: "HS256" })}.${b64url(claims)}.sig`;
const ACCESS = jwt({ sub: PERSON, exp: 2_000_000_000, scn: { id: CONNECTION, ws: SPACE } });

const answer = (connection: Record<string, unknown> = {}, token = ACCESS) => ({
  token,
  refreshToken: "refresh-1",
  connection: {
    id: CONNECTION, tenantId: TENANT, spaceId: SPACE, principalId: PERSON, target: "infercrm", scopeVersion: 1,
    reads: ["POST /contacts/search"], writes: ["PATCH /contacts/{id}"], events: [], ...connection,
  },
});

function recorder(reply: (url: string, init: RequestInit) => Response) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    return reply(url, init ?? {});
  }) as typeof fetch;
  return { fetcher, seen };
}

const INPUT = { code: "code-1", codeVerifier: "v".repeat(43), redirectUri: "https://os.example/gatekeeper/infercrm/space-connection", state: "s" };

describe("exchangeSpaceCode", () => {
  it("keeps an infercrm connection whose token is capped to it, posting the code on the back channel", async () => {
    const { fetcher, seen } = recorder(() => Response.json(answer()));
    const { grant, connection } = await exchangeSpaceCode(fetcher, AUTH, "infercrm", INPUT);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${AUTH}/auth/space-connection/token`);
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ clientId: "inferos", ...INPUT });
    expect(grant).toEqual({ accessToken: ACCESS, refreshToken: "refresh-1", accessExpiresAt: 2_000_000_000_000 });
    expect(connection).toEqual({
      id: CONNECTION, tenantId: TENANT, spaceId: SPACE, principalId: PERSON, target: "infercrm", scopeVersion: 1,
      reads: ["POST /contacts/search"], writes: ["PATCH /contacts/{id}"],
    });
  });

  it("keeps the slugs and Space name InferOps named, and drops a malformed one", async () => {
    const { fetcher } = recorder(() => Response.json(answer({
      tenantSlug: "acme", spaceSlug: "Not A Slug", spaceName: "Field Ops",
    })));
    const { connection } = await exchangeSpaceCode(fetcher, AUTH, "infercrm", INPUT);
    expect(connection).toMatchObject({ tenantSlug: "acme", spaceName: "Field Ops" });
    expect(connection).not.toHaveProperty("spaceSlug");
  });

  it("refuses a connection made for another target, and hands back its session to end", async () => {
    const { fetcher } = recorder(() => Response.json(answer({ target: "inferops" })));
    const failure = await exchangeSpaceCode(fetcher, AUTH, "infercrm", INPUT).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SpaceConnectFailure);
    expect((failure as SpaceConnectFailure).unused?.refreshToken).toBe("refresh-1");
  });

  it.each([
    ["another person's token", jwt({ sub: TENANT, scn: { id: CONNECTION, ws: SPACE } })],
    ["another connection's token", jwt({ sub: PERSON, scn: { id: TENANT, ws: SPACE } })],
    ["another Space's token", jwt({ sub: PERSON, scn: { id: CONNECTION, ws: TENANT } })],
    ["a token with no connection", jwt({ sub: PERSON })],
    ["a token that isn't a JWT", "opaque"],
  ])("refuses %s", async (_name, token) => {
    const { fetcher } = recorder(() => Response.json(answer({}, token)));
    const failure = await exchangeSpaceCode(fetcher, AUTH, "infercrm", INPUT).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SpaceConnectFailure);
    expect((failure as SpaceConnectFailure).unused?.refreshToken).toBe("refresh-1");
  });

  it("refuses an incomplete answer and a refusal, naming nothing from the body", async () => {
    for (const reply of [
      Response.json(answer({ scopeVersion: 0 })),
      Response.json(answer({ reads: "all" })),
      Response.json(answer({ principalId: "someone" })),
      new Response("not json", { status: 200 }),
      Response.json({ error: "invalid_grant", detail: "secret-detail" }, { status: 400 }),
    ]) {
      const { fetcher } = recorder(() => reply);
      const failure = await exchangeSpaceCode(fetcher, AUTH, "infercrm", INPUT).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(SpaceConnectFailure);
      expect((failure as Error).message).not.toContain("secret-detail");
    }
  });
});

describe("refreshSpaceGrant and signOutSpace", () => {
  const current = { accessToken: ACCESS, refreshToken: "refresh-1", accessExpiresAt: 0 };

  it("rotates the tokens", async () => {
    const next = jwt({ sub: PERSON, exp: 2_000_000_600 });
    const { fetcher, seen } = recorder(() => Response.json({ token: next, refreshToken: "refresh-2" }));
    expect(await refreshSpaceGrant(fetcher, AUTH, current))
      .toEqual({ accessToken: next, refreshToken: "refresh-2", accessExpiresAt: 2_000_000_600_000 });
    expect(seen[0]!.url).toBe(`${AUTH}/auth/space-connection/refresh`);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ refreshToken: "refresh-1" });
  });

  it("reports an ended connection on 401, and anything else as unavailable", async () => {
    expect(await refreshSpaceGrant(recorder(() => new Response(null, { status: 401 })).fetcher, AUTH, current))
      .toBe("ended");
    await expect(refreshSpaceGrant(recorder(() => new Response(null, { status: 503 })).fetcher, AUTH, current))
      .rejects.toBeInstanceOf(SpaceConnectionUnavailable);
    await expect(refreshSpaceGrant(recorder(() => Response.json({ token: "x" })).fetcher, AUTH, current))
      .rejects.toBeInstanceOf(SpaceConnectionUnavailable);
  });

  it("signs out with the connection's own refresh token, treating 401 as done", async () => {
    const { fetcher, seen } = recorder(() => new Response(null, { status: 401 }));
    expect(await signOutSpace(fetcher, AUTH, "refresh-1")).toBe(true);
    expect(seen[0]!.url).toBe(`${AUTH}/auth/sign-out`);
    expect(await signOutSpace(recorder(() => { throw new Error("down"); }).fetcher, AUTH, "r")).toBe(false);
  });
});

describe("spaceConnectionRequestUrl", () => {
  it("names the client, the redirect, the S256 challenge, the state and the Space", () => {
    const url = new URL(spaceConnectionRequestUrl({
      appOrigin: "https://app.inferlab.example", redirectUri: INPUT.redirectUri, codeChallenge: "c", state: "s",
      spaceId: SPACE,
    }));
    expect(url.origin + url.pathname).toBe("https://app.inferlab.example/settings/connected-apps");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "inferos", redirect_uri: INPUT.redirectUri, code_challenge: "c", code_challenge_method: "S256",
      state: "s", space: SPACE,
    });
  });

  it("leaves the Space out when none is named, so InferLab asks the person to pick one", () => {
    const url = new URL(spaceConnectionRequestUrl({
      appOrigin: "https://app.inferlab.example", redirectUri: INPUT.redirectUri, codeChallenge: "c", state: "s",
    }));
    expect(url.searchParams.has("space")).toBe(false);
  });
});

describe("seal and unseal", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const grant = { accessToken: ACCESS, refreshToken: "refresh-1", accessExpiresAt: 5 };

  it("round-trips a grant under its binding only", async () => {
    const sealed = await seal(key, grant, `account-1/${CONNECTION}`);
    expect(JSON.stringify(sealed)).not.toContain("refresh-1");
    expect(await unseal(key, sealed, `account-1/${CONNECTION}`)).toEqual(grant);
    await expect(unseal(key, sealed, `account-2/${CONNECTION}`)).rejects.toThrow();
    await expect(unseal(crypto.getRandomValues(new Uint8Array(32)), sealed, `account-1/${CONNECTION}`)).rejects.toThrow();
  });

  it("takes only a 32-byte base64 key", () => {
    expect(sealingKey(btoa(String.fromCharCode(...key)))).toEqual(key);
    expect(sealingKey(btoa("short"))).toBeNull();
    expect(sealingKey(undefined)).toBeNull();
    expect(sealingKey("not base64!")).toBeNull();
  });

  it("reads a token's expiry, or 0 when it has none", () => {
    expect(tokenExpiry(ACCESS)).toBe(2_000_000_000_000);
    expect(tokenExpiry("opaque")).toBe(0);
  });
});
