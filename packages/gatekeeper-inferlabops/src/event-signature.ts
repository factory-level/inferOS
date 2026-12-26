/** The headers FAC-234 sends (inferops `domain/ts/dispatch/shared/signature.ts`). */
export const SIGNATURE_HEADER = "x-inferlab-signature";
export const DELIVERY_HEADER = "x-inferlab-delivery";
/** How far a delivery's timestamp may be from this clock, either way: dispatch's default. */
export const TOLERANCE_SECONDS = 300;
/** The largest delivery accepted. A committed event is reference-only, well under a kilobyte. */
export const MAX_EVENT_BYTES = 16 * 1024;
export const EVENT_HEADER = "x-inferlab-event";

const encoder = new TextEncoder();

function signedBytes(timestamp: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  return message;
}

function signingKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** Reverse callbacks use the same raw body and signature format as dispatch. */
export async function signEvent(secret: string, body: Uint8Array, nowSeconds: number): Promise<string> {
  const timestamp = String(Math.floor(nowSeconds));
  const key = await signingKey(secret, "sign");
  const signature = await crypto.subtle.sign("HMAC", key, signedBytes(timestamp, body));
  const hex = Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

/**
 * Whether `header` holds a `v1` signature of `t=<timestamp>` over `<timestamp>.` followed by the
 * exact `body` bytes, under `secret`, with the timestamp within TOLERANCE_SECONDS of `nowSeconds`.
 * Every candidate is compared, in constant time, so the timing names none.
 */
export async function verifySignature(secret: string, header: string | null, body: Uint8Array,
                                      nowSeconds: number): Promise<boolean> {
  if (!header) return false;
  let timestamp: string | undefined;
  const candidates: string[] = [];
  for (const pair of header.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name === "t" && timestamp === undefined) timestamp = value;
    else if (name === "v1") candidates.push(value);
  }
  if (timestamp === undefined || !/^\d{1,12}$/.test(timestamp) || candidates.length === 0) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const message = signedBytes(timestamp, body);
  const key = await signingKey(secret, "verify");
  let matched = false;
  for (const candidate of candidates) {
    if (!/^[0-9a-f]{64}$/.test(candidate)) continue;
    const given = Uint8Array.from(candidate.match(/../g)!, byte => parseInt(byte, 16));
    matched = await crypto.subtle.verify("HMAC", key, given, message) || matched;
  }
  return matched;
}
