/** Unique injected failure, shared by the fixture and its runner-side validator. */
export const LIFECYCLE_RESET_MESSAGE = "FAC-478 initialization reset 4eb6acf1-7d78-4b88-9438-683a0c0cd0d5";
/** Vitest's actual current-test attribution must name this fixture, not merely a matching error. */
export const LIFECYCLE_RESET_TEST = "propagates failed Overseer initialization and retries after the platform resets it";

/** Accept at most one attributed emission per run; every other error retains Vitest's failure path. */
export function lifecycleResetBudget(fixturePath: string) {
  let emissions = 0;
  return {
    reset() { emissions = 0; },
    assertEmissions(expected: 0 | 1) {
      if (emissions !== expected) throw new Error(`Expected ${expected} fixture reset emissions, received ${emissions}`);
    },
    onUnhandledError(error: {
      message?: string; durableObjectReset?: unknown;
      VITEST_TEST_PATH?: string; VITEST_TEST_NAME?: string;
    }): false | undefined {
      if (error.message !== LIFECYCLE_RESET_MESSAGE || error.durableObjectReset !== true ||
          error.VITEST_TEST_PATH !== fixturePath || error.VITEST_TEST_NAME !== LIFECYCLE_RESET_TEST) return;
      emissions++;
      if (emissions === 1) return false;
    },
  };
}
