/** Bounded native editor adapter for the owner's version-one discovery contract. */
export type DiscoveryEditorAction =
  | { /** Read the saved definition without selecting it. */ kind: "load" }
  | { /** Explicit draft write. */ kind: "save"; /** Authored title. */ title: string;
      /** Authored purpose. */ purpose: string; /** Null means new explicit selection. */ expectedRevision: number | null }
  | { /** Request indexing of precisely this saved revision; the owner's delivery job applies it. */ kind: "index";
      /** Selected saved revision. */ revision: number; /** Selected content digest. */ digest: string;
      /** Current withdrawal/request watermark. */ generation: number }
  | { /** Remove discovery without removing the native app. */ kind: "withdraw";
      /** Current withdrawal/request watermark. */ generation: number }
  | { /** Current Space keyword-only lookup. */ kind: "search"; /** Plain query. */ query: string };

/** Public subset only; credentials and source internals never enter this response. */
export interface DiscoveryEditorEntry {
  /** Durable entry ID. */ id: string;
  /** Authored title. */ title: string;
  /** Authored purpose. */ purpose: string;
  /** Saved draft revision. */ revision: number;
  /** Saved draft digest. */ digest: string;
  /** Current generation watermark. */ generation: number;
  /** Owner's truthful publication state. */ status: string;
  /** Exact requested revision, independent from the draft. */ requestedRevision: number | null;
  /** Exact active revision, independent from the draft. */ indexedRevision: number | null;
}
/** One authorized native search result, without fabricated links. */
export interface DiscoveryKeywordResult {
  /** Durable entry identity. */ id: string;
  /** Authored title. */ title: string;
  /** Authored purpose. */ purpose: string;
  /** Active saved revision. */ revision: number;
  /** Native workspace locator; native arrival authorizes again. */ workspaceId: string;
  /** Native app locator. */ workpieceId: number;
}
/** Sanitized reply from the current person's durable owner. */
export interface DiscoveryEditorReply {
  /** Trusted native destination Space. */ spaceId: string;
  /** Durable owner's trusted environment. */ environment: string | null;
  /** Durable owner's trusted branch, if any. */ branch: string | null;
  /** Current selected app's draft, or null before explicit selection. */ entry: DiscoveryEditorEntry | null;
  /** Keyword-only result list; empty for management calls. */ results: DiscoveryKeywordResult[];
}

const integer = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

/** Reject unknown claims before any transport or side effect. Raw authored whitespace survives. */
export const validateDiscoveryEditorAction = (raw: DiscoveryEditorAction): DiscoveryEditorAction => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid discovery action.");
  const allowed: Record<string, string[]> = {load: ["kind"], save: ["kind", "title", "purpose", "expectedRevision"],
    index: ["kind", "revision", "digest", "generation"], withdraw: ["kind", "generation"], search: ["kind", "query"]};
  const fields = Object.hasOwn(allowed, raw.kind) ? allowed[raw.kind]! : null;
  if (!fields || Object.keys(raw).length !== fields.length || Object.keys(raw).some(key => !fields.includes(key)))
    throw new Error("Invalid discovery action.");
  if (raw.kind === "save" && (typeof raw.title !== "string" || raw.title.length > 120 || !raw.title.trim() ||
    typeof raw.purpose !== "string" || raw.purpose.length > 2000 || !raw.purpose.trim() ||
    (raw.expectedRevision !== null && !integer(raw.expectedRevision, 1)))) throw new Error("Invalid discovery draft.");
  if (raw.kind === "index" && (!integer(raw.revision, 1) || typeof raw.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(raw.digest))) throw new Error("Invalid discovery revision.");
  if ((raw.kind === "index" || raw.kind === "withdraw") && !integer(raw.generation, 0))
    throw new Error("Invalid discovery generation.");
  if (raw.kind === "search" && (typeof raw.query !== "string" || !raw.query.trim() || raw.query.length > 200))
    throw new Error("Invalid discovery query.");
  return raw;
};
