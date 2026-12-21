// Minting an InferCRM delegation from a connection's session: the verdicts, and what an incomplete
// answer is never taken as.

import { describe, expect, it } from "vitest";
import { CrmDelegationUnavailable, mintCrmDelegation } from "../src/delegation";

const AUTH = "https://auth.inferlab.example";
const PAIRING = "4f1c2b3a-5d6e-4f70-8a9b-0c1d2e3f4a5b";

const minted = (overrides: Record<string, unknown> = {}) => ({
  token: "delegation-token",
  expiresAt: "2030-01-01T00:05:00.000Z",
  crm: { origin: "https://crm.example.test", connectionId: PAIRING },
  scopeVersion: 1,
  reads: ["POST /contacts/search"],
  writes: ["PATCH /contacts/{id}"],
  ...overrides,
});

function answering(response: () => Response) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {} });
    return response();
  }) as typeof fetch;
  return { fetcher, seen };
}

describe("mintCrmDelegation", () => {
  it("posts with the connection's bearer and no body, and returns the delegation", async () => {
    const { fetcher, seen } = answering(() => Response.json(minted()));
    expect(await mintCrmDelegation(fetcher, AUTH, "access-token")).toEqual({
      kind: "delegation",
      delegation: {
        token: "delegation-token", expiresAt: Date.parse("2030-01-01T00:05:00.000Z"),
        crmOrigin: "https://crm.example.test", crmConnectionId: PAIRING, scopeVersion: 1,
        reads: ["POST /contacts/search"], writes: ["PATCH /contacts/{id}"],
      },
    });
    expect(seen[0]!.url).toBe(`${AUTH}/auth/delegations`);
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.body).toBeUndefined();
    expect(seen[0]!.init.redirect).toBe("manual");
    expect(new Headers(seen[0]!.init.headers).get("authorization")).toBe("Bearer access-token");
  });

  it("reports a refused connection (401) and a Space with no CRM (409)", async () => {
    expect(await mintCrmDelegation(answering(() => Response.json({ error: "invalid_grant" }, { status: 401 })).fetcher,
      AUTH, "t")).toEqual({ kind: "refused" });
    expect(await mintCrmDelegation(answering(() => Response.json({ error: "CRM_NOT_CONNECTED" }, { status: 409 })).fetcher,
      AUTH, "t")).toEqual({ kind: "crm_not_connected" });
  });

  it("never takes an outage or an incomplete answer as a delegation", async () => {
    for (const reply of [
      () => new Response(null, { status: 503 }),
      () => new Response("not json"),
      () => Response.json(minted({ token: "" })),
      () => Response.json(minted({ expiresAt: "soon" })),
      () => Response.json(minted({ crm: { origin: "javascript:alert(1)", connectionId: PAIRING } })),
      () => Response.json(minted({ crm: { origin: "https://crm.example.test" } })),
      () => Response.json(minted({ scopeVersion: 0 })),
      () => Response.json(minted({ writes: "everything" })),
    ]) {
      await expect(mintCrmDelegation(answering(reply).fetcher, AUTH, "t")).rejects.toBeInstanceOf(CrmDelegationUnavailable);
    }
  });
});
