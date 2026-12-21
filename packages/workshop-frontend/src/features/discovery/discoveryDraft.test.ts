import { describe, expect, it } from "vitest";
import { draftFromFields, fieldsFromDraft } from "./discoveryDraft";

const fields = {
  title: "Handover",
  purpose: "Record a handover",
  aliases: ["Site log"],
  examples: ["How do I log a handover?"],
  procedures: ["handover-guide"],
};

describe("authored discovery fields", () => {
  it("round trips every saved field and keeps reference selection independent", () => {
    const draft = draftFromFields(fields);
    draft.procedures.push("additional-guide");
    expect(fields.procedures).toEqual(["handover-guide"]);
    expect(fieldsFromDraft(draft)).toEqual({
      ...fields,
      procedures: ["handover-guide", "additional-guide"],
    });
  });
  it("accepts blank separator lines without truncating nonempty metadata", () => {
    expect(
      fieldsFromDraft({ ...draftFromFields(fields), aliases: "\n Site log \n\n" }).aliases,
    ).toEqual([" Site log "]);
  });
  it("refuses oversized raw lines before whitespace normalization and excessive choices", () => {
    expect(() => fieldsFromDraft({ ...draftFromFields(fields), aliases: " ".repeat(121) })).toThrow(
      "120",
    );
    expect(() =>
      fieldsFromDraft({ ...draftFromFields(fields), examples: "x".repeat(301) }),
    ).toThrow("300");
    expect(() =>
      fieldsFromDraft({ ...draftFromFields(fields), aliases: Array(21).fill("alias").join("\n") }),
    ).toThrow("20");
    expect(() => fieldsFromDraft({ ...draftFromFields(fields), purpose: " " })).toThrow("purpose");
  });
});
