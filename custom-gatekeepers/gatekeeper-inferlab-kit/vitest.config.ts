import { defineConfig } from "vitest/config";

/** Every module here is plain fetch and Web Crypto, so the suite runs in Node. */
export default defineConfig({
  test: {
    include: ["__tests__/*.test.ts"],
    environment: "node",
  },
});
