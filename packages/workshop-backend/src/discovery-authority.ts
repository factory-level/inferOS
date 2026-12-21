import { z } from "zod";
import { isValidSubject, subjectAccountName } from "./account-subject";
import { DiscoveryError, discoveryBlueprintRevision, type DiscoveryScope, type DiscoveryTarget } from "./discovery-native";
import { discoveryBody, discoveryDigest, discoveryJson, signDiscovery, verifyDiscovery } from "./discovery-wire";

const key = z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
  .refine(value => !["constructor", "prototype", "__proto__"].includes(value));
const scopeFields = {tenant_id: key, space_id: key, environment: key, branch: key.nullable()};
const root = z.object({kind: z.enum(["app", "blueprint"]), key: z.literal("root"), parameters: z.object({}).strict()}).strict();
const identity = z.object({source: z.literal("inferos"), source_instance: key, container_key: key,
  object_key: key, target: root}).strict();
const gadgetKey = key.regex(/^[0-9a-f]{64}\.(?:0|[1-9][0-9]*)$/).refine(value => Number.isSafeInteger(Number(value.split(".")[1])));
const blueprintKey = key.regex(/^[0-9a-f]{32}$/);
const common = {v: z.literal(1), source_instance: key};
const inventory = z.object({...common, action: z.literal("inventory"), gadget_keys: z.array(gadgetKey).max(20),
  blueprint_keys: z.array(blueprintKey).max(20)}).strict().refine(value =>
  value.gadget_keys.length + value.blueprint_keys.length <= 20 &&
  new Set(value.gadget_keys).size === value.gadget_keys.length && new Set(value.blueprint_keys).size === value.blueprint_keys.length);
const operation = z.object({...common, action: z.enum(["edit", "submit", "withdraw"]),
  selection: z.object({object_key: key, target: root}).strict(), persisted_identity: identity.nullable()}).strict()
  .refine(value => (value.action === "edit" || value.persisted_identity !== null) &&
    (value.selection.target.kind === "app" ? gadgetKey : blueprintKey).safeParse(value.selection.object_key).success);
const binding = z.object({...common, action: z.literal("bind-blueprint"), blueprint_key: blueprintKey,
  expected_binding_version: z.number().int().nonnegative().safe()}).strict();
// Read requests contain persisted identities, never authoring locators or an asserted owner.
const visibility = z.object({...common, action: z.enum(["visibility", "open"]),
  identities: z.array(identity.extend({binding_version: z.number().int().positive().safe()})).min(1).max(20),
}).strict().refine(value => new Set(value.identities.map(item => JSON.stringify(item))).size === value.identities.length);
const claimFields = {iss: z.string(), aud: z.string(), iat: z.number().int().safe(), exp: z.number().int().safe(),
  jti: z.string().uuid(), viewer: z.object({issuer: z.string(), subject: z.string()}).strict(),
  ...scopeFields, request_digest: z.string().regex(/^[0-9a-f]{64}$/)};
const claimsSchema = z.object(claimFields).strict();
const bindingClaimsSchema = z.object({...claimFields, destination_write: z.literal(true)}).strict();
const configSchema = z.object({issuer: z.string(), sourceIssuer: z.string(), viewerIssuer: z.string(),
  sourceInstance: key, proofOrigin: z.string(), ownerKey: key, audience: z.string().min(1).max(255),
  bindingAudience: z.string().min(1).max(255), proofAudience: z.string().min(1).max(255),
  /** FAC-480: audience of invalidation signals sent to InferOps. Unset: no signal is recorded. */
  signalAudience: z.string().min(1).max(255).optional(),
  tenantId: key, environment: key, branch: key.nullable(), spaceIds: z.array(key).min(1).max(256),
  allowLocal: z.boolean().optional()}).strict();
const targetSchema = identity.extend({binding_version: z.number().int().positive().safe(),
  source_revision: z.string().max(128), title: z.string().min(1).max(120), audience: z.string().max(200),
  source_edit: z.literal(true), source_publish: z.boolean(), owner_label: z.string().max(120).nullable().optional()});
type Config = z.infer<typeof configSchema>;
type Claims = z.infer<typeof claimsSchema>;

