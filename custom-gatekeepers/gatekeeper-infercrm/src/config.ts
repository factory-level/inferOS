// What this deployment configures for the InferCRM connection, read once per call from env. Unset
// or malformed, the connection is off: the vendor offers no connect flow and every binding and read
// is refused with DISABLED. Nothing here falls back to a shared credential.

import { originOf } from "@inferos/gatekeeper-inferlab-kit/edge";
import { deploymentCompany, type DeploymentCompany } from "@inferos/gatekeeper-inferlab-kit/deployment-company";
import { sealingKey } from "@inferos/gatekeeper-inferlab-kit/space-connection";
import { stripTrailingSlashes } from "@gadgets/workshop-shared/gatekeeper";

/** The connection's settings when it is on. */
export type InferCrmConfig = {
  /** InferOps' auth origin: the code exchange, refresh, sign-out and delegations. */
  authOrigin: string;
  /** InferLab's web origin, where Settings → Connected apps is. */
  appOrigin: string;
  /** This gatekeeper's public URL, `<PUBLIC_BASE_URL>/gatekeeper/infercrm`. */
  baseUrl: string;
  /** The key that seals each Space connection's tokens at rest. */
  key: Uint8Array;
  /** The one company this deployment belongs to. */
  company: DeploymentCompany;
};

/** Why the connection is off, in words an admin can act on. */
export type InferCrmOff = { off: string };

const DEFAULT_BASE_URL = "http://localhost:8787/gatekeeper/infercrm";

export function readConfig(env: Cloudflare.Env): InferCrmConfig | InferCrmOff {
  if (env.INFERCRM_ENABLED?.trim().toLowerCase() === "false") {
    return { off: "This deployment has turned the InferCRM connection off." };
  }
  const authOrigin = originOf(env.INFERLAB_AUTH_ORIGIN);
  const appOrigin = originOf(env.INFERLAB_APP_ORIGIN);
  const key = sealingKey(env.INFERCRM_CONNECTION_KEY);
  const company = deploymentCompany(env);
  if (!authOrigin || !appOrigin || !key || !company) {
    return { off: "The InferCRM connection is not configured on this deployment." };
  }
  let baseUrl: string;
  try {
    baseUrl = stripTrailingSlashes(new URL(env.BASE_URL?.trim() || DEFAULT_BASE_URL).toString());
  } catch {
    return { off: "The InferCRM connection is not configured on this deployment." };
  }
  return { authOrigin, appOrigin, baseUrl, key, company };
}

/** The redirect InferLab sends the one-time code to. */
export const SPACE_CONNECTION_CALLBACK = "/space-connection";
/** The first leg of a connect, which sends the browser on to Connected apps. */
export const CONNECT_PATH = "/connect";
