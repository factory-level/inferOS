import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { DiscoveryError } from "./discovery-native";

/** Strict bounded JSON: native syntax validation plus duplicate-member and nesting rejection. */
export function discoveryJson(text: string): unknown {
  JSON.parse(text);
  let offset = 0;
  const whitespace = () => { while (offset < text.length && /\s/.test(text[offset])) offset++; };
  const string = (): string => {
    const start = offset++;
    while (offset < text.length) {
      const char = text[offset++];
      if (char === "\\") offset++;
      else if (char === '"') return JSON.parse(text.slice(start, offset));
    }
    throw new Error("Invalid JSON");
  };
  const value = (depth: number): unknown => {
    if (depth > 20) throw new Error("JSON depth exceeded");
    whitespace();
    if (text[offset] === '"') return string();
    if (text[offset] === "{") {
      offset++; whitespace();
      const result: Record<string, unknown> = Object.create(null);
      if (text[offset] === "}") { offset++; return result; }
      while (true) {
        whitespace();
        if (text[offset] !== '"') throw new Error("Invalid JSON");
        const key = string();
        if (Object.hasOwn(result, key)) throw new Error("Duplicate JSON member");
        whitespace();
        if (text[offset++] !== ":") throw new Error("Invalid JSON");
        result[key] = value(depth + 1); whitespace();
        const end = text[offset++];
        if (end === "}") return result;
        if (end !== ",") throw new Error("Invalid JSON");
      }
    }
    if (text[offset] === "[") {
      offset++; whitespace(); const result: unknown[] = [];
      if (text[offset] === "]") { offset++; return result; }
      while (true) {
        result.push(value(depth + 1)); whitespace(); const end = text[offset++];
        if (end === "]") return result;
        if (end !== ",") throw new Error("Invalid JSON");
      }
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(offset));
    if (!match) throw new Error("Invalid JSON");
    offset += match[0].length; return JSON.parse(match[0]);
  };
  const result = value(0); whitespace();
  if (offset !== text.length) throw new Error("Invalid JSON");
  return result;
}

/** SHA256 binds the exact UTF-8 body bytes, including whitespace and field ordering. */
export const discoveryDigest = (body: string): string => createHash("sha256").update(body).digest("hex");
/** Dedicated internal HS256 assertion; keys are validated before this is called. */
export function signDiscovery(secret: string, claims: object): string {
  const data = `${Buffer.from(JSON.stringify({alg: "HS256", typ: "JWT"})).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  return `${data}.${createHmac("sha256", Buffer.from(secret, "base64url")).update(data).digest("base64url")}`;
}
/** Verify a strict signed envelope, leaving exact claim validation to its endpoint schema. */
export function verifyDiscovery(token: string, secret: string): unknown {
  if (token.length > 4096) throw new Error("Invalid assertion");
  const pieces = token.split(".");
  if (pieces.length !== 3 || pieces.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error("Invalid assertion");
  const decode = (part: string) => {
    const bytes = Buffer.from(part, "base64url");
    if (bytes.toString("base64url") !== part) throw new Error("Invalid assertion");
    return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
  };
  z.object({alg: z.literal("HS256"), typ: z.literal("JWT")}).strict().parse(discoveryJson(decode(pieces[0])));
  const expected = createHmac("sha256", Buffer.from(secret, "base64url")).update(`${pieces[0]}.${pieces[1]}`).digest();
  const signature = Buffer.from(pieces[2], "base64url");
  if (signature.toString("base64url") !== pieces[2] || signature.length !== expected.length ||
      !timingSafeEqual(signature, expected)) throw new Error("Invalid assertion");
  return discoveryJson(decode(pieces[1]));
}
/** Bounded streaming UTF-8 read. A stalled stream cannot outlive the request deadline. */
export async function discoveryBody(stream: ReadableStream<Uint8Array> | null, limit: number,
  signal: AbortSignal): Promise<string> {
  if (!stream) throw new DiscoveryError("INVALID_REQUEST");
  const reader = stream.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, {once: true});
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw new DiscoveryError("LIMIT_EXCEEDED");
      chunks.push(next.value);
    }
    return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(Buffer.concat(chunks));
  } finally {
    signal.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
  }
}
