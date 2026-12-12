/** Hardened HTML and browser request guards for gatekeeper connect flows. */

import type { ConnectHandoff } from "@gadgets/workshop-shared/gatekeeper";

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escapes a value for HTML text or a quoted attribute.
 * @param value Untrusted text.
 * @returns Escaped HTML text.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => HTML_ESCAPES[char]!);
}

/**
 * Builds an uncacheable, unframeable HTML response. Connect URLs carry bearer nonces, so responses
 * never cache or send referrers.
 * @param body HTML response body.
 * @param status HTTP status.
 * @returns A hardened HTML response.
 */
export function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Normalizes a media type for exact comparison; substring checks would accept values such as
 * `application/jsonp`.
 * @param value Raw `Content-Type` header.
 * @returns Lowercase media type without parameters.
 */
function mediaType(value: string | null): string {
  return (value ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

/**
 * Classifies a browser mutation request. The expected origin is explicit rather than derived from
 * `req.url`, which a fronting proxy may rewrite; the browser's `Origin` names the configured base
 * URL the form was served under.
 * @param req Mutation request.
 * @param options Expected origin (a base URL is accepted) and media type.
 * @returns An error code, or `undefined` when accepted.
 *
 * @example
 * ```ts
 * const error = connectMutationError(req, { origin: baseUrl, contentType: "application/json" });
 * if (error) {
 *   const status = error === "cross-origin" ? 403 : 415;
 *   return htmlResponse(errorPageHtml("Connection failed", "Start again."), status);
 * }
 * ```
 */
export function connectMutationError(
  req: Request,
  options: { origin: string; contentType: string },
): "cross-origin" | "unsupported-content-type" | undefined {
  if (req.headers.get("origin") !== new URL(options.origin).origin) return "cross-origin";
  if (mediaType(req.headers.get("content-type")) !== mediaType(options.contentType)) {
    return "unsupported-content-type";
  }
  return undefined;
}

// These standalone Workers cannot depend on Workshop assets or make external requests.
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" role="img" aria-label="InferLab">
  <rect width="100" height="100" rx="22" fill="#030208"></rect>
  <g fill="none" stroke-linecap="round" stroke-width="2.4" clip-path="inset(0 round 22)">
    <path d="M -90.78 -15.44 Q 7.71 1.93 50.00 50.00 Q 92.29 98.07 190.78 115.44" stroke="#60a5fa"></path>
    <path d="M -93.21 -1.65 Q 5.27 15.71 50.00 50.00 Q 94.73 84.29 193.21 101.65" stroke="#e879f9"></path>
    <path d="M -95.64 12.14 Q 2.84 29.50 50.00 50.00 Q 97.16 70.50 195.64 87.86" stroke="#a78bfa"></path>
    <path d="M -97.72 23.95 L 197.72 76.05" stroke="#22d3ee"></path>
    <path d="M -99.80 35.77 Q -1.32 53.14 50.00 50.00 Q 101.32 46.86 199.80 64.23" stroke="#f472b6"></path>
    <path d="M -102.24 49.56 Q -3.76 66.92 50.00 50.00 Q 103.76 33.08 202.24 50.44" stroke="#3b82f6"></path>
    <path d="M -104.67 63.35 Q -6.19 80.71 50.00 50.00 Q 106.19 19.29 204.67 36.65" stroke="#93c5fd"></path>
  </g>
</svg>`;

/** Metadata shared by standalone InferOS connection pages. */
export const PAGE_META = `<meta name="application-name" content="InferOS">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f6f5fb">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#030208">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(icon)}">`;

/**
 * Shared connect-page layout. Connect pages cannot load Workshop CSS, so this mirrors its palette.
 */
export const PAGE_STYLE = `
  :root {
    color-scheme: light dark;
    --font: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial,
            sans-serif;
    --base: #f6f5fb;
    --surface: #ffffff;
    --control: #eceaf6;
    --line: #e0dded;
    --text: #141223;
    --strong: #0f0e1a;
    --subtle: #5c5875;
    --brand: #1d4ed8;
    --danger: #c0384f;
    --contrast: #2563eb;
    --on-contrast: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --base: #030208;
      --surface: #161427;
      --control: #24213f;
      --line: #2c2946;
      --text: #eceaf6;
      --strong: #eceaf6;
      --subtle: #9b98b5;
      --brand: #60a5fa;
      --danger: #f7768e;
      --contrast: #60a5fa;
      --on-contrast: #030208;
    }
  }

  * { box-sizing: border-box; }
  body { font: 14px/1.5 var(--font); margin: 0; padding: clamp(16px, 6vh, 48px) 16px; display: flex;
         justify-content: center; background: var(--base); color: var(--text);
         -webkit-font-smoothing: antialiased; }
  main { width: 100%; min-width: 0; max-width: 480px; padding: clamp(16px, 5vw, 24px);
         background: var(--surface); border: 1px solid var(--line); border-radius: 12px;
         overflow-wrap: anywhere; box-shadow: 0 2px 4px #25252a0d, 0 4px 8px #25252a1a; }
  :focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
  button { border: 0; border-radius: 8px; font: inherit; font-weight: 600; padding: 10px 16px;
           cursor: pointer; color: var(--on-contrast); background: var(--contrast); }
  button:hover { opacity: .9; }
  button:disabled { cursor: not-allowed; opacity: .5; }
  p:last-child { margin-bottom: 0; }
  h1 { font-size: 17px; font-weight: 600; color: var(--strong); margin: 0 0 6px;
       letter-spacing: -0.01em; }
  p.sub { margin: 0 0 24px; color: var(--subtle); font-size: 14px; }
  p.sub:last-child { margin-bottom: 0; }
  p.err { color: var(--danger); font-size: 13px; margin: 0 0 16px; }
`;

/**
 * Serializes a value for a `<script>` body. `<`, `>` and `&` become `\uXXXX` escapes so no value —
 * not even one containing `</script>` — can end the script early; the two line terminators JSON
 * allows but JavaScript did not are escaped for older parsers.
 * @param value JSON-serializable value.
 * @returns A JavaScript expression evaluating to the value.
 */
function scriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The page a finished connect, reconnect or sign-in flow lands on. It navigates the popup to the
 * Workshop's own handoff page, `<targetOrigin>/connect/handoff#<ticket>`, which redeems the ticket
 * over the popup's own session; this page holds no session and needs no RPC client.
 *
 * The ticket travels in the URL fragment, which a browser never sends to a server nor in a
 * `Referer` header, and `location.replace()` leaves no history entry to revisit; the ticket is
 * single-use and expires two minutes after the flow finishes. The destination is the
 * backend-supplied `targetOrigin`, validated to be exactly an origin, so the ticket reaches no
 * other document. A flow finished by anyone but its starter ends with a ticket that person's
 * session cannot redeem and no popup of the starter's carries. The connection itself is inert until
 * the Workshop redeems the ticket on the initiating user's session (see
 * `GatekeeperVendor.connectAccount`).
 *
 * The Workshop must serve `/connect/handoff` directly: a fragment survives an HTTP redirect, but the
 * page it lands on has to be the SPA. The path literal is duplicated here on purpose — the kit is
 * published to gatekeepers and must not depend on `workshop-frontend` — and each package pins it
 * with a test.
 * @param handoff The handoff returned by `GatekeeperConnectCallback.complete()` /
 *   `reconnectComplete()`. Its `targetOrigin` must be exactly an origin.
 * @returns Escaped HTML; serve it with `htmlResponse()`.
 *
 * @example
 * ```ts
 * const handoff = await callback.complete(account);
 * return htmlResponse(connectHandoffPageHtml(handoff));
 * ```
 */
