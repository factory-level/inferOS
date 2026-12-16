// Project-specific Env augmentation for Wrangler's generated types.

declare namespace Cloudflare {
  interface Env {
    /** Deployment-owned inferlab MCP endpoint. Defaults to the auth origin's mcp sibling. */
    INFERLAB_MCP_URL?: string;
    /** Local-only permission to reach the configured loopback MCP endpoint. */
    MCP_ALLOW_INSECURE?: string;
    /**
     * The origin of the InferLab central-auth deployment people connect through, which also serves
     * the InferOps API. https, or http on a loopback host for local development. Unset or
     * malformed: no connection.
     */
    INFERLAB_AUTH_ORIGIN?: string;
    /** The tenant id of the one company this deployment serves. Unset or malformed: no connection. */
    INFEROPS_COMPANY?: string;
    /** This gatekeeper's public base URL; its `/oauth` is the redirect URI InferOps registers. */
    BASE_URL?: string;
    /**
     * The event destinations InferOps delivers committed events to (FAC-236): a JSON array of
     * `{key, workspaceId, secret}`, a secret. Unset or malformed: no event is accepted and no hook
     * can be subscribed.
     */
    INFERLAB_EVENT_DESTINATIONS?: string;
    /**
     * Optional secret (FAC-435): the value InferOps holds for this deployment's origin
     * (`auth.sso.inferosOperationsSecrets`), sent with the connect's code exchange. Set, the account
     * this connects is an operations connection, which no sign-out ends. Unset, it ends with the
     * person's next sign-out. Set but not 32 to 512 characters, or with surrounding whitespace (never trimmed): the connection is off.
     */
    INFERLAB_OPERATIONS_SECRET?: string;
    /**
     * Optional, dev only (FAC-296): the sign-in proxy's origin, served by gatekeeper-inferlab. The
     * connect popup goes there; the code exchange and every API call still go to
     * INFERLAB_AUTH_ORIGIN. Unset: the popup goes to INFERLAB_AUTH_ORIGIN directly.
     */
    INFERLAB_AUTHORIZE_ORIGIN?: string;
    /**
     * Optional secret: the shared value InferLab's edge lets through (`x-inferos-edge`), sent only
     * to INFERLAB_AUTH_ORIGIN. Set it where that edge admits only allowlisted addresses.
     */
    INFEROPS_EDGE_SECRET?: string;
    /**
     * The InferLab client's origin (FAC-408 D-13): its Settings → Connected apps is where a person
     * confirms a Space connection. https, or http on a loopback host. Unset: no Space connection.
     */
    INFERLAB_APP_ORIGIN?: string;
    /**
     * A secret: 32 bytes of base64, the AES-256-GCM key a Space connection's tokens are encrypted
     * with in the person's account storage. Unset or malformed: no Space connection.
     */
    INFERLAB_SPACE_CONNECTION_KEY?: string;
    /**
     * The InferOps discovery owner key (`knowledge.discoveryOwners[].key`) the Workshop's discovery
     * editor writes to, with the person's operations connection. Unset: the editor is off.
     */
    INFERLAB_DISCOVERY_OWNER?: string;
  }
}
