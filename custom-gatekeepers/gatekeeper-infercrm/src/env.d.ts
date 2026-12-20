// Project-specific ctx.exports augmentation and the deployment vars Wrangler's generated types don't know.

declare namespace Cloudflare {
  interface GlobalProps {
    // Populates Cloudflare.Exports, the type of ctx.exports.
    mainModule: typeof import("./infercrm.js");
    // Durable Object classes exposed as namespaces on ctx.exports.
    durableNamespaces: "InferCrmConnections" | "InferCrmSpaceGatekeeper";
  }

  // Deployment vars the committed wrangler.jsonc deliberately leaves unset. Any of the required
  // ones missing or malformed turns the connection off (see config.ts).
  interface Env {
    /** This gatekeeper's public URL, `<PUBLIC_BASE_URL>/gatekeeper/infercrm`. */
    BASE_URL?: string;
    /** InferOps' auth origin: the code exchange, refresh, sign-out and delegations. Required. */
    INFERLAB_AUTH_ORIGIN?: string;
    /** InferLab's web origin, where Settings → Connected apps is. Required. */
    INFERLAB_APP_ORIGIN?: string;
    /** A secret: base64 of 32 random bytes, sealing each Space connection's tokens at rest. Required. */
    INFERCRM_CONNECTION_KEY?: string;
    /** The one company this deployment belongs to (see `@inferos/gatekeeper-inferlab-kit/deployment-company`). */
    INFEROPS_COMPANY?: string;
    /** A secret: the value InferLab's edge lets through in `x-inferos-edge` (see the kit's edge.ts). */
    INFEROPS_EDGE_SECRET?: string;
    /** `"false"` turns the connection off. Unset counts as on, if it is configured. */
    INFERCRM_ENABLED?: string;
  }
}
