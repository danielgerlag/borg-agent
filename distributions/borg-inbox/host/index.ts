import { createKernel, type KernelHost, type PluginSource } from "@borg-agent/kernel";
import { definePlugin } from "@borg-agent/plugin-sdk";
import type { SecretStoreProvider } from "@borg-agent/plugin-sdk/capabilities";
import { inboxModules } from "./modules";
import { pluginSources } from "@borg/host-services/headless";
import { borg, dependencies } from "../package.json";
import { inboxDistribution } from "../src";

// The desktop vault uses Electron safeStorage. A Node embedder supplies its OS vault.
function osSecrets(store: SecretStoreProvider): PluginSource {
  if (store.kind !== "os") throw new Error("Borg Inbox requires an OS secret store");
  const manifest = {
    id: "borg.secrets.os",
    version: "0.1.0",
    engines: { borg: "^0.2.0" },
    main: "@borg/distribution-borg-inbox/host",
    permissions: [],
    contributes: { kinds: ["secretStore"] },
  };
  return {
    manifest,
    loadMain: async () => definePlugin({
      ...manifest,
      activate(context) {
        return context.capability("borg.persistence", "^1").registerSecretStore(store);
      },
    }),
  };
}

export function createInboxKernel(host: KernelHost, secrets: SecretStoreProvider) {
  return createKernel({
    distribution: inboxDistribution,
    host,
    plugins: [...pluginSources(dependencies, require, borg.hostOnly), osSecrets(secrets)],
    modules: inboxModules,
    resolveSecretStore: async () => "borg.secrets.os",
  });
}
