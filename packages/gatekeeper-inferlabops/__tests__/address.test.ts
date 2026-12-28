import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient, MCP_PROTOCOL_VERSION } from "@gadgets/mcp-shared/client";
import {
  ADDRESS_OPERATIONS, AddressSourceDenied, type AddressAuthority, type AddressContext,
  type AddressHandlerEvent, type AddressOperation, type AddressReceipt, createAddressGatekeeper,
} from "../src/address";

const now = Date.parse("2026-12-26T01:00:00Z");
const human: AddressContext = {
  companyId: "company", spaceId: "dispatch", environment: "local", sessionId: "session-never-in-audit",
  principalId: "dispatcher", actor: "human", connectionId: "connection-b", generation: 4, turnId: "turn",
};
const agent: AddressContext = {
  ...human, actor: "agent", mode: "ask", taskId: "task", bindingGeneration: 7, runId: "child-run",
  parentRunId: "parent-run", parentCallId: "parent-call", callId: "child-call",
};
const site = { visitId: "visit", locationId: "site" };
const contact = { ...site, relationshipRevision: 3 };
const operations = Object.keys(ADDRESS_OPERATIONS) as AddressOperation[];

function authority(ctx: AddressContext): AddressAuthority {
  return {
    ...ctx, active: true, grantGeneration: 2, grantOwnerId: ctx.principalId,
    expiresAt: new Date(now + 60_000).toISOString(), grants: operations, connectionGrants: operations,
    delegatedGrants: operations.filter(op => op !== "crm.contact.read"), taskGrants: operations,
  };
}

