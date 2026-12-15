import { useLayoutEffect, useRef, useState } from "react";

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
      if (current())
        setError(
          cause instanceof Error && cause.message.includes("DISCOVERY_CONFLICT")
            ? "Saved state changed. Your edits are kept. Load current state to merge or reload."
            : "Could not complete this action. Your edits are kept. Refresh current state and permissions before retrying.",
        );
    } finally {
      if (current()) {
        pending.current = false;
        setBusy(false);
      }
    }
  };
  return { busy, error, run };
};
