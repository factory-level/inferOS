// Test worker for the workerd suite. Re-exports the production entrypoints so miniflare can bind the
// Durable Objects, and adds the Workshop's side: a connect callback that records what it is told,
// and a hook Durable Object that plays the overseer (it mints bindings, instantiates the Space
// gatekeeper as a facet with props, and hands it an approval queue that records observations).

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
  ConnectHandoff, GatekeeperCaptureScope, GatekeeperUser, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { GatekeeperVendor, InferCrmSpaceGatekeeper } from "../src/infercrm.js";
import type { InferCrmSession } from "../src/types.js";

export { default } from "../src/infercrm.js";
// Vitest's ctx.exports analyzer does not follow `export *`, so the classes are named explicitly.
export {
  GatekeeperVendor, InferCrmAccount, InferCrmConnections, InferCrmSpaceGatekeeper, InferCrmVerifier,
} from "../src/infercrm.js";

/** What each `TestConnectCallback` was told, by label: completions, staged reconnects, expiries. */
export const completions: string[] = [];
export const reconnects: Array<{ label: string; stageId: string }> = [];
export const expired: string[] = [];

/** Stands in for the Workshop's callback. */
export class TestConnectCallback extends WorkerEntrypoint<Cloudflare.Env, { label: string }> {
  async complete(_user: Fetcher<GatekeeperUser>): Promise<ConnectHandoff> {
    completions.push(this.ctx.props.label);
    return { targetOrigin: "http://localhost:3000", ticket: `ticket-${this.ctx.props.label}` };
  }

  async reconnectComplete(stageId: string): Promise<ConnectHandoff> {
    reconnects.push({ label: this.ctx.props.label, stageId });
    return { targetOrigin: "http://localhost:3000", ticket: `reticket-${this.ctx.props.label}` };
  }

  async credentialsExpired(): Promise<void> {
    expired.push(this.ctx.props.label);
  }

  async credentialsRestored(): Promise<void> {}
}

/** What the recording approval queue was told: each observation's title and description. */
export type Observation = { title: string; description: string };

class TestApprovalQueue extends RpcTarget {
  constructor(private readonly log: Observation[]) {
    super();
  }

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    this.log.push({ title: description.title, description: description.description ?? "" });
  }

  async submitAction(): Promise<void> {
    throw new Error("Wave A submits no actions.");
  }
}

/** Stands in for a collaborator's verifier during an observer admission check. */
class TestVerifier extends RpcTarget {}

type TestExports = {
  GatekeeperVendor(options: object): Fetcher<GatekeeperVendor>;
  TestConnectCallback(options: { props: { label: string } }): Fetcher<TestConnectCallback>;
  InferCrmAccount(options: { props: { accountId: string } }): Fetcher<GatekeeperUser>;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Plays the Workshop and the overseer. */
export class TestHooks extends DurableObject<Cloudflare.Env> {
  #observations: Observation[] = [];
  readonly #minted = new Map<string, DurableObjectClass<InferCrmSpaceGatekeeper>>();

  #exports(): TestExports {
    return this.ctx.exports as unknown as TestExports;
  }

  #account(accountId: string) {
    return this.#exports().InferCrmAccount({ props: { accountId } });
  }

  /** The vendor's connect URL, with a callback recording under `label`; or the refusal. */
  async connectUrl(label: string): Promise<string> {
    const callback = this.#exports().TestConnectCallback({ props: { label } });
    try {
      return (await this.#exports().GatekeeperVendor({}).connectAccount(callback as never)).url;
    } catch (error) {
      return `refused: ${messageOf(error)}`;
    }
  }

  async vendorResources(): Promise<string[]> {
    return (await this.#exports().GatekeeperVendor({}).getSupportedResources()).map(r => r.urlPattern);
  }

  async reconnectUrl(accountId: string): Promise<string> {
    return (await this.#account(accountId).reconnect()).url;
  }

  /** Commits a staged Space; the refusal, or null. */
  async commit(accountId: string, stageId: string): Promise<string | null> {
    try {
      await this.#account(accountId).commitReconnect(stageId);
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  async resources(accountId: string): Promise<Array<{ urlPattern: string; title: string }>> {
    return (await this.#account(accountId).getSupportedResources()).map(r => ({ urlPattern: r.urlPattern, title: r.title }));
  }

  async describeAccount(accountId: string): Promise<string> {
    return (await this.#account(accountId).describe()).displayName ?? "";
  }

  /** Mints a binding under `name`; its capture scope, or the refusal. */
  async bind(name: string, accountId: string, url: string): Promise<{ captureScope?: GatekeeperCaptureScope } | { failed: string }> {
    try {
      const minted = await this.#account(accountId).getGatekeeperClassFor(url);
      this.#minted.set(name, minted.class as DurableObjectClass<InferCrmSpaceGatekeeper>);
      return { captureScope: minted.captureScope };
    } catch (error) {
      return { failed: messageOf(error) };
    }
  }

  #bound(name: string) {
    const cls = this.#minted.get(name);
    if (!cls) throw new Error(`No binding named ${name}.`);
    return this.ctx.facets.get<InferCrmSpaceGatekeeper>(`minted/${name}`, () => ({ class: cls }));
  }

  async session(name: string): Promise<InferCrmSession> {
    return this.#bound(name).startSession(new RpcStub(new TestApprovalQueue(this.#observations)) as never);
  }

  async describeBinding(name: string) {
    return this.#bound(name).describe();
  }

  /** Admits a collaborator; the refusal, or null. */
  async addObserver(name: string): Promise<string | null> {
    try {
      await this.#bound(name).addObserver("observer-1", new RpcStub(new TestVerifier()) as never);
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }

  async observations(): Promise<Observation[]> {
    return this.#observations;
  }

  /** Revokes the account; the failure, or null. */
  async revoke(accountId: string): Promise<string | null> {
    try {
      await this.#account(accountId).revoke();
      return null;
    } catch (error) {
      return messageOf(error);
    }
  }
}
