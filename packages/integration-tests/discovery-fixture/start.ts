// Starts the ephemeral InferOS discovery fixture: the real Workshop and the real InferLab sign-in
// gatekeeper on workerd (wrangler's createTestHarness), plus the files the InferOps discovery
// suites read from their fixture directory. See README.md.
//
//   node discovery-fixture/start.ts [--dir <path>] [--prebuilt] [--keep] [--frontend]
//
// --frontend also serves the real InferOS frontend (Vite) against this Workshop, for the FAC-479
// real-browser run, and writes its origin where that test reads it.
//
// Runs until SIGINT or SIGTERM, then stops everything and removes the directory (unless --keep).

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "jsonc-parser";
import { createTestHarness } from "wrangler";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGES = resolve(HERE, "../..");
const WORKSHOP_DIR = join(PACKAGES, "workshop-backend");
const SIGN_IN_DIR = join(PACKAGES, "gatekeeper-inferlab");
const FRONTEND_DIR = join(PACKAGES, "workshop-frontend");
// discovery-keyword.integration.test.ts reads and writes here (FAC-479 pilot evidence).
const PILOT_DIR = "/tmp/fac479-pilot-slice";
// A directory holding no .dev.vars, for the same reason as src/harness.ts's HARNESS_ROOT.
const HARNESS_ROOT = resolve(HERE, "../.wrangler/discovery-fixture-root");

const { values: args } = parseArgs({
  options: {
    dir: { type: "string" },
    prebuilt: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    frontend: { type: "boolean", default: false },
  },
});

type WorkerConfig = Record<string, any> & { name: string; main: string };

function readConfig(dir: string): WorkerConfig {
  return parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as WorkerConfig;
}

function pnpm(cwd: string, ...argv: string[]) {
  execFileSync("pnpm", argv, { cwd, stdio: "inherit" });
}

if (!args.prebuilt) {
  // The same validated builds the integration suites boot (`test:prebuild`).
  pnpm(WORKSHOP_DIR, "run", "build:worker");
  pnpm(SIGN_IN_DIR, "exec", "capnweb-validate", "build", "--out", ".wrangler/validate");
}

const controlToken = randomBytes(32).toString("base64url");

const signIn = readConfig(SIGN_IN_DIR);
delete signIn.build;
signIn.main = join(HERE, "gatekeeper-entry.ts");

const workshop = readConfig(WORKSHOP_DIR);
delete workshop.build;
// No Gadget execution: the suites open and read apps, they never run their code.
delete workshop.worker_loaders;
workshop.main = join(HERE, "workshop-entry.ts");
workshop.services = [
  { binding: "GATEKEEPER_INFERLAB", service: signIn.name, entrypoint: "GatekeeperVendor" },
  { binding: "DISCOVERY_FIXTURE_SIGN_IN", service: signIn.name, entrypoint: "DiscoveryFixtureSignIn" },
];
workshop.vars = {
  ...workshop.vars,
  ADMINS: ["admin"],
  PUBLIC_BASE_URL: "http://workshop.test",
  WORKSHOP_ENVIRONMENT: "test",
  DISCOVERY_FIXTURE_TOKEN: controlToken,
};

mkdirSync(HARNESS_ROOT, { recursive: true });
const server = createTestHarness({ root: HARNESS_ROOT, workers: [{ config: workshop }, { config: signIn }] });
const { url } = await server.listen();
const origin = new URL(url);
// The suites accept a loopback IPv4 origin only; workerd answers on it whichever name it reported.
origin.hostname = "127.0.0.1";

const dir = args.dir ? resolve(args.dir) : mkdtempSync(join(tmpdir(), "inferos-discovery-fixture-"));
mkdirSync(dir, { recursive: true });
chmodSync(dir, 0o700);
const capnweb = import.meta.resolve("capnweb");
writeFileSync(join(dir, "origin"), origin.origin);
writeFileSync(join(dir, "control-token"), controlToken, { mode: 0o600 });
writeFileSync(join(dir, "client.mjs"), readFileSync(join(HERE, "client.mjs"), "utf8")
  .replace("\"capnweb\"", JSON.stringify(capnweb)));
const playwright = createRequire(join(FRONTEND_DIR, "package.json")).resolve("playwright");
writeFileSync(join(dir, "browser.mjs"), readFileSync(join(HERE, "browser.mjs"), "utf8")
  .replace("\"playwright\"", JSON.stringify(playwright)));

const health = await fetch(`${origin.origin}/__fixture/none`, { method: "POST" });
if (health.status !== 404) throw new Error(`The fixture did not answer on ${origin.origin}: ${health.status}`);

let frontend: ChildProcess | undefined;
if (args.frontend) {
  const port = await freePort();
  const frontendOrigin = `http://127.0.0.1:${port}`;
  frontend = spawn(join(FRONTEND_DIR, "node_modules/.bin/vite"), ["--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
    cwd: FRONTEND_DIR,
    env: { ...process.env, VITE_BACKEND_HOST: origin.host },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await waitForHttp(frontendOrigin);
  mkdirSync(PILOT_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(join(PILOT_DIR, "frontend-origin"), frontendOrigin);
  console.log(`InferOS frontend on ${frontendOrigin} (${PILOT_DIR}/frontend-origin)`);
}

console.log(`InferOS discovery fixture on ${origin.origin}`);
console.log(`  directory ${dir}`);
for (const name of ["FAC477_NATIVE_FIXTURE", "FAC480_NATIVE_FIXTURE", "FAC478_NATIVE_FIXTURE", "FAC478_COMPANION_NATIVE_FIXTURE"]) {
  console.log(`  ${name}=${dir}`);
}
console.log("DISCOVERY_FIXTURE_READY");

// The harness installs its own signal handlers and can exit the process before an async stop
// finishes, so the files go in a synchronous exit hook, which runs however the process ends.
function removeFiles() {
  frontend?.kill("SIGTERM");
  if (frontend) rmSync(join(PILOT_DIR, "frontend-origin"), { force: true });
  if (!args.keep) rmSync(dir, { recursive: true, force: true });
}
process.on("exit", removeFiles);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    frontend?.kill("SIGTERM");
    await server.close();
  } finally {
    process.exit(0);
  }
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });
}

async function waitForHttp(target: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(target)).ok) return;
    } catch {}
    await new Promise(wake => setTimeout(wake, 500));
  }
  throw new Error(`${target} did not start`);
}
