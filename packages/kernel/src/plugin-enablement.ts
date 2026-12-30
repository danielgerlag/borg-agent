import { z } from "@borg-agent/plugin-sdk";

export const PLUGIN_ENABLEMENT_NAMESPACE = "system.plugins";

/** Manifest ids. Shared with distribution validation. */
export const pluginIdPattern = /^[a-z0-9]+(?:[.-][a-z0-9-]+)+$/;

const pluginIdSchema = z.string().regex(pluginIdPattern);

/** Only explicit choices are stored. Absent ids follow the current distribution. */
export const pluginEnablementSchema = z.record(pluginIdSchema, z.boolean());
