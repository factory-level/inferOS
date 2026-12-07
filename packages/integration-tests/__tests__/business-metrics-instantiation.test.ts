import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AuthenticatedApi, Overseer, PublicApi } from "@gadgets/workshop-shared/api";
import { startTestGatekeeperHarness, TEST_VENDOR_ID, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, listConnectedAccounts, nextUsernames, signUp, stubFor, waitFor, WorkpieceRecorder,
} from "../src/rpc-client.js";

// FAC-412: the bundled Business Metrics blueprint installs as a format, binds only a Space, and a
// fresh gadget built and run in workerd keeps nothing, says it is not connected when unbound, and
// reports a failure, never empty figures, when what is bound isn't an InferOps Space.
//
// The harness has no InferLab operations gatekeeper (its accounts come from a live InferOps
// sign-in), so the bound case assigns the fixture gatekeeper's account to SPACE, whose session has
// no business summary. What an InferOps Space returns is the blueprint's own tests; the network
// interceptor shows nothing here reaches a model or a vendor.

const BUSINESS_METRICS = "inferlab.business-metrics";

type BusinessMetricsGadget = {
  getMetrics(): Promise<{ state: string; reason?: string; message?: string }>;
  storedKeyCount(): Promise<number>;
};

let harness: Harness | undefined;
const network = new NetworkInterceptor({ handlers: [] });

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness({ enableGadgetExecution: true });
});

afterAll(async () => {
  try {
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
    await harness?.server.close();
  }
});

function requireHarness(): Harness {
  if (harness === undefined) throw new Error("Workshop harness did not start");
  return harness;
}

async function installedRelease(publicApi: RpcStub<PublicApi>, api: RpcStub<AuthenticatedApi>) {
  const offer = await waitFor("the Business Metrics format to install", async () =>
    (await api.listOutputFormats()).find(format => format.blueprintId === BUSINESS_METRICS) ?? null);
  expect(offer.output).toEqual({
    id: "business-metrics", noun: "Business Metrics", plural: "Business Metrics", icon: "chartBar",
  });
  const blueprint = await publicApi.getBlueprint(BUSINESS_METRICS);
  expect(blueprint?.metadata.bindings).toEqual({
    SPACE: {
      title: "InferOps Space",
      description: "Connect the InferOps Space whose business summary this shows. You confirm the read-only connection in InferLab, under Settings, Connected apps.",
      type: "gatekeeper",
      gatekeeperName: "inferlabops",
      typeUrlPattern: "inferops://*.*/space",
    },
  });
  const release = blueprint?.metadata.commitId;
  if (!release) throw new Error("Business Metrics has no release");
  return release;
}

async function inspect(workspace: RpcStub<Overseer>) {
  const metadata = await workspace.getMetadata();
  const gadgetId = metadata.defaultGadgetId;
  if (gadgetId === undefined) throw new Error("The workspace has no default Gadget");
  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _subscription = await workspace.subscribeToWorkpieces(workpiecesStub);
  await workpieces.loaded;
  const gadget = [...workpieces.summaries.values()].find(summary => summary.id === gadgetId);
  if (gadget?.type !== "gadget") throw new Error("The default workpiece is not a Gadget");
  using client = await workspace.getGadget(gadgetId);
  using facet = await client.connectToGadget() as RpcStub<BusinessMetricsGadget>;
  return {
    upstream: gadget.upstream,
    bindings: await client.listBindings(),
    storedKeys: await facet.storedKeyCount(),
    metrics: await facet.getMetrics(),
  };
}

it("instantiates Business Metrics unbound: an empty gadget that says it is not connected", async () => {
  const [installer] = nextUsernames("businessmetrics");
  if (!installer) throw new Error("Failed to allocate a test username");
  using publicApi = connect(requireHarness().url);
  using api = await signUp(publicApi, installer);
  const release = await installedRelease(publicApi, api);

  using workspace = await api.newWorkspaceFromBlueprint(BUSINESS_METRICS, {});
  const copy = await inspect(workspace);
  expect(copy.upstream).toEqual({ blueprintId: BUSINESS_METRICS, commitId: release });
  expect(copy.bindings).toEqual([]);
  expect(copy.storedKeys).toBe(0);
  expect(copy.metrics).toEqual({
    state: "notConnected",
    message: "Not connected: connect an InferOps Space to see its metrics. You confirm the connection in InferLab, under Settings, Connected apps.",
  });
  await workspace.deleteSelf();
});

it("bound to something that isn't an InferOps Space, reports a failure rather than empty figures", async () => {
  const [installer] = nextUsernames("businessmetricsbound");
  if (!installer) throw new Error("Failed to allocate a test username");
  using publicApi = connect(requireHarness().url);
  using api = await signUp(publicApi, installer);
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = (await listConnectedAccounts(api)).find(candidate => candidate.vendorId === TEST_VENDOR_ID);
  if (!account) throw new Error("The installer's test account was not provisioned");
  await installedRelease(publicApi, api);

  using workspace = await api.newWorkspaceFromBlueprint(BUSINESS_METRICS, {
    SPACE: { type: "gatekeeper", accountId: account.id, resourceUrl: "https://gadgets-test.example/things/business-metrics" },
  });
  const copy = await inspect(workspace);
  expect(copy.bindings).toEqual([expect.objectContaining({ name: "SPACE", vendorId: TEST_VENDOR_ID })]);
  expect(copy.storedKeys).toBe(0);
  expect(copy.metrics).toEqual({
    state: "failed", reason: "Unexpected",
    message: "Couldn't read this Space's business summary from InferLab operations. Try again.",
  });
  await workspace.deleteSelf();
});
