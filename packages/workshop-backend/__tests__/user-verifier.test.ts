import { describe, expect, it, vi } from "vitest";
import type { GatekeeperUser, GatekeeperUserVerifier } from "@gadgets/workshop-shared/gatekeeper";
import type { UserDurableObject } from "../src/user.js";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

let userCounter = 0;

function makeUserWithAccount(vendorId: string) {
  const verifier = {} as Fetcher<GatekeeperUserVerifier>;
  let verifierRequests = 0;
  const account = {
    async getVerifier() {
      verifierRequests++;
      return verifier;
    },
  } as Fetcher<GatekeeperUser>;
  const stub = env.TEST_USER.getByName(`user-verifier-${++userCounter}`);
  const getVerifier = (accountId: number, expectedVendorId: string) =>
    runInDurableObject(stub, async user => {
      const lookup = vi.spyOn(user["storage"].connectedAccounts, "get").mockImplementation(
        id => id === 7 ? { id, account, vendorId } as ReturnType<typeof user["storage"]["connectedAccounts"]["get"]> : undefined);
      try {
        return await user.getVerifier(accountId, expectedVendorId);
      } finally {
        lookup.mockRestore();
      }
    });
  return { user: { getVerifier }, verifier, verifierRequests: () => verifierRequests };
}

describe("UserDurableObject.getVerifier", () => {
  it("returns a verifier when the connected account belongs to the expected vendor", async () => {
    const { user, verifier, verifierRequests } = makeUserWithAccount("notion");

    await expect(user.getVerifier(7, "notion")).resolves.toBe(verifier);
    expect(verifierRequests()).toBe(1);
  });

  it("returns null when the account is missing", async () => {
    const { user, verifierRequests } = makeUserWithAccount("notion");

    await expect(user.getVerifier(999, "notion")).resolves.toBeNull();
    expect(verifierRequests()).toBe(0);
  });

  it("throws when the connected account belongs to another vendor", async () => {
    const { user, verifierRequests } = makeUserWithAccount("linear");

    await expect(user.getVerifier(7, "notion")).rejects.toThrow(
        "Invalid account selection for this service.");
    expect(verifierRequests()).toBe(0);
  });
});
