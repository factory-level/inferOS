import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";
import deployed from "./cloudflare.config.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;

// The source-contract test imports ?raw modules. Validation applies to executable TypeScript,
// not to Vite's string export of that source (capnweb-validate 0.3 strips the query before parsing).
const validationPlugins = [capnwebValidate({ cwd: fileURLToPath(new URL(".", import.meta.url)) })].flat().map(plugin => {
  const transform = plugin.transform;
  if (!transform) return plugin;
  const handler = typeof transform === "function" ? transform : transform.handler;
  return {
    ...plugin,
    transform: {
      ...(typeof transform === "object" ? transform : {}),
      handler(this: ThisParameterType<typeof handler>,
              ...args: Parameters<typeof handler>) {
        if (new URLSearchParams(args[1].split("?")[1]).has("raw")) return null;
        return handler.apply(this, args);
      },
    },
  };
});

/**
 * The workerd suite: the connection end to end against a fake InferOps faked at `fetch` (mock mode,
 * no network), with the connect attempt, accounts and Project facets driven through `TestHooks`
 * (__tests__/worker.ts). The `@validateRpc()` decorators are applied in-memory by the
 * capnweb-validate plugin.
 */
export default defineConfig({
  plugins: [
    ...validationPlugins,
    cloudflareTest({
      main: "./__tests__/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        durableObjects: {
          CONNECT_ATTEMPT: { className: "ConnectAttempt", useSQLite: true },
          OPERATIONS_ACCOUNT: { className: "OperationsAccount", useSQLite: true },
          SUBJECT_INDEX: { className: "SubjectIndex", useSQLite: true },
          INFERLAB_MCP_GATEKEEPER: { className: "InferlabMcpGatekeeper", useSQLite: true },
          PROJECT_GATEKEEPER: { className: "ProjectGatekeeper", useSQLite: true },
          PROJECT_EVENT_DRIVER: { className: "ProjectEventDriver", useSQLite: true },
          SPACE_GATEKEEPER: { className: "SpaceGatekeeper", useSQLite: true },
          // The Project facet reads `ctx.props`, reachable only through `ctx.facets`, so tests drive
          // it from TestHooks, as the overseer does in production.
          TEST_HOOKS: { className: "TestHooks", useSQLite: true },
        },
        bindings: {
          INFERLAB_MCP_URL: "http://localhost:23380/mcp",
          MCP_ALLOW_INSECURE: "true",
          INFERLAB_AUTH_ORIGIN: "http://localhost:23380",
          INFEROPS_COMPANY: "00000000-0000-4000-8000-000000000001",
          BASE_URL: "http://localhost:8787/gatekeeper/inferlabops",
          // Space connections (FAC-408 D-13): the client origin, and a test key (bytes 0..31, not a real one).
          INFERLAB_APP_ORIGIN: "http://localhost:3000",
          INFERLAB_SPACE_CONNECTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
          // FAC-435: the operations secret sent with the code exchange (a test value, not a real one).
          INFERLAB_OPERATIONS_SECRET: "test-operations-secret-0123456789abcdef",
          // FAC-479: the discovery owner the editor writes to with the operations connection.
          INFERLAB_DISCOVERY_OWNER: "native",
          // One event destination for the Field Ops workspace (a test secret, not a real one).
          INFERLAB_EVENT_DESTINATIONS: JSON.stringify([{
            key: "inferos-field-ops", workspaceId: "00000000-0000-4000-8000-000000000011",
            secret: "test-secret-0123456789abcdef0123456789abcdef",
          }]),
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/*.test.ts"],
    setupFiles: ["@gadgets/scripts/assert-workerd"],
  },
});
