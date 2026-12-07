import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AuthenticatedApi, Overseer, PublicApi } from "@gadgets/workshop-shared/api";
import { startTestGatekeeperHarness, TEST_VENDOR_ID, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, listConnectedAccounts, nextUsernames, signUp, stubFor, waitFor, WorkpieceRecorder,
} from "../src/rpc-client.js";

// FAC-421: the bundled Invoice Watch blueprint installs as a format and binds only a Space. A fresh
// gadget, built and run in workerd, keeps nothing and makes no hook until asked. Unbound, it says it
// is not connected, both for its list and for a watch. Bound to something that isn't an InferOps
// Space, it reports a failure, never an empty list or a hook it didn't make.
//
// The harness has no InferLab operations gatekeeper (its accounts come from a live InferOps
// sign-in), so the bound case assigns the fixture gatekeeper's account to SPACE, whose session has
// neither invoices nor a Space Hook. What an InferOps Space returns, and what the hook raises, are
// the blueprint's own tests; the network interceptor shows nothing here reaches a model or a vendor.

const INVOICE_WATCH = "inferlab.invoice-watch";

type InvoiceWatchGadget = {
  getInvoiceWatch(): Promise<{ state: string; reason?: string; message?: string }>;
  watchInvoices(): Promise<{ state: string; message: string }>;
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
  const offer = await waitFor("the Invoice Watch format to install", async () =>
    (await api.listOutputFormats()).find(format => format.blueprintId === INVOICE_WATCH) ?? null);
  expect(offer.output).toEqual({
    id: "invoice-watch", noun: "Invoice Watch", plural: "Invoice Watches", icon: "table",
  });
  const blueprint = await publicApi.getBlueprint(INVOICE_WATCH);
  expect(blueprint?.metadata.bindings).toEqual({
    SPACE: {
      title: "InferOps Space",
      description: "Connect the InferOps Space whose invoices this watches. You confirm the read-only connection in InferLab, under Settings, Connected apps.",
      type: "gatekeeper",
      gatekeeperName: "inferlabops",
      typeUrlPattern: "inferops://*.*/space",
    },
  });
  const release = blueprint?.metadata.commitId;
  if (!release) throw new Error("Invoice Watch has no release");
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
  using facet = await client.connectToGadget() as RpcStub<InvoiceWatchGadget>;
  const storedBefore = await facet.storedKeyCount();
  const invoices = await facet.getInvoiceWatch();
  const watch = await facet.watchInvoices();
  return {
    upstream: gadget.upstream,
    bindings: await client.listBindings(),
    storedBefore,
    invoices,
    watch,
    // After the watch: still nothing stored and no hook, since none could be made.
    storedAfter: await facet.storedKeyCount(),
    hooks: await workspace.listHooks(),
  };
}

it("instantiates Invoice Watch unbound: an empty gadget that says it is not connected, and makes no hook", async () => {
  const [installer] = nextUsernames("invoicewatch");
  if (!installer) throw new Error("Failed to allocate a test username");
  using publicApi = connect(requireHarness().url);
  using api = await signUp(publicApi, installer);
  const release = await installedRelease(publicApi, api);

  using workspace = await api.newWorkspaceFromBlueprint(INVOICE_WATCH, {});
  const copy = await inspect(workspace);
  const notConnected = "Not connected: connect an InferOps Space to watch its invoices. You confirm the connection in InferLab, under Settings, Connected apps.";
  expect(copy.upstream).toEqual({ blueprintId: INVOICE_WATCH, commitId: release });
  expect(copy.bindings).toEqual([]);
  expect(copy.storedBefore).toBe(0);
  expect(copy.invoices).toEqual({ state: "notConnected", message: notConnected });
  expect(copy.watch).toEqual({ state: "notConnected", message: notConnected });
  expect(copy.storedAfter).toBe(0);
  expect(copy.hooks).toEqual([]);
  await workspace.deleteSelf();
});

it("bound to something that isn't an InferOps Space, reports failures rather than an empty list or a hook", async () => {
  const [installer] = nextUsernames("invoicewatchbound");
  if (!installer) throw new Error("Failed to allocate a test username");
  using publicApi = connect(requireHarness().url);
  using api = await signUp(publicApi, installer);
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = (await listConnectedAccounts(api)).find(candidate => candidate.vendorId === TEST_VENDOR_ID);
  if (!account) throw new Error("The installer's test account was not provisioned");
  await installedRelease(publicApi, api);

  using workspace = await api.newWorkspaceFromBlueprint(INVOICE_WATCH, {
    SPACE: { type: "gatekeeper", accountId: account.id, resourceUrl: "https://gadgets-test.example/things/invoice-watch" },
  });
  const copy = await inspect(workspace);
  expect(copy.bindings).toEqual([expect.objectContaining({ name: "SPACE", vendorId: TEST_VENDOR_ID })]);
  expect(copy.storedBefore).toBe(0);
  expect(copy.invoices).toEqual({
    state: "failed", reason: "Unexpected",
    message: "Couldn't read this Space's invoices from InferLab operations. Try again.",
  });
  expect(copy.watch).toEqual({
    state: "failed", message: "This InferOS doesn't receive InferOps events for that Space, so it can't watch its invoices.",
  });
  expect(copy.storedAfter).toBe(0);
  expect(copy.hooks).toEqual([]);
  await workspace.deleteSelf();
});