function fixture() {
  const user = authority(human);
  const delegated = authority(agent);
  const receipts: AddressReceipt[] = [];
  const gate = createAddressGatekeeper({
    now: () => now,
    resolve: ctx => ctx.actor === "human" ? user : delegated,
    record: receipt => { receipts.push(receipt); },
  });
  const execute = vi.fn(() => ({ value: { displayName: "Alex Chen" }, revision: "2026-12-26T01:00:04.000Z" }));
  const acl = vi.fn(() => true);
  const binding = gate.register("crm.contact.read", { authorize: acl, execute });
  gate.register("crm.company.read", { authorize: () => true, execute: () => ({ value: { revision: 3 }, revision: 3 }) });
  return { gate, user, delegated, receipts, acl, execute, binding };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("address capabilities", () => {
  it("records a refused list request once, without turning capability checks into decisions", async () => {
    const viewer = authority(human);
    const events: AddressHandlerEvent[] = [], decisions: AddressReceipt[] = [];
    const gate = createAddressGatekeeper({
      now: () => now,
      resolve: () => viewer,
      record: receipt => { decisions.push(receipt); },
      observeHandler: event => { events.push(event); },
    });
    const authorize = vi.fn(() => true);
    const execute = vi.fn(() => ({ value: [], revision: "1" }));
    for (const operation of ["knowledge.read", "knowledge.search"] as const) {
      gate.register(operation, { authorize, execute });
      viewer.grants = operations.filter(name => name !== operation);
      expect(await gate.permits(human, operation)).toBe(false);
      expect(await gate.can(human, operation, {})).toBe(false);
      expect(decisions).toHaveLength(0);
      expect(events).toHaveLength(0);
      const blocked = await gate.preflightRead(human, operation);
      expect(blocked).toMatchObject({ ok: false, error: false });
      expect(decisions).toEqual([expect.objectContaining({
        operation, transport: "api", decision: "deny", source: "not-reached", reason: "principal_grant",
        actor: "human", principalId: human.principalId, turnId: human.turnId, grantGeneration: 2,
      })]);
      expect(decisions[0].callId).toBeTruthy();
      expect(events).toMatchObject([{ stage: "terminal", disposition: "before-dispatch", outcome: "denied",
        operation, decisionId: decisions[0].decisionId, callId: decisions[0].callId }]);
      viewer.grants = operations;
      expect(await gate.preflightRead(human, operation)).toBeUndefined();
      expect(decisions).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      // Passing a preflight cannot be reused as permission for a later read.
      viewer.grants = [];
      await gate.invoke(human, operation, {});
      expect(decisions[1]).toMatchObject({ operation, decision: "deny", source: "not-reached" });
      expect(decisions[1].callId).not.toBe(decisions[0].callId);
      expect(execute).not.toHaveBeenCalled();
      decisions.length = events.length = 0;
    }
  });

  it("keeps a failed authority lookup distinct from a denied grant", async () => {
    const decisions: AddressReceipt[] = [];
    const gate = createAddressGatekeeper({
      now: () => now, resolve: () => { throw new Error("private cause"); },
      record: receipt => { decisions.push(receipt); },
    });
    gate.register("knowledge.read", { authorize: () => true, execute: () => ({ value: [], revision: "1" }) });
    expect(await gate.preflightRead(human, "knowledge.read")).toMatchObject({
      ok: false, error: true, receipt: { reason: "authority_error", source: "not-reached" },
    });
    expect(JSON.stringify(decisions)).not.toContain("private cause");
    await expect(gate.preflightRead(human, "crm.company.read")).rejects.toThrow(TypeError);
    await expect(gate.preflightRead(human, "knowledge.publish")).rejects.toThrow(TypeError);
    expect(decisions).toHaveLength(1);
  });

  it("observes actual API and MCP handler entry, refusal and a late revocation without input or results", async () => {
    const user = authority(human), delegated = authority(agent);
    const events: AddressHandlerEvent[] = [], decisions: AddressReceipt[] = [];
    const gate = createAddressGatekeeper({
      now: () => now,
      resolve: ctx => ctx.actor === "human" ? user : delegated,
      record: receipt => { decisions.push(receipt); },
      observeHandler: e => { events.push(e); },
    });
    let revoke = false, veto = false;
    const execute = vi.fn(() => {
      if (revoke) delegated.bindingGeneration!++;
      return { value: { displayName: "never-publish" }, targetId: "contact-id", revision: "4" };
    });
    gate.register("crm.contact.read", { authorize: () => !veto, execute });
    gate.register("visit.read", { authorize: () => true, execute: () => {
      throw new Error("untrusted-error");
    } });
    await gate.can(human, "crm.contact.read", contact);
    expect(events).toHaveLength(0);
    await gate.invoke(agent, "crm.contact.read", contact);
    expect(events).toMatchObject([{ stage: "terminal", disposition: "before-dispatch",
      grantGeneration: 2, bindingGeneration: 7, outcome: "denied", transport: "mcp" }]);
    expect(execute).toHaveBeenCalledTimes(0);
    events.length = 0;
    await gate.invoke(human, "crm.contact.read", contact);
    expect(events.map(e => e.stage)).toEqual(["checking", "authorized", "entered", "returned",
      "checking", "authorized", "verified", "terminal"]);
    expect(events.at(-2)).toMatchObject({ target: "contact-id", revision: "4", transport: "mcp" });
    expect(events.at(-1)).toMatchObject({ outcome: "allowed", decisionId: decisions.at(-1)?.decisionId });
    expect(events.every(e => e.callId === decisions.at(-1)?.callId && Object.isFrozen(e))).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/session-never|never-publish|relationshipRevision/);
    events.length = 0;
    veto = true;
    await gate.invoke(human, "crm.contact.read", contact);
    expect(events).toMatchObject([{ stage: "checking" }, { stage: "terminal", disposition: "source", outcome: "denied" }]);
    veto = false;
    events.length = 0;
    await gate.invoke({ ...human, spaceId: "other" }, "visit.read", { visitId: "visit" });
    expect(events).toMatchObject([{ stage: "terminal", disposition: "before-dispatch", outcome: "denied" }]);
    events.length = 0;
    await gate.invoke(human, "visit.read", { visitId: "visit", question: "private-question" });
    expect(events.at(-1)).toMatchObject({ disposition: "handler", outcome: "error", transport: "api" });
    expect(JSON.stringify(events)).not.toMatch(/untrusted-error|private-question|session-never/);
    events.length = 0;
    delegated.delegatedGrants = operations;
    revoke = true;
    const result = await gate.invoke({ ...agent, callId: "late" }, "crm.contact.read", contact);
    expect(result.ok).toBe(false);
    expect(events.at(-1)).toMatchObject({ disposition: "after-return", outcome: "denied", callId: "late" });
    expect(JSON.stringify(events)).not.toMatch(/contact-id|never-publish|verified/);
  });
  it("intersects the dispatcher, personal binding and exact task, with no owner fallback", async () => {
    const { gate, delegated, execute, receipts, binding } = fixture();
    const person = await binding.invoke(human, contact);
    expect(person).toMatchObject({ ok: true, value: { displayName: "Alex Chen" } });
    expect(await gate.invoke(agent, "crm.company.read", site)).toMatchObject({ ok: true });
    expect(await gate.can(agent, "crm.contact.read", contact)).toBe(false);
    expect(await binding.invoke(agent, contact)).toMatchObject({
      ok: false, error: false, receipt: { decision: "deny", reason: "delegation", source: "not-reached" },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    delegated.delegatedGrants = [...delegated.delegatedGrants!, "crm.contact.read"];
    delegated.grantGeneration++;
    const child = await binding.invoke(agent, contact);
    expect(child).toMatchObject({
      ok: true, value: { displayName: "Alex Chen" },
      receipt: { operation: "crm.contact.read", provider: "InferCRM", transport: "mcp",
        actor: "agent", taskId: "task", runId: "child-run", callId: "child-call",
        parentRunId: "parent-run", parentCallId: "parent-call",
        source: "allow", reason: "permitted", revision: "2026-12-26T01:00:04.000Z" },
    });
    expect(await gate.current(agent, child.receipt)).toBe(true);
    expect(await gate.current(agent, { ...child.receipt })).toBe(false);
    expect(await gate.current(human, child.receipt)).toBe(false);
    delegated.taskGrants = ["crm.company.read"];
    expect(await gate.current(agent, child.receipt)).toBe(false);
    expect(await binding.invoke(agent, contact)).toMatchObject({ ok: false, receipt: { reason: "task" } });
    expect(await gate.invoke(agent, "crm.company.read", site)).toMatchObject({ ok: true });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(receipts)).not.toMatch(/Alex|Chen|displayName|session-never|relationshipRevision/);
  });

  it("speaks MCP to the native client, filters tools before listing and denies unsupported calls", async () => {
    const { gate, delegated, receipts, execute } = fixture();
    // Only the network hop is replaced. Exercise the actual server and native client framing.
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.headers.get("authorization")).toBe("Bearer single-user");
      return gate.handleMcp(agent, request);
    });
    const client = new McpClient("http://localhost/mcp", async () => "single-user", null,
      { allowInsecure: true }, "dispatch");
    expect((await client.initialize("address-test")).protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect((await client.listTools(10)).tools.map(t => t.name)).toEqual(["crm_company_get"]);
    const denied = await client.callTool("crm_contact_get", contact);
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toMatch(/Alex|dispatch|session|principal|connection|task/);
    delegated.delegatedGrants = operations;
    expect((await client.listTools(10)).tools.map(t => t.name)).toEqual(["crm_company_get", "crm_contact_get"]);
    const allowed = await client.callTool("crm_contact_get", contact);
    expect(allowed.structuredContent).toMatchObject({ value: { displayName: "Alex Chen" } });
    expect(JSON.stringify(allowed)).not.toMatch(/session|principal|connection|parent-call/);
    expect((await client.callTool("crm_contact_get", { ...contact, spaceId: "elsewhere" })).isError).toBe(true);
    expect((await client.callTool("crm_deal_update", {})).isError).toBe(true);
    expect(receipts.map(r => r.reason)).toEqual(["delegation", "permitted", "invalid_input", "unregistered"]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("uses the API registration on its own route and refuses API aliases of MCP tools", async () => {
    const { gate, receipts, execute } = fixture();
    gate.register("visit.read", {
      authorize: (ctx, input) => ctx.principalId === "dispatcher" && input.visitId === "visit",
      execute: (_ctx, input) => ({ value: { visit: input.visitId }, revision: 5, targetId: "visit" }),
    });
    const send = (name: string, space = "dispatch") => gate.handleApi(agent,
      new Request("http://localhost/api/address/operations/" + name, { method: "POST",
        headers: { "content-type": "application/json", "x-space-id": space }, body: JSON.stringify(contact) }));
    const response = await send("visit.read");
    expect(await response.json()).toMatchObject({ value: { visit: "visit" } });
    expect(receipts[0]).toMatchObject({ transport: "api", decision: "allow", target: "visit", revision: "5" });
    expect((await send("visit.read", "wrong")).status).toBe(403);
    expect((await send("crm.contact.read")).status).toBe(403);
    expect(receipts.at(-1)?.reason).toBe("unsupported");
    expect(execute).not.toHaveBeenCalled();
  });

  it("distinguishes soft disable, hard revocation, a source veto and a failed read", async () => {
    const { user, gate, execute, acl, binding } = fixture();
    user.available = false;
    expect(await gate.can(human, "crm.contact.read", contact)).toBe(false);
    const existing = await binding.invoke(human, contact);
    expect(existing.ok).toBe(true);
    user.active = false;
    expect(await gate.current(human, existing.receipt)).toBe(false);
    expect(await binding.invoke(human, contact)).toMatchObject({ ok: false, receipt: { reason: "revoked" } });
    user.active = true;
    acl.mockReturnValueOnce(false);
    expect(await binding.invoke(human, contact)).toMatchObject({
      ok: false, receipt: { decision: "deny", source: "deny", reason: "source_veto" },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockImplementationOnce(() => { throw new AddressSourceDenied(); });
    expect(await binding.invoke(human, contact)).toMatchObject({ ok: false, error: false, receipt: { source: "deny" } });
    execute.mockImplementationOnce(() => { throw new Error("secret customer record"); });
    const unavailable = await binding.invoke(human, contact);
    expect(unavailable).toMatchObject({ ok: false, error: true, receipt: { source: "error" } });
    expect(JSON.stringify(unavailable)).not.toMatch(/secret|customer record/);
  });

  it("discards stale in-flight values after a generation flip, including revoke and regrant", async () => {
    const { user, gate } = fixture();
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const read = gate.register("visit.read", { authorize: () => true, execute: async () => {
      started.resolve();
      await release.promise;
      return { value: "old-details", revision: "5" };
    } });
    const pending = read.invoke(human, {});
    await started.promise;
    user.grantGeneration += 2;
    release.resolve();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, receipt: { reason: "stale_grant" } });
    expect(result).not.toHaveProperty("value");
    expect(await read.invoke({ ...human, grantGeneration: 2 }, {})).toMatchObject({ ok: false });
  });

  it("rejects expired, stale, impersonated, mismatched and explicitly denied requests", async () => {
    const { delegated, gate, execute } = fixture();
    const grant = { ...delegated, delegatedGrants: operations };
    for (const patch of [
      { generation: 3 }, { bindingGeneration: 6 }, { taskId: undefined }, { principalId: "builder" },
      { sessionId: "other-session" }, { grantOwnerId: "owner" }, { companyId: "other" }, { spaceId: "other" },
      { connectionId: "other" }, { expiresAt: new Date(now).toISOString() }, { active: false },
      { denies: ["crm.contact.read"] }, { grants: [] }, { connectionGrants: [] }, { taskGrants: [] },
    ]) {
      Object.assign(delegated, grant, { denies: [] }, patch);
      expect((await gate.invoke(agent, "crm.contact.read", contact)).ok).toBe(false);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires separate service grants and never allows automatic approval or Ask writes", async () => {
    const { gate, delegated } = fixture();
    const execute = vi.fn(() => ({ value: true, revision: 1 }));
    const adapter = { authorize: () => true, execute };
    for (const op of ["knowledge.review", "knowledge.publish", "access.manage", "personal.consent", "visit.reschedule",
      "roads.edit", "workshop.publish"] as const) {
      gate.register(op, adapter);
      expect(await gate.invoke(agent, op, {})).toMatchObject({ ok: false, receipt: { reason: "read_only" } });
      expect(await gate.invoke({ ...human, mode: "ask" }, op, {})).toMatchObject({ ok: false });
    }
    const wiki = { ...human, actor: "wiki" as const, principalId: "wiki", sessionId: "service-session" };
    Object.assign(delegated, authority(wiki));
    gate.register("wiki.draft", adapter);
    expect(await gate.invoke(wiki, "wiki.draft", {})).toMatchObject({ ok: false, receipt: { reason: "service_grant" } });
    delegated.serviceGrants = operations;
    expect(await gate.invoke(wiki, "wiki.draft", {})).toMatchObject({ ok: true });
    delegated.grantOwnerId = human.principalId;
    expect(await gate.invoke(wiki, "wiki.draft", {})).toMatchObject({ ok: false, receipt: { reason: "grant_owner" } });
    delegated.grantOwnerId = wiki.principalId;
    expect(await gate.invoke(wiki, "knowledge.review", {})).toMatchObject({ ok: false });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("includes missing and newly registered providers in a reviewer-only role matrix", async () => {
    const { user, gate } = fixture();
    await expect(gate.inventory(human)).rejects.toThrow("denied");
    user.reviewer = true;
    const adapter = { authorize: () => true, execute: () => ({ value: 1, revision: 2 }) };
    gate.registerRead("external.style.read", "Maps", adapter);
    const rows = await gate.inventory(human, [human, agent]);
    expect(rows).toHaveLength((operations.length + 1) * 2);
    expect(rows.filter(r => r.operation === "crm.contact.read").map(r => r.reason)).toEqual(["permitted", "delegation"]);
    expect(rows.find(r => r.operation === "external.style.read")).toMatchObject({
      provider: "Maps", enabled: true, reason: "principal_grant",
    });
    expect(rows.find(r => r.operation === "model.embed")).toMatchObject({ enabled: false, disabledReason: "missing_adapter" });
    expect(() => gate.register("crm.company.read", adapter)).toThrow();
    await expect(gate.inventory(human, [{ ...agent, spaceId: "other" }])).rejects.toThrow("denied");
    expect(JSON.stringify(rows)).not.toContain(human.sessionId);
  });
});

describe("live registration and final checks", () => {
  it("merges personal and task views by connection, with no owner fallback for unknown subjects", async () => {
    const { gate, user, delegated } = fixture();
    await expect(gate.registry(human)).rejects.toThrow("denied");
    user.reviewer = true;
    user.roles = ["dispatcher"];
    delegated.roles = ["dispatcher"];
    const review = await gate.registry(human, [human, agent]);
    expect(review.routes).toHaveLength(operations.length);
    expect(review.routes.find(row => row.operation === "crm.company.read")).toMatchObject({
      enabled: true, transport: "mcp", grantOwner: human.principalId, tool: "crm_company_get",
      roles: ["agent", "dispatcher", "human"],
    });
    expect(review.routes.find(row => row.operation === "crm.contact.read")?.roles).toEqual(["dispatcher", "human"]);
    expect(review.routes.find(row => row.operation === "model.complete")).toMatchObject({
      enabled: false, disabledReason: "missing_adapter", roles: [],
    });
    expect(JSON.stringify(review)).not.toMatch(/session|runId|taskId|grants/);
    await expect(gate.registry(human, [{ ...agent, sessionId: "not-this-task" }])).rejects.toThrow("Unverified");
    delegated.delegatedGrants = operations;
    expect((await gate.registry(human, [human, agent])).routes.find(row =>
      row.operation === "crm.contact.read")?.roles).toContain("agent");
  });

  it("checks every registered provider and transport against the same isolated policy conditions", async () => {
    const added = "basemap.read";
    const names = [...operations, added];
    const subjects: AddressContext[] = [
      human, { ...human, actor: "wiki", principalId: "wiki", connectionId: "wiki-connection" },
      { ...human, actor: "service", principalId: "service", connectionId: "service-connection" },
    ];
    const states = new Map(subjects.map(ctx => [ctx.actor, {
      ...authority(ctx), grantOwnerId: ctx.principalId, grants: names, connectionGrants: names, serviceGrants: names,
      reviewer: ctx.actor === "human",
    }]));
    const decisions: AddressReceipt[] = [];
    const gate = createAddressGatekeeper({
      now: () => now, resolve: ctx => states.get(ctx.actor) ?? null,
      record: receipt => { decisions.push(receipt); },
    });
    let veto = false;
    const execute = vi.fn(() => ({ value: "private", revision: 1 }));
    const adapter = { authorize: () => !veto, execute };
    for (const name of operations) gate.register(name, adapter);
    const original = await gate.registry(human, subjects);
    gate.registerRead(added, "Basemap", adapter);
    const registry = await gate.registry(human, subjects);
    expect(registry.routes.length - original.routes.length).toBe(subjects.length);
    const routes = registry.routes.filter(row => row.enabled);
    expect(new Set(routes.map(row => row.operation))).toEqual(new Set(names));
    expect(new Set(routes.map(row => row.transport))).toEqual(new Set(["api", "mcp"]));
    for (const row of routes) {
      const who = subjects.find(subject => subject.connectionId === row.connectionId)!;
      const state = states.get(who.actor)!;
      const input = row.operation === "crm.contact.read" ? contact : site;
      const invoke = (ctx = who) => gate.invoke(ctx, row.operation, input);
      expect(await invoke()).toMatchObject({ ok: true, receipt: { provider: row.provider, transport: row.transport,
        operation: row.operation, effect: row.effect, source: "allow", decision: "allow", revision: "1" } });
      expect(await invoke({ ...who, spaceId: "elsewhere" })).toMatchObject({ ok: false, receipt: { reason: "scope" } });
      const originalState = { ...state };
      for (const [reason, change] of [
        ["principal_grant", { grants: [] }], ["connection_grant", { connectionGrants: [] }],
        ["explicit_deny", { denies: [row.operation] }], ["expired", { expiresAt: new Date(now).toISOString() }],
        ["revoked", { active: false }], ["stale_connection", { generation: who.generation + 1 }],
      ] as const) {
        Object.assign(state, change);
        expect(await invoke()).toMatchObject({ ok: false, receipt: { decision: "deny", reason, source: "not-reached" } });
        Object.assign(state, originalState, { denies: [] });
      }
      veto = true;
      expect(await invoke()).toMatchObject({ ok: false, receipt: { reason: "source_veto", source: "deny" } });
      veto = false;
      expect(await gate.invoke(who, row.operation + ".write", input)).toMatchObject({
        ok: false, receipt: { operation: "unregistered", reason: "unregistered" },
      });
    }
    expect(execute).toHaveBeenCalledTimes(routes.length);
    expect(decisions).toHaveLength(routes.length * 10);
    expect(JSON.stringify(decisions)).not.toContain("private");
  });

  it("matches independently observed routes, including source vetoes, uncovered calls and missing decisions", async () => {
    const { gate, user, receipts, acl } = fixture();
    user.reviewer = true;
    const observed = [];
    for (const operation of ["crm.company.read", "crm.contact.read", "crm.contact.read"]) {
      const callId = crypto.randomUUID();
      observed.push({
        companyId: human.companyId, spaceId: human.spaceId, environment: human.environment, callId,
        connectionId: human.connectionId, generation: human.generation, turnId: human.turnId, actor: human.actor,
        principalId: human.principalId, provider: "InferCRM", operation, transport: "mcp" as const, effect: "read",
      });
      if (observed.length === 3) acl.mockReturnValueOnce(false);
      await gate.invoke({ ...human, callId }, operation, operation === "crm.company.read" ? site : contact);
    }
    expect(await gate.reconcile(human, [human], observed, receipts)).toMatchObject({
      complete: true, matchedRoutes: 2, missing: 0, vetoes: 1,
    });
    const unknown = { ...observed[0]!, operation: "sensitive@unknown", callId: "unseen" };
    const bad = await gate.reconcile(human, [human], [...observed, unknown], receipts.slice(1));
    expect(bad).toMatchObject({ complete: false, unmapped: 1, missing: 2 });
    expect(JSON.stringify(bad)).not.toContain("sensitive");
    expect(await gate.reconcile(human, [human], observed, [...receipts, receipts[0]!])).toMatchObject({
      complete: false, duplicates: 1,
    });
    gate.registerRead("font.read", "Maps", { authorize: () => true, execute: () => ({ value: 1, revision: "v1" }) });
    user.grants = [...user.grants, "font.read"];
    user.connectionGrants = [...user.connectionGrants, "font.read"];
    const expanded = await gate.reconcile(human, [human], observed, receipts);
    expect(expanded.complete).toBe(false);
    expect(expanded.untested.map(row => row.operation)).toEqual(["font.read"]);
  });

  it("permits exactly the human Ask startup actions and blocks operator changes even with all grants", async () => {
    const { gate } = fixture();
    const ask = { ...human, mode: "ask" as const };
    const execute = vi.fn(() => ({ value: true, revision: 1 }));
    for (const operation of operations) {
      if (["read", "discover"].includes(ADDRESS_OPERATIONS[operation].effect)) continue;
      gate.register(operation, { authorize: () => true, execute });
      const mayStart = operation === "personal.prepare" || operation === "agent.investigate";
      expect((await gate.invoke(ask, operation, {})).ok).toBe(mayStart);
      expect((await gate.invoke(agent, operation, {})).ok).toBe(false);
    }
    expect(execute).toHaveBeenCalledTimes(2);
    expect((await gate.invoke(human, "personal.consent", {})).ok).toBe(true);
    expect((await gate.invoke({ ...human, taskId: "task-1" }, "personal.consent", {})).ok).toBe(false);
    expect((await gate.invoke(human, "crm.primary.edit", {})).ok).toBe(true);
    expect((await gate.invoke(human, "events.receive", {})).ok).toBe(false);
  });

  it("fences revocation during source checks and immediately before changes", async () => {
    const { gate, user, receipts, acl, binding } = fixture();
    const read = await binding.invoke(human, contact);
    expect(await gate.current(human, receipts[0]!)).toBe(false);
    expect(await gate.current({ ...human, grantGeneration: 99 }, read.receipt)).toBe(false);
    acl.mockImplementationOnce(() => { user.grantGeneration++; return true; });
    expect(await gate.current(human, read.receipt)).toBe(false);
    acl.mockImplementationOnce(() => { user.grantGeneration++; return true; });
    expect(await gate.can(human, "crm.contact.read", contact)).toBe(false);
    let writes = 0;
    gate.register("visit.reschedule", {
      authorize: () => true,
      async execute(_ctx, _input, call) {
        user.active = false;
        await call.assertCurrent();
        writes++;
        return { value: true, revision: 6 };
      },
    });
    expect(await gate.invoke(human, "visit.reschedule", {})).toMatchObject({
      ok: false, receipt: { reason: "revoked", source: "allow" },
    });
    expect(writes).toBe(0);
  });

  it("rejects caller-selected identity, non-reference results, and audit failures without disclosure", async () => {
    const { gate, receipts } = fixture();
    const execute = vi.fn(() => ({ value: "content", revision: "alice@example.test" }));
    gate.register("answer.read", { authorize: () => true, execute });
    const response = await gate.handleApi(human, new Request("http://localhost/api/address/operations/answer.read", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "service", principalId: "someone-else", turnId: "stolen" }),
    }));
    expect(response.status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
    expect(await gate.invoke(human, "answer.read", {})).toMatchObject({ ok: false, receipt: { reason: "invalid_result" } });
    expect(JSON.stringify(receipts)).not.toMatch(/someone-else|stolen|alice|content/);
    const broken = createAddressGatekeeper({
      resolve: () => null, record: () => { throw new Error("secret trace backend"); },
    });
    await expect(broken.invoke(human, "unknown", {})).rejects.toThrow(/^Decision recording failed\.$/);
  });

  it("never records an allow for an unencodable or oversized wire response", async () => {
    const receipts: AddressReceipt[] = [];
    const gate = createAddressGatekeeper({
      now: () => now, resolve: () => authority(human), record: receipt => { receipts.push(receipt); },
    });
    gate.register("crm.company.read", {
      authorize: () => true, execute: () => ({ value: { private: "x".repeat(1_048_576) }, revision: 2 }),
    });
    gate.register("visit.read", {
      authorize: () => true, execute: () => ({ value: { unsupported: 2n }, revision: 2 }),
    });
    const mcp = await gate.invoke(human, "crm.company.read", site);
    expect(mcp).toMatchObject({ ok: false, error: true, receipt: { reason: "invalid_result" } });
    const api = await gate.handleApi(human, new Request("http://localhost/api/address/operations/visit.read", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(site),
    }));
    expect(api.status).toBe(503);
    expect(receipts.map(receipt => receipt.decision)).toEqual(["deny", "deny"]);
    expect(JSON.stringify(receipts)).not.toMatch(/private|unsupported/);
  });
});
