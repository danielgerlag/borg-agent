import type { PluginSource } from "@borg-agent/kernel";
import type { PluginDefinition } from "@borg-agent/plugin-sdk";

/** Resolve static manifests in the distribution and defer loading code until activation. */
export function pluginSources(
  dependencies: Readonly<Record<string, string>>,
  fromDistribution: NodeRequire,
  hostOnly: readonly string[],
): PluginSource[] {
  return Object.keys(dependencies)
    .filter((name) => name.startsWith("@borg/plugin-") && !hostOnly.includes(name))
    .map((name) => ({
      manifest: fromDistribution(`${name}/borg.plugin.json`),
      loadMain: async () => fromDistribution(`${name}/main`).default as PluginDefinition,
    }));
}
