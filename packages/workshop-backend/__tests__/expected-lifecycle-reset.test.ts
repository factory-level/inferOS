import { describe, expect, it } from "vitest";
import { LIFECYCLE_RESET_MESSAGE, LIFECYCLE_RESET_TEST, lifecycleResetBudget } from "./expected-lifecycle-reset";

const fixturePath = "/isolated/__tests__/discovery-wake.test.ts";
const attributed = {
  message: LIFECYCLE_RESET_MESSAGE, durableObjectReset: true,
  VITEST_TEST_PATH: fixturePath, VITEST_TEST_NAME: LIFECYCLE_RESET_TEST,
};

describe("expected lifecycle reset validation", () => {
  it("retains matching errors from another file, test, or missing runtime attribution", () => {
    const budget = lifecycleResetBudget(fixturePath);
    for (const changed of [
      {VITEST_TEST_PATH: "/isolated/__tests__/notifications.test.ts"},
      {VITEST_TEST_NAME: "unrelated test"},
      {VITEST_TEST_PATH: undefined},
      {VITEST_TEST_NAME: undefined},
      {message: "injected initialization failure"},
      {durableObjectReset: false},
    ]) expect(budget.onUnhandledError({...attributed, ...changed})).not.toBe(false);
    expect(() => budget.assertEmissions(1)).toThrow("received 0");
    // Invalid emissions cannot consume or expand the one legitimate fixture allowance.
    expect(budget.onUnhandledError(attributed)).toBe(false);
    expect(() => budget.assertEmissions(1)).not.toThrow();
  });

  it("retains every extra attributed reset as a run-failing unhandled error", () => {
    const budget = lifecycleResetBudget(fixturePath);
    expect(budget.onUnhandledError(attributed)).toBe(false);
    expect(budget.onUnhandledError(attributed)).not.toBe(false);
    expect(budget.onUnhandledError(attributed)).not.toBe(false);
    expect(() => budget.assertEmissions(1)).toThrow("received 3");
    budget.reset(); // Only the runner's next-run hook resets the allowance.
    expect(budget.onUnhandledError(attributed)).toBe(false);
    expect(budget.onUnhandledError(attributed)).not.toBe(false);
  });
});
