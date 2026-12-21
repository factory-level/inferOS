// Test worker for the workerd suite. Re-exports the production entrypoints so miniflare can bind the
// Durable Objects, and adds the Workshop's side: a connect callback that records what it is told,
// and a hook Durable Object that plays the overseer (it mints bindings, instantiates the Space
// gatekeeper as a facet with props, and hands it an approval queue that records observations).

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
  ActionDescription, ConnectHandoff, GatekeeperCaptureScope, GatekeeperUser, ObservationDescription,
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
export type Observation = { title: string; description: string; origin?: { runId: string; callId: string } };

/** One submitted change, as the overseer would store it. */
export type Submitted = { binding: string; actionId: number; description: ActionDescription };

class TestApprovalQueue extends RpcTarget {
  constructor(private readonly log: Observation[], private readonly submitted: Submitted[], private readonly binding: string) {
    super();
  }

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    this.log.push({
      title: description.title, description: description.description ?? "",
      ...(description.origin ? { origin: description.origin } : {}),
    });
  }

  async submitAction(actionId: number, description: ActionDescription): Promise<void> {
    this.submitted.push({ binding: this.binding, actionId, description });
  }
}

/** The overseer's git cache; this gatekeeper never touches it. */
class TestGitCache extends RpcTarget {}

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
  #submitted: Submitted[] = [];
  /** Auto-approval rules a user enabled, by action kind tag. */
  readonly #rules = new Set<string>();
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
    return this.#bound(name).startSession(
      new RpcStub(new TestApprovalQueue(this.#observations, this.#submitted, name)) as never);
  }

  /** Every change submitted through `name`'s sessions, in order. */
  async submitted(name: string): Promise<Submitted[]> {
    return this.#submitted.filter(s => s.binding === name);
  }

  async autoApprovable(name: string): Promise<string[]> {
    return (await this.#bound(name).getAutoApprovableActions()).map(k => k.tag);
  }

  /** Enables an auto-approval rule for a kind, as a user with Build access would. */
  async allowRule(tag: string): Promise<void> {
    this.#rules.add(tag);
  }

  /**
   * Applies what the overseer's gate would apply without a person: a change whose description is
   * `autoApprovable` and whose kind has a rule. Anything else stays waiting. The applied ids.
   */
  async settle(name: string): Promise<number[]> {
    const applied: number[] = [];
    for (const { actionId, description } of await this.submitted(name)) {
      if (description.autoApprovable === true && description.actionKind && this.#rules.has(description.actionKind.tag)) {
        await this.#bound(name).applyAction(actionId, new RpcStub(new TestGitCache()) as never);
        applied.push(actionId);
      }
    }
    return applied;
  }

  /** A person approves one change; what the apply answered, or the error it threw. */
  async approve(name: string, actionId: number): Promise<unknown> {
    try {
      return (await this.#bound(name).applyAction(actionId, new RpcStub(new TestGitCache()) as never)) ?? null;
    } catch (error) {
      return { threw: messageOf(error) };
    }
  }

  async reject(name: string, actionId: number): Promise<void> {
    await this.#bound(name).rejectAction(actionId);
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
