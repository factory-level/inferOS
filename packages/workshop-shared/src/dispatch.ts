/** The closed, read-only vocabulary of the route renderer. It has no executable slots. */
export interface WidgetDefinition {
  /** The authorized host chooses the renderer implementation. */
  renderer: "route.v1";
  /** Native Gadget title. */
  appTitle: string;
  /** Heading rendered identically in the app and embedded widget. */
  title: string;
  /** General description of the task, independent of any current records. */
  purpose: string;
  /** Location alternatives and local departure time. */
  inputs: ["address", "savedPin", "departure"];
  /** Each operation requires its own fresh grant. */
  reads: ["location.resolve", "visit.read", "roads.read", "route.compute", "map.tile"];
  /** Permitted map content. */
  layers: ["basemap", "route", "destination"];
  /** A user selection, never an action against a source. */
  events: ["selectLocation"];
  /** The host validates data against this result schema. */
  result: "route.v1";
  /** Author-controlled presentation interpreted only by trusted renderers. */
  layout: {
    margin: "inline" | "badge-above" | "badge-below";
    detour: "standard" | "highlight";
    marginLabel: string;
    routeLabel: string;
    mapHeight: "compact" | "standard" | "tall";
  };
}

/** Immutable locator. This is a comparison token and grants no authority. */
export interface WidgetRef {
  /** Native Gadget locator. */
  appId: string;
  /** Stable identity of the child. */
  widgetId: string;
  /** Monotone paired publication version. */
  version: number;
  /** SHA-256 of the exact canonical widget publication. */
  digest: string;
  /** SHA-256 of the native app release pointing at the child. */
  appDigest: string;
}

/** Reference returned by app-only discovery. No child identity is disclosed. */
export type AppRef = Pick<WidgetRef, "appId" | "version" | "appDigest">;

/** Public app summary. The child locator requires separate consent and a current grant. */
export type AppOverview = AppRef & { title: string; widget: WidgetRef | null };

/** Verified definition for an independently authorized renderer. */
export type PublishedWidget = WidgetRef & { definition: WidgetDefinition };

/** Independent discoverability of an app or its widget. */
export interface WorkshopSelection {
  /** Explicit consent for this release. */
  selected: boolean;
  /** Durable sequence for stale selections and notifications. */
  generation: number;
  /** Tombstone requiring a new publication to restore availability. */
  withdrawn: boolean;
}

/** Native release receipt with current discovery choices, separate from semantic readiness. */
export type WorkshopRelease = PublishedWidget & {
  ownerId: string;
  sequence: number;
  publishedAt: string;
  audience: { companyId: string; spaceId: string; environment: "local" };
  app: WorkshopSelection;
  widget: WorkshopSelection;
};

/** WGS84 in GeoJSON order. */
export type Point = [longitude: number, latitude: number];

/** A directed, independently editable segment. Active intervals are half-open UTC ranges. */
export interface RoadEdge {
  /** Stable segment identity. */
  id: string;
  /** Source label, unrelated to the basemap. */
  name: string;
  /** Starting node or Location identity. */
  from: string;
  /** Ending node or Location identity. */
  to: string;
  /** Positive duration in minutes. */
  minutes: number;
  /** Ordered line including both node coordinates. */
  points: Point[];
  /** Inclusive start, null for no lower bound. */
  activeFrom: string | null;
  /** Exclusive end, null for no upper bound. */
  activeUntil: string | null;
  /** Current operational closure of this directed edge. */
  closed: boolean;
}

/** Native source creation data, independent of Gadgets and visits. */
export type RoadSeed = { networkId: string; jurisdictionId: string; edges: RoadEdge[] };

/** A current read. Presenting an older Open handle requires a new authorized lookup. */
export type RoadNetwork = RoadSeed & {
  revision: number;
  crs: "EPSG:4326";
  readAt: string;
  open: { networkId: string; revision: number };
  digest: string;
};

/** A reference to a permitted saved Location. */
export type SavedPinRef = { id: string; revision: string; point: Point };
/** A saved Location with the display label from its authorized source. */
export type SavedPin = SavedPinRef & { label: string };

