/** Editable text retains blank lines until an explicit save; no native title synchronization. */
export interface DiscoveryDraft {
  title: string;
  purpose: string;
  aliases: string;
  examples: string;
  procedures: string[];
}

/** Authored fields shared by app and independently selected template definitions. */
export interface DiscoveryAuthoredFields {
  title: string;
  purpose: string;
  aliases: string[];
  examples: string[];
  procedures: string[];
}

export const draftFromFields = (fields: DiscoveryAuthoredFields): DiscoveryDraft => ({
  ...fields,
  aliases: fields.aliases.join("\n"),
  examples: fields.examples.join("\n"),
  procedures: [...fields.procedures],
});

/** A draft the author must fix before it can be saved; its message says what to change. */
export class DiscoveryDraftError extends Error {}

/** Validate raw bounds before removing empty separator lines. Backend admission remains authoritative. */
export const fieldsFromDraft = (draft: DiscoveryDraft): DiscoveryAuthoredFields => {
  const lines = (text: string, max: number) => {
    const values = text.split("\n");
    if (values.some((value) => value.length > max))
      throw new DiscoveryDraftError(`Each line must contain at most ${max} characters.`);
    const nonempty = values.filter((value) => value.trim().length > 0);
    if (nonempty.length > 20) throw new DiscoveryDraftError("Use at most 20 entries in each field.");
    return nonempty;
  };
  if (!draft.title.trim() || draft.title.length > 120)
    throw new DiscoveryDraftError("Enter a search title of at most 120 characters.");
  if (!draft.purpose.trim() || draft.purpose.length > 2000)
    throw new DiscoveryDraftError("Enter a purpose of at most 2,000 characters.");
  if (draft.procedures.length > 20) throw new DiscoveryDraftError("Choose at most 20 procedures.");
  return {
    title: draft.title,
    purpose: draft.purpose,
    aliases: lines(draft.aliases, 120),
    examples: lines(draft.examples, 300),
    procedures: [...draft.procedures],
  };
};
