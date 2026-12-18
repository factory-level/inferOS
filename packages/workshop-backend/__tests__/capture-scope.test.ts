// A gatekeeper's InferEval capture scope claim (capture-scope.ts, FAC-451) is stored on a connection
// only when it is well formed; anything else leaves the connection attributing nothing.

import { describe, expect, it } from "vitest";
import { withCaptureScope } from "../src/capture-scope";

describe("a gatekeeper's capture scope claim", () => {
  it("is kept when well formed", () => {
    expect(withCaptureScope({companyId: "c", spaceId: "s", principalId: "p"}))
        .toEqual({captureScope: {companyId: "c", spaceId: "s", principalId: "p"}});
    expect(withCaptureScope(undefined)).toEqual({});
  });

  it("is dropped when malformed, so the connection attributes nothing", () => {
    expect(withCaptureScope({companyId: "c"})).toEqual({});
    expect(withCaptureScope({companyId: "", spaceId: "s"})).toEqual({});
    expect(withCaptureScope("company/space")).toEqual({});
  });
});
