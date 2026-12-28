import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SupportedResource, VendorDescription } from "@gadgets/workshop-shared/gatekeeper";
import { AdminSettings } from "../src/admin-settings.js";
import {
  makeAdminSettingsStorage, type AdminConfig,
} from "../src/storage-schema/admin-settings-storage.js";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
  }
}

const DOC: SupportedResource =
    { urlPattern: "https://docs.example/:id", title: "Document", description: "A document" };
const SECRET = "upstream said: token=do-not-show";

// A gatekeeper vendor binding that records how it is asked what it is and what it offers.
function vendor(displayName: string, resources: SupportedResource[],
                description: Partial<VendorDescription> = {}) {
  return {
    describe: vi.fn(async (): Promise<VendorDescription> =>
        ({ displayName, url: "https://example.com", ...description })),
    getSupportedResources: vi.fn(async (_options?: { userId?: string }) => resources),
  };
}

// One that throws from `method` and answers the other.
function failing(method: "describe" | "getSupportedResources") {
  const gatekeeper = vendor("Failing", [DOC]);
  gatekeeper[method].mockRejectedValue(new Error(SECRET));
  return gatekeeper;
}

let counter = 0;

/**
 * What getSettings() returns for a deployment binding `gatekeepers` and storing `config`, and the
 * config stored afterwards. The pool binds no AdminSettings over a chosen environment, so one is
 * constructed on the state of an unrelated Durable Object.
 */
async function getSettings(gatekeepers: Record<string, object>, config: Partial<AdminConfig> = {}) {
  const stub = env.TEST_USER_DIRECTORY.getByName(`admin-settings-gatekeepers-${++counter}`);
  const put = vi.fn(async () => {});
  const settingsEnv = { ...gatekeepers, BLUEPRINTS: { put, get: async () => null } };
  return runInDurableObject(stub, async (_host, state) => {
    const storage = makeAdminSettingsStorage(state.storage);
    storage.adminConfig.put(config);
    const view = await new AdminSettings(state, settingsEnv as unknown as Cloudflare.Env)
        .getSettings("admin@example.com");
    expect(storage.adminConfig.get()).toEqual(config);
    expect(put).not.toHaveBeenCalled();
    return view;
  });
}

afterEach(() => { vi.restoreAllMocks(); });

describe("AdminSettings.getSettings bound gatekeepers", () => {
  it("accounts for every bound gatekeeper once, asking each once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const gatekeepers = {
      GATEKEEPER_DOCS: vendor("Docs", [DOC]),
      GATEKEEPER_SIGNIN: vendor("Sign-in", [], { providesAuth: true }),
      GATEKEEPER_DOWN: failing("describe"),
      GATEKEEPER_OFF: vendor("Off", [DOC]),
      GATEKEEPER_LIBRARY: vendor("Library", [], { autoProvisionsAccount: true }),
      GATEKEEPER_PARTIAL: failing("getSupportedResources"),
    };
    const { resourceVendors, unlistedGatekeepers } =
        await getSettings(gatekeepers, { disabledGatekeepers: ["off"] });

    // Those an admin can configure are listed as ever: ambient first, disabled ones kept.
    expect(resourceVendors).toMatchObject([
      { vendorId: "library", autoProvisions: true, ambientMode: "optional" },
      { vendorId: "docs", autoProvisions: false, enabled: true, resources: [DOC] },
      { vendorId: "off", autoProvisions: false, enabled: false, resources: [DOC] },
    ]);
    expect(unlistedGatekeepers).toEqual([
      { vendorId: "signin", disabled: false, reason: "no-resources" },
      { vendorId: "down", disabled: false, reason: "unavailable" },
      { vendorId: "partial", disabled: false, reason: "unavailable" },
    ]);
    expect(resourceVendors.length + unlistedGatekeepers.length)
        .toBe(Object.keys(gatekeepers).length);
    for (const gatekeeper of Object.values(gatekeepers)) {
      expect(gatekeeper.describe).toHaveBeenCalledOnce();
      expect(gatekeeper.getSupportedResources).toHaveBeenCalledOnce();
      expect(gatekeeper.getSupportedResources)
          .toHaveBeenCalledWith({ userId: "admin@example.com" });
    }
  });

  it("lists nothing when every gatekeeper can be configured, or none is bound", async () => {
    expect((await getSettings({ GATEKEEPER_DOCS: vendor("Docs", [DOC]) })).unlistedGatekeepers)
        .toEqual([]);
    // Settings stored for a gatekeeper no longer bound do not bring it back.
    expect(await getSettings({}, {
      disabledGatekeepers: ["gone"], ambientGatekeeperModes: { left: "disabled" },
    })).toMatchObject({ resourceVendors: [], unlistedGatekeepers: [] });
  });

  it("says which unlisted gatekeepers an admin disabled, whichever setting holds it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { unlistedGatekeepers } = await getSettings({
      GATEKEEPER_SIGNIN: vendor("Sign-in", []),
      GATEKEEPER_DOWN: failing("describe"),
      GATEKEEPER_LIBRARY: failing("describe"),
      GATEKEEPER_FORCED: failing("describe"),
    }, {
      disabledGatekeepers: ["signin", "down"],
      ambientGatekeeperModes: { library: "disabled", forced: "enabled" },
    });
    expect(unlistedGatekeepers).toEqual([
      { vendorId: "signin", disabled: true, reason: "no-resources" },
      { vendorId: "down", disabled: true, reason: "unavailable" },
      { vendorId: "library", disabled: true, reason: "unavailable" },
      { vendorId: "forced", disabled: false, reason: "unavailable" },
    ]);
  });

  it("keeps why a gatekeeper failed in the server's log", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const view = await getSettings({ GATEKEEPER_DOWN: failing("describe") });
    expect(JSON.stringify(view)).not.toContain(SECRET);
    expect(warned.mock.calls.map(([entry]) => entry)).toMatchObject([
      { event: "gatekeeper.resource.config.read.failed", gatekeeperId: "down" },
    ]);
  });
});
