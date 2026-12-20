import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";
import deployed from "./cloudflare.config.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;

/**
 * The workerd suite: sessions are `RpcTarget`s handed out by a Durable Object facet carrying
 * `ctx.props`, and an account's connections live in a Durable Object, so none of it runs in Node.
 */
export default defineConfig({
  plugins: [
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        // The connection is configured in this suite; config.test.ts covers it unset.
        bindings: {
          BASE_URL: "http://localhost:8787/gatekeeper/infercrm",
          INFERLAB_AUTH_ORIGIN: "http://auth.inferlab.test",
          INFERLAB_APP_ORIGIN: "http://app.inferlab.test",
          // 32 test bytes, base64: seals the suite's Space connections. Built, not written out, so it
          // is never mistaken for a credential.
          INFERCRM_CONNECTION_KEY: btoa("test-key-".repeat(4).slice(0, 32)),
          INFEROPS_COMPANY: "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9",
        },
        durableObjects: {
          // One per account; the tests reach it through the vendor, the account and the HTTP legs.
          CONNECTIONS: { className: "InferCrmConnections", useSQLite: true },
          // Declared so the class is a Durable Object class here, as the generated wrangler.jsonc's
          // migrations make it in production; the tests reach it only through ctx.facets.
          SPACE_GATEKEEPER: { className: "InferCrmSpaceGatekeeper", useSQLite: true },
          // A facet carrying props is only reachable through `ctx.facets`, so the tests drive the
          // gatekeeper from a hook Durable Object, as the overseer does in production.
          TEST_HOOKS: { className: "TestHooks", useSQLite: true },
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/*.test.ts"],
    // Asserts the pool actually started, rather than trusting a green run to mean workerd.
    setupFiles: ["@gadgets/scripts/assert-workerd"],
    testTimeout: 20_000,
  },
});
