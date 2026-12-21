import { useLayoutEffect, useRef, useState } from "react";
import { DiscoveryDraftError } from "./discoveryDraft";

const messageFor = (cause: unknown): string => {
  if (cause instanceof DiscoveryDraftError) return cause.message;
  const text = cause instanceof Error ? cause.message : "";
  if (text.includes("DISCOVERY_CONFLICT"))
    return "Saved state changed. Your edits are kept. Load current state to merge or reload.";
  if (text.includes("no longer available"))
    return "This result is no longer available to you. Search again.";
  if (text.includes("DISCOVERY_INVALID"))
    return "InferOps rejected these fields. Your edits are kept. Use plain authored text without links, code, markup or credentials.";
  return "Could not complete this action. Your edits are kept. Refresh current state and permissions before retrying.";
};

/** One synchronous pending fence and generation per mounted private editor scope. */
export const useDiscoveryOperation = () => {
  const epoch = useRef(0);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    epoch.current++;
    pending.current = false;
    return () => {
      epoch.current++;
      pending.current = false;
    };
  }, []);
  const run = async (body: (current: () => boolean) => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    const generation = epoch.current;
    const current = () => generation === epoch.current;
    setBusy(true);
    setError("");
    try {
      await body(current);
    } catch (cause) {
      if (current()) setError(messageFor(cause));
    } finally {
      if (current()) {
        pending.current = false;
        setBusy(false);
      }
    }
  };
  return { busy, error, run };
};
