// Discovery needs a worker config. With neither file a missing worker would look
// like a library to the config generator and would never get a dev binding.
// This guard covers the checkout. AdminApi reports the bindings of a running deployment.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, type ParseError } from "jsonc-parser";

const workers = [
  "cloudflare", "confluence", "context", "email", "github", "gitlab", "google",
  "homeassistant", "inferlab", "inferlabops", "linear", "mcp", "mcp-portal", "microsoft",
  "notion", "pagerduty", "scheduler", "slack", "spotify", "supabase", "websearch", "x", "zoominfo",
].map(id => "gatekeeper-" + id);

// Shared code for the workers. A library has no service binding.
const libraries = ["gatekeeper-kit"];

type Package = { name: string; source: boolean; generated: boolean };

function inventory(packages: Package[]) {
  const byName = new Map(packages.map(p => [p.name, p]));
  const gaps: string[] = [];
  for (const name of workers) {
    const p = byName.get(name);
    if (!p) gaps.push(`${name}: worker missing`);
    else if (!p.source || !p.generated) gaps.push(`${name}: worker config missing`);
  }
  for (const name of libraries) {
    const p = byName.get(name);
    if (!p) gaps.push(`${name}: library missing`);
    else if (p.source || p.generated) gaps.push(`${name}: unexpected worker config`);
  }
  for (const { name } of packages) {
    if (!workers.includes(name) && !libraries.includes(name)) gaps.push(`${name}: needs review`);
  }
  return gaps;
}

const packages = readdirSync("packages", { withFileTypes: true })
  .filter(file => file.isDirectory() && file.name.startsWith("gatekeeper-"))
  .map(({ name }) => ({
    name,
    source: existsSync(join("packages", name, "cloudflare.config.ts")),
    generated: existsSync(join("packages", name, "wrangler.jsonc")),
  }));

test("each gatekeeper is a reviewed worker or a shared library", () => {
  assert.deepEqual(inventory(packages), []);
});

test("generated worker names and dev binding names identify separate vendors", () => {
  const names = new Set<string>();
  for (const name of workers) {
    const errors: ParseError[] = [];
    const file = join("packages", name, "wrangler.jsonc");
    const config: unknown = parse(readFileSync(file, "utf8"), errors);
    assert.deepEqual(errors, [], file);
    assert.ok(config && typeof config === "object" && "name" in config, file);
    assert.equal(config.name, name);
    const binding = name.toUpperCase().replaceAll("-", "_");
    assert.ok(!names.has(binding), binding);
    names.add(binding);
  }
});

test("a new vendor, a missing config pair and a library promoted to a worker need review", () => {
  for (const generated of [false, true]) {
    const vendor = { name: "gatekeeper-sample", source: generated, generated };
    assert.deepEqual(inventory([...packages, vendor]), ["gatekeeper-sample: needs review"]);
  }
  const changed = packages.map(p => {
    if (p.name === "gatekeeper-github") return { ...p, source: false, generated: false };
    if (p.name === "gatekeeper-kit") return { ...p, source: true, generated: true };
    return p;
  });
  assert.deepEqual(inventory(changed), [
    "gatekeeper-github: worker config missing",
    "gatekeeper-kit: unexpected worker config",
  ]);
});
