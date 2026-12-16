import { Dialog } from "@cloudflare/kumo";
import { useState } from "react";
import { useAuthenticatedApi } from "../../AuthContext";
import { WorkshopButton } from "../../components/WorkshopControls";
import { DiscoveryEditorSession } from "./DiscoveryEditorSession";

/** Private state belongs to one confirmed API, principal, native target and editor mode. */
export const DiscoveryEditor = (props: {
  output: { workspaceId: string; workpieceId: number; title?: string };
  searchOnly: boolean;
  onClose: () => void;
}) => {
  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi();
  const identity =
    isCurrentUserConfirmed && currentUser ? `${currentUser.type}:${currentUser.id}` : undefined;
  const { workspaceId, workpieceId } = props.output;
  const [scope, setScope] = useState({
    authenticatedApi,
    identity,
    workspaceId,
    workpieceId,
    searchOnly: props.searchOnly,
    generation: 0,
  });
  if (
    scope.authenticatedApi !== authenticatedApi ||
    scope.identity !== identity ||
    scope.workspaceId !== workspaceId ||
    scope.workpieceId !== workpieceId ||
    scope.searchOnly !== props.searchOnly
  ) {
    // Reset during render, not an effect: never commit a frame with the previous private state.
    setScope({
      authenticatedApi,
      identity,
      workspaceId,
      workpieceId,
      searchOnly: props.searchOnly,
      generation: scope.generation + 1,
    });
    return null;
  }
  if (!identity)
    return (
      <Dialog.Root
        open
        onOpenChange={(open) => {
          if (!open) props.onClose();
        }}
      >
        <Dialog size="lg" className="p-6">
          <Dialog.Title>Confirming sign-in</Dialog.Title>
          <Dialog.Description>
            Discovery is unavailable until this connection confirms your identity.
          </Dialog.Description>
          <WorkshopButton onClick={props.onClose}>Close</WorkshopButton>
        </Dialog>
      </Dialog.Root>
    );
  return <DiscoveryEditorSession key={scope.generation} {...props} />;
};
