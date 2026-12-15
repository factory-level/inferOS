import type { BlueprintMetadata } from "@gadgets/workshop-shared/api";

/** Exact deployment/destination tuple attested by the trusted caller and checked by native storage. */
export type DiscoveryScope = {
  source_instance: string; tenant_id: string; space_id: string; environment: string; branch: string | null;
};
/** Complete immutable native source identity; only root destinations are supported. */
export type DiscoveryIdentity = {
  source: "inferos"; source_instance: string; container_key: string; object_key: string;
  target: {kind: "app" | "blueprint"; key: "root"; parameters: Record<string, never>};
};
/** Metadata-only current source grant. It conveys no capability to execute or open a source. */
export type DiscoveryTarget = DiscoveryIdentity & {
  binding_version: number; source_revision: string; title: string; audience: string;
  source_edit: boolean; source_publish: boolean; owner_label?: string | null;
};
/** Retained native-owner lifecycle state: deletion and scope cycles never reuse a prior epoch. */
export type DiscoveryBlueprintState = {
  id: string; epoch: string; version: number; retired: boolean; scope?: DiscoveryScope;
};
/** Private native ownership evidence. Published metadata must also match its source workspace. */
export type DiscoveryBlueprintOwner = {
  metadata: BlueprintMetadata; workspaceId?: string; publication?: number; epoch: string | null; version: number;
};
/** Owner-local source fence; generations are retained across deletion and response-loss retries. */
export type DiscoveryPublication = {
  id: string; workspaceId: string; generation: number; ready: boolean; revision?: string;
};
/** A source refusal carries only a public code, never native exception text or source labels. */
export class DiscoveryError extends Error {
  constructor(readonly code: "NOT_FOUND" | "AUTHORITY_UNAVAILABLE" | "BINDING_CONFLICT" |
    "UNAUTHENTICATED" | "INVALID_REQUEST" | "LIMIT_EXCEEDED", readonly bindingVersion?: number) {
    super(code);
  }
}
/** Native and destination scopes must agree in every dimension, including null branch. */
export function sameDiscoveryScope(a: DiscoveryScope, b: DiscoveryScope): boolean {
  return a.source_instance === b.source_instance && a.tenant_id === b.tenant_id && a.space_id === b.space_id &&
    a.environment === b.environment && a.branch === b.branch;
}
/** Native title only, inert and bounded; no prompts, descriptions, bindings or live data are read. */
export function discoveryTitle(title: string): string {
  return title.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "Untitled";
}
/** One root target with fixed owner-defined empty parameters; never an arbitrary route. */
export function discoveryTarget(scope: DiscoveryScope, container: string, object: string,
  kind: "app" | "blueprint", version: number, revision: string, title: string): DiscoveryTarget {
  return {source: "inferos", source_instance: scope.source_instance, container_key: container, object_key: object,
    target: {kind, key: "root", parameters: {}}, binding_version: version, source_revision: revision,
    title: discoveryTitle(title), audience: "native-source-editors", source_edit: true, source_publish: true};
}
/** Native Blueprint revision includes metadata changes, independently of immutable identity. */
export function discoveryBlueprintRevision(metadata: BlueprintMetadata): string {
  return `${metadata.commitId || "uncommitted"}.${metadata.version}.${new Date(metadata.lastUpdated).getTime()}`;
}
