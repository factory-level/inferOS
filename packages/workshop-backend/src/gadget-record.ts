import type { WorkpieceId } from "@gadgets/workshop-shared/api";
import type { GadgetRecord } from "./storage-schema/overseer-storage";

/** Shared initial workpiece. The workspace owns name reservation, head and pending state. */
export function newGadgetRecord(id: WorkpieceId, title: string, bindingName: string): GadgetRecord {
  return {type: "gadget", id, title, created: new Date(), bindingName, bindings: {}};
}
