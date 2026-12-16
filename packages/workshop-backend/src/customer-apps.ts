import type { CustomerApps } from "@gadgets/workshop-shared/api";

// Plain http only on loopback. A `.localhost` name is loopback too (RFC 6761): a local suite's Work
// opens each Space on its own host, `http://<space uuid>.work.localhost:<port>` (FAC-487).
const loopback = (hostname: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(hostname) || hostname.endsWith(".localhost");

const safeUrl = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.protocol === "https:" ||
      (url.protocol === "http:" && loopback(url.hostname)));
  } catch { return false; }
};

/** Public navigation only. Malformed deployment configuration offers no destinations. */
export function customerAppsFrom(raw: string | undefined): CustomerApps | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return undefined;
    const { name, pod } = value as { name?: unknown; pod?: unknown };
    if (typeof name !== "string" || !name.trim() || name.length > 200 || !pod || typeof pod !== "object")
      return undefined;
    const links = pod as Record<string, unknown>;
    if (!safeUrl(links.inferlab) || !safeUrl(links.inferos)) return undefined;
    if (links.work !== undefined && !safeUrl(links.work)) return undefined;
    if (links.crm !== undefined && !safeUrl(links.crm)) return undefined;
    return { name, pod: { inferlab: links.inferlab, inferos: links.inferos,
      ...(links.work === undefined ? {} : { work: links.work as string }),
      ...(links.crm === undefined ? {} : { crm: links.crm as string }),
    } };
  } catch { return undefined; }
}
