// The connection is off unless every required setting is present and well formed, and `"false"`
// turns a configured one off. Off, the vendor offers nothing and every read is DISABLED.

import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.js";

const ON = {
  INFERLAB_AUTH_ORIGIN: "https://auth.inferlab.example/",
  INFERLAB_APP_ORIGIN: "https://app.inferlab.example",
  INFERCRM_CONNECTION_KEY: "dGVzdC1rZXktdGVzdC1rZXktdGVzdC1rZXktdGVzdC0=",
  BASE_URL: "https://os.example/gatekeeper/infercrm/",
} as Cloudflare.Env;

describe("readConfig", () => {
  it("reads a configured connection, origins and base URL normalized", () => {
    expect(readConfig(ON)).toMatchObject({
      authOrigin: "https://auth.inferlab.example", appOrigin: "https://app.inferlab.example",
      baseUrl: "https://os.example/gatekeeper/infercrm", company: { kind: "unset" },
    });
  });

  it.each([
    ["no auth origin", { INFERLAB_AUTH_ORIGIN: undefined }],
    ["no app origin", { INFERLAB_APP_ORIGIN: "" }],
    ["a short key", { INFERCRM_CONNECTION_KEY: "c2hvcnQ=" }],
    ["a malformed company", { INFEROPS_COMPANY: "acme" }],
    ["the switch off", { INFERCRM_ENABLED: "false" }],
  ])("is off with %s", (_, change) => {
    expect(readConfig({ ...ON, ...change } as Cloudflare.Env)).toHaveProperty("off");
  });
});
