// Every request this library makes goes through the `fetcher` its caller passes in, which is
// `inferLabFetch(env)`: a `fetch(` anywhere but edge.ts would reach InferLab without the edge header.

import { describe, expect, it } from "vitest";

// Vite's static `import.meta.glob`, which the worker types do not declare.
declare global {
  interface ImportMeta {
    glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

describe("source guard", () => {
  const sources = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true });

  it("only edge.ts calls the global fetch", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(3);
    const offenders = Object.entries(sources)
      .filter(([path]) => !path.endsWith("/edge.ts"))
      .filter(([, text]) => /(?<![.\w]|async )fetch\s*\(|globalThis\.fetch|=\s*fetch\b/m.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