export function connectHandoffPageHtml(handoff: ConnectHandoff): string {
  let origin: string;
  try {
    origin = new URL(handoff.targetOrigin).origin;
  } catch {
    origin = "";
  }
  if (origin === "" || origin === "null" || origin !== handoff.targetOrigin) {
    throw new Error("The connect handoff's targetOrigin is not an origin.");
  }
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="strict-origin-when-cross-origin">
${PAGE_META}
<title>Connected - InferOS</title><style>${PAGE_STYLE}</style></head>
<body><main><h1>Connected</h1>
<p class="sub">Returning to the Workshop…</p></main>
<script>
(function () {
  var ticket = ${scriptLiteral(handoff.ticket)};
  var target = ${scriptLiteral(origin)};
  window.location.replace(target + "/connect/handoff#" + encodeURIComponent(ticket));
})();
</script></body></html>`;
}

/** The page a connect link that has expired or been used already lands on. */
export const INVALID_LINK_HTML =
  errorPageHtml("This link has expired", "Start the connection again.");

/**
 * Renders a connect-flow error page.
 * @param title Error heading.
 * @param detail Error detail.
 * @param showClose Include a close action for popup flows.
 * @returns Escaped HTML.
 */
export function errorPageHtml(title: string, detail: string, showClose = false): string {
  const escapedTitle = escapeHtml(title);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${PAGE_META}
<title>${escapedTitle} - InferOS</title><style>${PAGE_STYLE}</style></head>
<body><main><h1>${escapedTitle}</h1>
<p class="sub">${escapeHtml(detail)}</p>
${showClose ? '<button type="button" onclick="window.close()">Close</button>' : ""}</main></body></html>`;
}
