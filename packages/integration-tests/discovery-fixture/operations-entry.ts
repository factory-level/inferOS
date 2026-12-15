// The real gatekeeper-inferlabops Worker (its validated build), plus one test-only entrypoint that
// stands in for the OAuth leg of a person's InferLab operations connection (FAC-235). See README.md.
//
// In production an operations connection is an `OperationsAccount` installed after an
// authorization-code exchange that carries the deployment's operations secret, so InferOps opens
// it as an operations connection (FAC-435). Here `DiscoveryFixtureOperations.mintConnection`
// installs a refresh token the InferOps test opened itself as such a connection, with an access
// token that has already expired, and hands back the same `OperationsUser` the exchange would.
// Everything after that -- the refresh against InferOps, the discovery editor bridge, the
// disconnect -- is the production code, talking to the real InferOps API the test runs.

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  OperationsAccount as RealOperationsAccount, OperationsUser as RealOperationsUser,
} from "../../gatekeeper-inferlabops/.wrangler/validate/src/worker.ts";

export * from "../../gatekeeper-inferlabops/.wrangler/validate/src/worker.ts";
export { default } from "../../gatekeeper-inferlabops/.wrangler/validate/src/worker.ts";

/** The deployment settings a seed supplies. They depend on the InferOps instance the test started. */
type Settings = {
  INFERLAB_AUTH_ORIGIN: string;
  INFEROPS_COMPANY: string;
  BASE_URL: string;
  INFERLAB_DISCOVERY_OWNER: string;
  INFERLAB_OPERATIONS_SECRET: string;
};

// One Worker isolate runs this module's entrypoints and its Durable Objects, so the settings the
// seed wrote are what every later read sees. A restarted isolate forgets them: seed again.
let settings: Settings | null = null;

function withSettings<E extends object>(env: E): E {
  return new Proxy(env, {
    get(target, key, receiver) {
      if (settings && typeof key === "string" && key in settings) return settings[key as keyof Settings];
      return Reflect.get(target, key, receiver);
    },
  });
}

export class OperationsAccount extends RealOperationsAccount {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, withSettings(env));
  }
}

export class OperationsUser extends RealOperationsUser {
  constructor(ctx: ExecutionContext, env: Cloudflare.Env) {
    super(ctx as never, withSettings(env));
  }
}

/** The Workshop callback a connected account keeps; the fixture's accounts report nothing to it. */
export class DiscoveryFixtureCallback extends WorkerEntrypoint<Cloudflare.Env> {
  async credentialsExpired(): Promise<void> {}
}

export class DiscoveryFixtureOperations extends WorkerEntrypoint<Cloudflare.Env> {
  async configure(next: { issuer: string; tenantId: string; baseUrl: string; owner: string }): Promise<void> {
    settings = {
      INFERLAB_AUTH_ORIGIN: next.issuer,
      INFEROPS_COMPANY: next.tenantId,
      BASE_URL: next.baseUrl,
      INFERLAB_DISCOVERY_OWNER: next.owner,
      // Only gates the bridge here: the code exchange that sends it to InferOps is skipped, and the
      // test opens the InferOps session as an operations connection itself.
      INFERLAB_OPERATIONS_SECRET: "discovery-fixture-operations-secret-0001",
    };
  }

  /** `subject`'s operations connection, holding `refreshToken`: what the connect hands the Workshop. */
  async mintConnection(subject: { issuer: string; subject: string }, refreshToken: string) {
    if (!settings) throw new Error("Seed the fixture first.");
    const namespace = this.ctx.exports.OperationsAccount;
    const id = namespace.newUniqueId();
    await namespace.get(id).install(
      // Already expired, so the first use refreshes it against InferOps.
      { accessToken: "", refreshToken, accessExpiresAt: 1 },
      { issuer: subject.issuer, subject: subject.subject, tenantId: settings.INFEROPS_COMPANY.toLowerCase() },
      this.ctx.exports.DiscoveryFixtureCallback({ props: {} }) as never,
    );
    return this.ctx.exports.OperationsUser({ props: { accountId: id.toString() } });
  }
}
