// The Workshop's own Cap'n Web API, as the browser speaks it, for the InferOps discovery suites.
// start.ts copies this file into the fixture directory and points the import at this checkout's
// capnweb, so a suite can import it from any directory.

import { RpcTarget, newWebSocketRpcSession } from "capnweb";

function connect(origin) {
  const url = new URL("/api", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return newWebSocketRpcSession(url.toString());
}

/** Authenticate with a Workshop session token and call one AuthenticatedApi method. */
export async function callNative(origin, token, method, args = []) {
  const api = connect(origin);
  try {
    const authenticated = api.authenticate(token);
    return await authenticated[method](...args);
  } finally {
    api[Symbol.dispose]();
  }
}

class Workpieces extends RpcTarget {
  constructor() {
    super();
    this.titles = new Map();
    this.done = Promise.withResolvers();
  }
  entry(summary) { this.titles.set(summary.id, summary.title); }
  removed(id) { this.titles.delete(id); }
  ready() { this.done.resolve(); }
}

/**
 * Use an app as a person does: open its workspace and the app itself, with the session `token`.
 * Resolves "<title> ready"; rejects when the person may not open it.
 */
export async function useNativeApp(origin, token, workspaceId, gadgetId, { requireNoUi = false } = {}) {
  const api = connect(origin);
  try {
    const workspace = api.authenticate(token).openWorkspace(workspaceId);
    const gadget = workspace.getGadget(gadgetId);
    const bundle = await gadget.getUiBundle();
    if (requireNoUi && bundle !== null) throw new Error("Expected an app without a UI bundle.");
    const workpieces = new Workpieces();
    const subscription = await workspace.subscribeToWorkpieces(workpieces);
    try {
      await workpieces.done.promise;
    } finally {
      subscription[Symbol.dispose]();
    }
    const title = workpieces.titles.get(gadgetId);
    if (!title) throw new Error(`No app ${gadgetId} in ${workspaceId}.`);
    return `${title} ready`;
  } finally {
    api[Symbol.dispose]();
  }
}