function configured(env: Cloudflare.Env): {config: Config; secret: string} {
  try {
    const config = configSchema.parse(typeof env.DISCOVERY_AUTHORITY === "string"
      ? discoveryJson(env.DISCOVERY_AUTHORITY) : env.DISCOVERY_AUTHORITY);
    for (const origin of [config.issuer, config.sourceIssuer, config.viewerIssuer, config.proofOrigin]) {
      const url = new URL(origin);
      if (url.origin !== origin || url.username || url.password || !(url.protocol === "https:" ||
          (config.allowLocal && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))))
        throw new Error("Invalid origin");
    }
    const audiences = [config.audience, config.bindingAudience, config.proofAudience, config.signalAudience].filter(Boolean);
    if (new Set(audiences).size !== audiences.length) throw new Error("Invalid audiences");
    const secret = env.DISCOVERY_AUTHORITY_SECRET;
    if (!secret || !/^[A-Za-z0-9_-]{43}$/.test(secret) || Buffer.from(secret, "base64url").length !== 32 ||
        Buffer.from(secret, "base64url").toString("base64url") !== secret) throw new Error("Invalid key");
    return {config, secret};
  } catch { throw new DiscoveryError("AUTHORITY_UNAVAILABLE"); }
}

/** Trusted deployment instance for the browser bridge; never accepted from a browser claim. */
export function discoveryEditorInstance(env: Cloudflare.Env): string {
  return configured(env).config.sourceInstance;
}

/**
 * Why InferOps must stop showing a workspace's discovery entries, or (`objectKeys`, `deleted`)
 * only the named apps' entries. Ops checks and fences each.
 */
export type DiscoverySignalReason = "deleted" | "unlinked" | "space_moved";

/**
 * The exact signed body for one source change, or null when this deployment sends no signals
 * (no discovery authority, no signal audience, or a Space this deployment does not serve). Built
 * when the change is recorded so a retry resends identical bytes under one `signal_id`.
 */
export function discoverySignalBody(env: Cloudflare.Env, change: {workspaceId: string; spaceId: string;
  reason: DiscoverySignalReason; validFromBindingVersion: number | null; objectKeys?: string[]}): string | null {
  let config: Config;
  try { config = configured(env).config; } catch { return null; }
  if (!config.signalAudience || !config.spaceIds.includes(change.spaceId)) return null;
  return JSON.stringify({v: 1, action: "invalidate", signal_id: crypto.randomUUID(), source_instance: config.sourceInstance,
    scope: {tenant_id: config.tenantId, space_id: change.spaceId, environment: config.environment, branch: config.branch},
    reason: change.reason, container_key: change.workspaceId, object_keys: change.objectKeys ?? null,
    valid_from_binding_version: change.validFromBindingVersion});
}

/**
 * Send one recorded signal to the owner's InferOps under a fresh 30-second assertion bound to its
 * bytes. `done`: InferOps applied it, or does not serve that scope (404), so nothing is left to
 * suppress there. `retry`: anything else. Read-time source checks keep suppressing meanwhile.
 */
export async function sendDiscoverySignal(env: Cloudflare.Env, body: string, signal: AbortSignal): Promise<"done" | "retry"> {
  let config: Config, secret: string;
  try { ({config, secret} = configured(env)); } catch { return "retry"; }
  if (!config.signalAudience) return "retry";
  const now = Math.floor(Date.now() / 1000);
  const token = signDiscovery(secret, {iss: config.sourceIssuer, aud: config.signalAudience,
    iat: now, exp: now + 30, jti: crypto.randomUUID(), request_digest: discoveryDigest(body)});
  try {
    const response = await fetch(`${config.proofOrigin}/knowledge/discovery-source-signals/${encodeURIComponent(config.ownerKey)}`,
      {method: "POST", headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
        body, redirect: "manual", signal});
    await response.body?.cancel();
    return response.status === 200 || response.status === 404 ? "done" : "retry";
  } catch { return "retry"; }
}

