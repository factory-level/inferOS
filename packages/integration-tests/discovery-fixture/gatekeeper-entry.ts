// The real gatekeeper-inferlab Worker (its validated build), plus one test-only entrypoint that
// stands in for the OAuth leg of a kept sign-in. See README.md.
//
// A kept InferLab sign-in is a `SignInAttempt` holding the person's InferOps refresh token and an
// `InferLabAccount` naming it. In production the attempt gets there by an authorization-code
// exchange with InferOps central auth. Here `DiscoveryFixtureSignIn.mint` puts a refresh token the
// InferOps test opened itself straight into a fresh attempt, and hands back the same account the
// exchange would. Everything after that -- refresh and rotation, the discovery editor bridge, the
// sign-out -- is the production code, talking to the real InferOps API the test runs.

import { WorkerEntrypoint } from "cloudflare:workers";
import {
  SignInAttempt as RealSignInAttempt,
} from "../../gatekeeper-inferlab/.wrangler/validate/src/worker.ts";

export * from "../../gatekeeper-inferlab/.wrangler/validate/src/worker.ts";
export { default } from "../../gatekeeper-inferlab/.wrangler/validate/src/worker.ts";

/** The deployment settings a seed supplies. They depend on the InferOps instance the test started. */
type Settings = {
  INFERLAB_AUTH_ORIGIN: string;
  INFEROPS_COMPANY: string;
  BASE_URL: string;
  INFERLAB_DISCOVERY_OWNER: string;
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

export class SignInAttempt extends RealSignInAttempt {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, withSettings(env));
  }

  /** Keep `refreshToken` as a completed kept sign-in does (worker.ts `complete`, KEPT_KEY). */
  async fixtureKeep(refreshToken: string): Promise<void> {
    this.ctx.storage.kv.put("kept", { refreshToken });
  }
}

export class DiscoveryFixtureSignIn extends WorkerEntrypoint<Cloudflare.Env> {
  async configure(next: { issuer: string; tenantId: string; baseUrl: string; owner: string }): Promise<void> {
    settings = {
      INFERLAB_AUTH_ORIGIN: next.issuer,
      INFEROPS_COMPANY: next.tenantId,
      BASE_URL: next.baseUrl,
      INFERLAB_DISCOVERY_OWNER: next.owner,
    };
  }

  /** A kept sign-in for `subject`, holding `refreshToken`: what `complete()` hands the Workshop. */
  async mint(subject: { issuer: string; subject: string }, refreshToken: string) {
    if (!settings) throw new Error("Seed the fixture first.");
    const namespace = this.ctx.exports.SignInAttempt;
    const id = namespace.newUniqueId();
    await namespace.get(id).fixtureKeep(refreshToken);
    return this.ctx.exports.InferLabAccount({ props: { subject, attemptId: id.toString() } });
  }
}
