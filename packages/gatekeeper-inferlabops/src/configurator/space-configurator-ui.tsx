import { Field, h, Notice, Section, TextInput, type ConfiguratorUIRenderContext, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { SpaceConfiguratorRpc, SpaceConfiguratorValues, SpaceHookStatus, SpaceStatus } from "./space-configurator-types";

// Copied from src/space-connection.ts (parseSpaceAddress), since a configurator module may import
// nothing else; a test keeps the two in step. Shape only: the server checks the company and the
// Space with the person's own access, and binding needs the connection they confirmed in InferLab.
const SPACE_ADDRESS = /^inferops:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*\/space$/;
const SPACE_PATTERN = "inferops://*.*/space";
const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 2000;

type Context = ConfiguratorUIRenderContext<SpaceConfiguratorRpc, SpaceConfiguratorValues>;
type View = { state: "idle" } | { state: "waiting" } | { state: "error"; message: string };

let view: View = { state: "idle" };
let generation = 0;
let rerender: () => void = () => {};
/** This account's Space Hooks on the connected address, read once per address (FAC-408). */
let hooks: { address: string; list: SpaceHookStatus[] | "loading" | { failed: string } } | null = null;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const valid = (address: string | null | undefined) => typeof address === "string" && SPACE_ADDRESS.test(address.trim());

/**
 * From the click, so the browser allows the pop-up: records the Space, asks the Workshop to open
 * InferLab's confirm, then waits for the connection to be committed.
 */
async function connect({ values, setValues, ui, ensureResources }: Context): Promise<void> {
  const run = ++generation;
  const address = values.address?.trim();
  view = { state: "waiting" };
  rerender();
  try {
    await ui.choose(address);
    const held = await ensureResources([SPACE_PATTERN]);
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (run !== generation) return;
      const status: SpaceStatus = await ui.status(address);
      if (run !== generation) return;
      if (status.state === "connected") {
        view = { state: "idle" };
        hooks = null; // a new connection: each hook's standing changes with it
        setValues({ connected: "yes" });
        return;
      }
      if (held || Date.now() > deadline) break;
      await sleep(POLL_MS);
    }
    view = { state: "error", message: "The Space wasn't connected. Try again, and confirm it in InferLab." };
  } catch (error) {
    if (run !== generation) return;
    view = { state: "error", message: error instanceof Error ? error.message : "Connecting the Space failed." };
  }
  rerender();
}

/** Reads the Space's hooks once for `address`, then draws them. */
function loadHooks(ui: Context["ui"], address: string): void {
  if (hooks?.address === address) return;
  hooks = { address, list: "loading" };
  ui.hooks(address).then(
    list => { if (hooks?.address === address) hooks = { address, list }; rerender(); },
    error => {
      if (hooks?.address === address) {
        hooks = { address, list: { failed: error instanceof Error ? error.message : "Reading the Space Hooks failed." } };
      }
      rerender();
    });
}

/** Each Space Hook, active or inactive with the reason. Nothing while none are bound. */
function HookList({ address }: { address: string }) {
  if (hooks?.address !== address || hooks.list === "loading") return null;
  if (!Array.isArray(hooks.list)) return <Notice tone="error">{hooks.list.failed}</Notice>;
  if (hooks.list.length === 0) return null;
  return <Section title="Space Hooks">
    {/* Never name this parameter `h`: the frame compiles JSX to `h(...)`, which it would shadow. */}
    {hooks.list.map(hook => hook.active
      ? <Notice>Active: watches {hook.types.join(", ")}.</Notice>
      : <Notice tone="error">Inactive: watches {hook.types.join(", ")}. {hook.reason}</Notice>)}
  </Section>;
}

export default {
  initial: {},

  isReady({ values }) {
    return valid(values.address) && values.connected === "yes";
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    return SPACE_ADDRESS.test(resourceUrl) ? { address: resourceUrl } : {};
  },

  resourceUrl({ values, ui }) {
    return ui.resourceUrl(values.address?.trim());
  },

  render(context) {
    const { values, setValues, ui } = context;
    rerender = () => setValues({});
    const ready = valid(values.address);
    const address = values.address?.trim() ?? "";
    if (ready && values.connected === "yes") loadHooks(ui, address);
    return <Section>
      <Field label="InferOps Space address"
        description="The Space's inferops:// address, such as inferops://acme.operations/space. Your Gadgets read only what you confirm in InferLab: its business summary, invoices and CRM deals, and its invoice and deal events.">
        <TextInput
          name="address"
          value={values.address}
          placeholder="inferops://<company>.<space>/space"
          onChange={address => { generation++; view = { state: "idle" }; setValues({ address, connected: null }); }}
        />
      </Field>
      {values.connected === "yes"
        ? <Notice>Connected. Only you use this connection; you can end it in InferLab under Settings, Connected apps.</Notice>
        : view.state === "waiting"
          ? <Notice>Waiting for you to confirm the connection in InferLab.</Notice>
          : <Notice tone={view.state === "error" ? "error" : "info"}
              action={{ label: "Connect in InferLab", disabled: !ready, onClick: () => void connect(context) }}>
              {view.state === "error" ? view.message : "InferLab shows you exactly what this connection reads, and asks you to confirm it."}
            </Notice>}
      {ready && values.connected === "yes" ? <HookList address={address} /> : null}
    </Section>;
  },
} satisfies ConfiguratorUISpec<SpaceConfiguratorRpc, SpaceConfiguratorValues>;