async function centralProof(config: Config, secret: string, claims: Claims, signal: AbortSignal): Promise<void> {
  const body = JSON.stringify({v: 1, jti: claims.jti, request_digest: claims.request_digest});
  const now = Math.floor(Date.now() / 1000);
  const token = signDiscovery(secret, {iss: config.sourceIssuer, aud: config.proofAudience,
    iat: now, exp: now + 30, jti: crypto.randomUUID(), request_digest: discoveryDigest(body)});
  const response = await fetch(`${config.proofOrigin}/knowledge/discovery-authority-proofs/${encodeURIComponent(config.ownerKey)}`,
    {method: "POST", headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
      // workerd rejects redirect:error; manual plus the status gate below never follows a redirect.
      body, redirect: "manual", signal});
  if (response.status === 404) throw new DiscoveryError("NOT_FOUND");
  if (!response.ok) throw new DiscoveryError("AUTHORITY_UNAVAILABLE");
  try {
    z.object({v: z.literal(1), jti: z.literal(claims.jti), request_digest: z.literal(claims.request_digest),
      allowed: z.literal(true)}).strict().parse(discoveryJson(await discoveryBody(response.body, 65536, signal)));
  } catch { throw new DiscoveryError("AUTHORITY_UNAVAILABLE"); }
}

function json(value: unknown, status = 200): Response {
  const body = JSON.stringify(value);
  if (new TextEncoder().encode(body).byteLength > 65536) throw new DiscoveryError("AUTHORITY_UNAVAILABLE");
  return new Response(body, {status, headers: {"content-type": "application/json", "cache-control": "no-store"}});
}