/** Local HH:mm tomorrow. The server resolves the crew's yard and effective business date. */
export type PreviewInput = { departure: string; origin?: string } &
  ({ address: string; point?: never; savedPin?: never }
   | { point: Point; address?: never; savedPin?: never }
   | { savedPin: SavedPinRef; address?: never; point?: never });

/** Geometry from a scoped route read. */
export type Segment = Pick<RoadEdge, "id" | "name" | "points">;

/** Fresh route and appointment computed from current source reads, all timestamps in UTC. */
export interface RoutePreview {
  /** Authorized yard. */
  originName: string;
  /** Verified yard point. */
  originPoint: Point;
  /** Verified Location identity. */
  locationId: string;
  /** Decimal source revision verified along with the saved coordinates. */
  locationRevision: string;
  /** Verified Location label. */
  locationName: string;
  /** Saved point on the Location. */
  point: Point;
  /** Appointment identity. */
  visitId: string;
  /** Revision read from the visit provider. */
  visitRevision: number;
  /** Planned visit start. */
  appointment: string;
  /** Name of the computed route. */
  name: string;
  /** Resolved departure. */
  departure: string;
  /** Computed arrival. */
  arrival: string;
  /** Total travel time. */
  durationMinutes: number;
  /** Positive means early, negative late. */
  marginMinutes: number;
  /** Verified IANA business time zone. */
  zone: string;
  /** Traversal order, origin to destination. */
  segments: Segment[];
  /** Excluded closed segments for context. */
  closures: Segment[];
  /** Other open path if available. */
  alternate: { name: string; durationMinutes: number; segments: Segment[] } | null;
  /** Observed native road revision. */
  roadRevision: number;
  /** Native network identity. */
  networkId: string;
  /** Actual read time. */
  readAt: string;
}

/** Common, geometry-only input for the trusted map, shared with the Work surface. */
export type MapPreview = Pick<RoutePreview,
  "originPoint" | "originName" | "locationName" | "point" | "segments" | "closures" | "alternate" | "name">;

/** Private conversation metadata for the author. Never included in a release. */
export type AuthorTurn = {
  revision: number;
  prompt: string;
  at: string;
  status: "generating" | "valid" | "invalid";
  problem: "MODEL_UNAVAILABLE" | "INVALID_DEFINITION" | "UNSUPPORTED" | "INTERRUPTED" | "UNCHANGED" | null;
};

/** Editable Gadget summary for the owner. */
export type WorkshopGadget = { appId: string; title: string; commitId: string; revision: number };

/** Owner-only editor state, with the latest draft separated from the immutable release. */
export type WorkshopState = WorkshopGadget & {
  spaceId: string;
  widgetId: string | null;
  status: "blank" | AuthorTurn["status"];
  definition: WidgetDefinition | null;
  turns: AuthorTurn[];
  previewed: boolean;
  publishedRevision: number;
  release: WorkshopRelease | null;
};

/** Commands contain user choices only. Scope, actor, grants and effective clock are server-owned. */
export type WorkshopCommand =
  | { action: "create" | "list" }
  | { action: "state" | "pins"; appId: string }
  | { action: "author"; appId: string; revision: number; prompt: string }
  | { action: "discard"; appId: string; revision: number }
  | { action: "preview"; appId: string; revision: number; input: PreviewInput }
  | { action: "publish"; appId: string; revision: number; commitId: string }
  | { action: "select" | "withdraw"; ref: WidgetRef; target: "app" | "widget"; generation: number }
  | { action: "openApp"; ref: AppRef }
  | { action: "open" | "readPins"; ref: WidgetRef }
  | { action: "run"; ref: WidgetRef; input: PreviewInput }
  | { action: "roads"; networkId: string; revision?: number }
  | { action: "editRoad"; networkId: string; revision: number; edgeId: string; closed: boolean };

/** Keep only the immutable comparison fields when a caller holds a richer receipt. */
export const widgetReference = ({ appId, widgetId, version, digest, appDigest }: WidgetRef): WidgetRef =>
  ({ appId, widgetId, version, digest, appDigest });
