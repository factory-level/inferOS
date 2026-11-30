import { Field, h, Section, TextInput, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { McpConfiguratorRpc, McpConfiguratorValues } from "./mcp-configurator-types";

export default {
  initial: {},
  isReady({ values }) { return !!values.address?.trim(); },
  initialValuesFromResourceUrl({ resourceUrl }) { return { address: resourceUrl }; },
  resourceUrl({ values, ui }) { return ui.resourceUrl(values.address?.trim()); },
  render({ values, setValues }) {
    return <Section>
      <Field label="inferlab or inferCRM Space"
        description="Use inferlab-mcp://company.space/ or infercrm://company.space/. Append #tool=tool_name to grant individual tools. Your source permissions still apply.">
        <TextInput name="address" value={values.address}
          placeholder="inferlab-mcp://company.space/"
          onChange={address => setValues({ address })} />
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<McpConfiguratorRpc, McpConfiguratorValues>;