/** Pure authority transport and explicit owner binding, isolated from ordinary request recovery. */
export async function handleDiscoveryRequest(req: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
  const controller = new AbortController();
  const deadline = Date.now() + 8000;
  const timer = setTimeout(() => controller.abort(), 8000);
  const abortRequest = () => controller.abort();
  req.signal.addEventListener("abort", abortRequest, {once: true});
  if (req.signal.aborted) controller.abort();
  const work = async (): Promise<Response> => {
    controller.signal.throwIfAborted();
    const {config, secret} = configured(env);
    if (req.method !== "POST" || new URL(req.url).search) throw new DiscoveryError("INVALID_REQUEST");
    const isBinding = new URL(req.url).pathname === "/api/discovery-bindings/v1";
    let claims: Claims;
    try {
      const auth = req.headers.get("authorization");
      if (!auth?.startsWith("Bearer ")) throw new Error("Missing assertion");
      claims = (isBinding ? bindingClaimsSchema : claimsSchema).parse(verifyDiscovery(auth.slice(7), secret));
      const now = Math.floor(Date.now() / 1000);
      if (claims.iss !== config.issuer || claims.aud !== (isBinding ? config.bindingAudience : config.audience) ||
          claims.viewer.issuer !== config.viewerIssuer || !isValidSubject(claims.viewer) ||
          claims.tenant_id !== config.tenantId || !config.spaceIds.includes(claims.space_id) ||
          claims.environment !== config.environment || claims.branch !== config.branch ||
          claims.exp <= claims.iat || claims.exp - claims.iat > 30 || claims.iat > now + 2 ||
          claims.iat < now - 30 || claims.exp <= now) throw new Error("Invalid claims");
    } catch { throw new DiscoveryError("UNAUTHENTICATED"); }
    const bytes = await discoveryBody(req.body, 16384, controller.signal);
    if (discoveryDigest(bytes) !== claims.request_digest) throw new DiscoveryError("UNAUTHENTICATED");
    let input: z.infer<typeof inventory> | z.infer<typeof operation> | z.infer<typeof binding> | z.infer<typeof visibility>;
    try { input = (isBinding ? binding : z.union([inventory, operation, visibility])).parse(discoveryJson(bytes)); }
    catch { throw new DiscoveryError("INVALID_REQUEST"); }
    if (input.source_instance !== config.sourceInstance) throw new DiscoveryError("NOT_FOUND");
    const scope: DiscoveryScope = {source_instance: config.sourceInstance, tenant_id: claims.tenant_id,
      space_id: claims.space_id, environment: claims.environment, branch: claims.branch};
    await centralProof(config, secret, claims, controller.signal);
    controller.signal.throwIfAborted();
    const profileId = subjectAccountName(claims.viewer);
    const user = ctx.exports.UserDurableObject.getByName(profileId);
    const known = (await user.whoamiIfExists())?.id === profileId;
    // FAC-487 finding 9: a centrally proven Space member who has never opened InferOS may see no
    // InferOS target. A read answers that exactly as it answers a known viewer with no access (an
    // empty target list), so it is neither an outage nor a way to tell the two apart. Enumeration,
    // authoring and binding still refuse an unknown viewer.
    if (!known && !("identities" in input)) throw new DiscoveryError("NOT_FOUND");
    if ("identities" in input && !known) {
      controller.signal.throwIfAborted();
      return json({v: 1, source_instance: config.sourceInstance,
        scope: {tenant_id: scope.tenant_id, space_id: scope.space_id, environment: scope.environment, branch: scope.branch}, targets: []});
    }
    if ("identities" in input) {
      const candidates: DiscoveryTarget[] = [];
      const groups = new Map<string, number[]>();
      for (const item of input.identities) {
        if (item.source_instance !== config.sourceInstance) continue;
        if (item.target.kind === "app" && gadgetKey.safeParse(item.object_key).success) {
          const [workspace, gadget] = item.object_key.split(".");
          if (workspace !== item.container_key) continue;
          groups.set(workspace, [...new Set([...(groups.get(workspace) ?? []), Number(gadget)])]);
        }
      }
      // One pure native batch per workspace. No normal open, recovery or observer path.
      for (const [workspace, gadgets] of groups) {
        controller.signal.throwIfAborted();
        const found = await ctx.exports.OverseerDurableObject.get(
          ctx.exports.OverseerDurableObject.idFromString(workspace)).getDiscoveryGadgets(profileId, scope, gadgets, true);
        if (!Array.isArray(found)) throw new DiscoveryError(found.error);
        candidates.push(...found);
      }
      for (const item of input.identities.filter(item => item.target.kind === "blueprint")) {
        controller.signal.throwIfAborted();
        const ownerKey = /^bp\.([0-9a-f]{64})\.[0-9a-f]{32}$/.exec(item.container_key)?.[1];
        if (!ownerKey || item.source_instance !== config.sourceInstance || !blueprintKey.safeParse(item.object_key).success) continue;
        const nativeOwner = ctx.exports.UserDurableObject.get(ctx.exports.UserDurableObject.idFromString(ownerKey));
        const nativeProfile = await nativeOwner.whoamiIfExists();
        if (!nativeProfile) continue;
        const owner = await nativeOwner.getDiscoveryBlueprintOwner(nativeProfile.id, item.object_key);
        if (!owner) continue;
        const revision = discoveryBlueprintRevision(owner.metadata);
        if (owner.workspaceId) {
          const proof = await ctx.exports.OverseerDurableObject.get(ctx.exports.OverseerDurableObject.idFromString(owner.workspaceId))
            .verifyDiscoveryBlueprint(ownerKey, item.object_key, revision);
          if (proof && typeof proof === "object") throw new DiscoveryError(proof.error);
          if (proof === null || proof !== owner.publication) continue;
        }
        // Native published/uploaded Blueprints are publicly readable templates, not installed
        // Gadgets. Their independent owner binding and publication fence still govern discovery.
        const target = await nativeOwner.getDiscoveryBlueprintTarget(nativeProfile.id, item.object_key, scope,
          owner.epoch, revision, owner.publication);
        if (target) candidates.push(target);
      }
      controller.signal.throwIfAborted();
      const targets = candidates.filter(target => input.identities.some(item =>
        item.source_instance === target.source_instance && item.container_key === target.container_key &&
        item.object_key === target.object_key && item.target.kind === target.target.kind &&
        item.binding_version === target.binding_version)).map(target => ({source: target.source,
          source_instance: target.source_instance, container_key: target.container_key, object_key: target.object_key,
          target: target.target, binding_version: target.binding_version, source_revision: target.source_revision}));
      return json({v: 1, source_instance: config.sourceInstance,
        scope: {tenant_id: scope.tenant_id, space_id: scope.space_id, environment: scope.environment, branch: scope.branch}, targets});
    }
    const blueprint = async (id: string) => {
      const owner = await user.getDiscoveryBlueprintOwner(profileId, id);
      if (!owner) return null;
      const revision = discoveryBlueprintRevision(owner.metadata);
      if (owner.workspaceId) {
        const current = await ctx.exports.OverseerDurableObject.get(
          ctx.exports.OverseerDurableObject.idFromString(owner.workspaceId)).verifyDiscoveryBlueprint(user.id.toString(), id, revision);
        if (current && typeof current === "object") throw new DiscoveryError(current.error);
        if (current === null || current !== owner.publication) return null;
      }
      return {owner, revision};
    };
    if (input.action === "bind-blueprint") {
      const proof = await blueprint(input.blueprint_key);
      if (!proof) throw new DiscoveryError("NOT_FOUND");
      controller.signal.throwIfAborted();
      const version = await user.bindDiscoveryBlueprint(profileId, input.blueprint_key, scope,
        input.expected_binding_version, proof.owner.epoch, proof.revision, deadline, proof.owner.publication);
      if (typeof version !== "number") {
        if ("error" in version) throw new DiscoveryError(version.error);
        throw new DiscoveryError("BINDING_CONFLICT", version.conflict);
      }
      return json({v: 1, source_instance: config.sourceInstance, blueprint_key: input.blueprint_key,
        space_id: scope.space_id, binding_version: version});
    }
    const lookup = async (kind: "app" | "blueprint", object: string): Promise<DiscoveryTarget | null> => {
      controller.signal.throwIfAborted();
      if (kind === "app") {
        const [container, gadget] = object.split(".");
        const target = await ctx.exports.OverseerDurableObject.get(ctx.exports.OverseerDurableObject.idFromString(container))
          .getDiscoveryGadget(profileId, scope, Number(gadget));
        if (target && "error" in target) throw new DiscoveryError(target.error);
        return target;
      }
      const proof = await blueprint(object);
      return proof ? user.getDiscoveryBlueprintTarget(profileId, object, scope, proof.owner.epoch, proof.revision, proof.owner.publication) : null;
    };
    let targets: DiscoveryTarget[];
    if (input.action === "inventory") {
      const locators = [...input.gadget_keys.map(object => ({kind: "app" as const, object})),
        ...input.blueprint_keys.map(object => ({kind: "blueprint" as const, object}))];
      const results: (DiscoveryTarget | null)[] = Array.from({length: locators.length}, () => null);
      let next = 0;
      await Promise.all(Array.from({length: Math.min(4, locators.length)}, async () => {
        while (next < locators.length) {
          const index = next++; const locator = locators[index];
          results[index] = await lookup(locator.kind, locator.object);
        }
      }));
      targets = results.filter((target): target is DiscoveryTarget => target !== null);
    } else {
      const target = await lookup(input.selection.target.kind, input.selection.object_key);
      const old = input.persisted_identity;
      if (!target || (old && (old.source_instance !== target.source_instance || old.container_key !== target.container_key ||
          old.object_key !== target.object_key || old.target.kind !== target.target.kind)) ||
          (input.action !== "edit" && !target.source_publish)) throw new DiscoveryError("NOT_FOUND");
      targets = [target];
    }
    controller.signal.throwIfAborted();
    const checked = z.array(targetSchema).max(20).parse(targets);
    return json({v: 1, source_instance: config.sourceInstance,
      scope: {tenant_id: scope.tenant_id, space_id: scope.space_id, environment: scope.environment, branch: scope.branch}, targets: checked});
  };
  try {
    return await Promise.race([work().then(response => {
      controller.signal.throwIfAborted();
      if (Date.now() >= deadline) throw new DiscoveryError("AUTHORITY_UNAVAILABLE");
      return response;
    }), new Promise<never>((_, reject) => {
      if (controller.signal.aborted) { reject(new DiscoveryError("AUTHORITY_UNAVAILABLE")); return; }
      controller.signal.addEventListener("abort", () => reject(new DiscoveryError("AUTHORITY_UNAVAILABLE")), {once: true});
    })]);
  } catch (error) {
    const known = error instanceof DiscoveryError ? error : new DiscoveryError("AUTHORITY_UNAVAILABLE");
    const status = {UNAUTHENTICATED: 401, NOT_FOUND: 404, INVALID_REQUEST: 422, LIMIT_EXCEEDED: 422,
      AUTHORITY_UNAVAILABLE: 503, BINDING_CONFLICT: 409}[known.code];
    return json({v: 1, error: {code: known.code,
      ...(known.code === "BINDING_CONFLICT" ? {binding_version: known.bindingVersion} : {})}}, status);
  } finally { clearTimeout(timer); req.signal.removeEventListener("abort", abortRequest); }
}
