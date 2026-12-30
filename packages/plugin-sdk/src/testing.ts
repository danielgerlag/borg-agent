import { CapabilityError, checkCapabilityVersion, type PluginContext, type PluginDefinition } from "./index";
import type { PluginCapabilities } from "./capabilities";

export interface PluginTestHarness {
  readonly plugin: PluginDefinition;
  readonly context: PluginContext;
  deactivate(): Promise<void>;
}

export async function createTestHarness(
  plugin: PluginDefinition,
  context: PluginContext,
): Promise<PluginTestHarness> {
  if (plugin.id !== context.pluginId) {
    throw new Error(
      `Plugin ${plugin.id} cannot activate in harness context ${context.pluginId}`,
    );
  }
  const activation = await plugin.activate(context);
  let active = true;
  return {
    plugin,
    context,
    deactivate: async () => {
      if (!active) {
        return;
      }
      active = false;
      try {
        await plugin.deactivate?.(context);
      } finally {
        await activation?.dispose();
      }
    },
  };
}

/** Supply only the services exercised by the test. Missing host methods fail on use. */
export function createFakePluginContext(
  overrides: Partial<PluginContext & PluginCapabilities> = {},
): PluginContext {
  function missing<T>(service: string): T {
    return new Proxy({}, {
      get(_, key) {
        throw new Error(`Provide a fake for ${service}.${String(key)}`);
      },
    }) as T;
  }
  return {
    pluginId: overrides.pluginId ?? "test.plugin",
    signal: overrides.signal ?? new AbortController().signal,
    host: overrides.host ?? { version: "0.2.0", platform: "test" },
    logger: overrides.logger ?? console,
    bus: overrides.bus ?? missing("bus"),
    config: overrides.config ?? missing("config"),
    store: overrides.store ?? missing("store"),
    secrets: overrides.secrets ?? missing("secrets"),
    tools: overrides.tools ?? missing("tools"),
    models: overrides.models ?? missing("models"),
    loops: overrides.loops ?? missing("loops"),
    interactions: overrides.interactions ?? missing("interactions"),
    prompts: overrides.prompts ?? missing("prompts"),
    capability: (<K extends keyof PluginCapabilities>(
      id: `borg.${K}`, range: string,
    ): PluginCapabilities[K] => {
      const key = id.slice(5) as K;
      const value = overrides[key];
      if (!Object.hasOwn(overrides, key) || value === undefined) {
        if (overrides.capability) return overrides.capability(id, range);
        throw new CapabilityError(id, "unavailable", "no fake provided");
      }
      checkCapabilityVersion(id, range);
      return value;
    }),
  };
}
