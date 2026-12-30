import type { ConfigStoreProvider, SecretStoreProvider } from "@borg-agent/plugin-sdk/capabilities";
import type { PluginSource } from "@borg-agent/kernel";
import {
  definePlugin,
  type BorgPluginManifest,
  type JsonValue,
  type StoreEntry,
  type StorePage,
  type StoreTransactionOperation,
} from "@borg-agent/plugin-sdk";

class MemoryConfigStore implements ConfigStoreProvider {
  readonly configs = new Map<string, JsonValue>();
  readonly values = new Map<string, Map<string, JsonValue>>();

  async readConfig(namespace: string): Promise<unknown | undefined> {
    return this.configs.get(namespace);
  }

  async writeConfig(namespace: string, value: JsonValue): Promise<void> {
    this.configs.set(namespace, value);
  }

  async getStore(
    namespace: string,
    key: string,
  ): Promise<JsonValue | undefined> {
    return this.values.get(namespace)?.get(key);
  }

  async listStore(
    namespace: string,
    prefix: string,
    page?: StorePage,
  ): Promise<readonly StoreEntry[]> {
    return [...(this.values.get(namespace) ?? new Map()).entries()]
      .filter(([key]) => key.startsWith(prefix) &&
        (page?.after === undefined || Buffer.compare(Buffer.from(key), Buffer.from(page.after)) > 0))
      .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .slice(0, page?.limit)
      .map(([key, value]) => ({ key, value }));
  }

  async applyStoreTransaction(
    namespace: string,
    operations: readonly StoreTransactionOperation[],
  ): Promise<void> {
    const next = new Map(this.values.get(namespace));
    for (const operation of operations) {
      if (operation.type === "set") {
        next.set(operation.key, operation.value);
      } else {
        next.delete(operation.key);
      }
    }
    this.values.set(namespace, next);
  }
}

class MemorySecretStore implements SecretStoreProvider {
  readonly kind = "development" as const;
  readonly values = new Map<string, string>();

  async get(namespace: string, key: string): Promise<string | undefined> {
    return this.values.get(`${namespace}:${key}`);
  }

  async set(namespace: string, key: string, value: string): Promise<void> {
    this.values.set(`${namespace}:${key}`, value);
  }

  async delete(namespace: string, key: string): Promise<void> {
    this.values.delete(`${namespace}:${key}`);
  }

  async has(namespace: string, key: string): Promise<boolean> {
    return this.values.has(`${namespace}:${key}`);
  }
}

export function sourceFor(definition: {
  readonly id: string;
  readonly version: string;
  readonly engines: { readonly borg: string };
  readonly permissions: readonly string[];
  readonly contributes: BorgPluginManifest["contributes"];
  activate: NonNullable<
    Parameters<typeof definePlugin>[0]["activate"]
  >;
}): PluginSource {
  const manifest = {
    id: definition.id,
    version: definition.version,
    engines: definition.engines,
    main: `${definition.id}/main`,
    permissions: definition.permissions,
    contributes: definition.contributes,
  } as const satisfies BorgPluginManifest;
  return {
    manifest,
    loadMain: async () =>
      definePlugin({
        id: manifest.id,
        version: manifest.version,
        engines: manifest.engines,
        permissions: manifest.permissions,
        contributes: manifest.contributes,
        activate: definition.activate,
      }),
  };
}

export function memoryConfigSource(): PluginSource {
  return sourceFor({
    id: "starter.config",
    version: "0.1.0",
    engines: { borg: "^0.2.0" },
    permissions: [],
    contributes: { kinds: ["configStore"] },
    activate(context) {
      context.capability("borg.persistence", "^1").registerConfigStore(new MemoryConfigStore());
    },
  });
}

export function memorySecretSource(): PluginSource {
  return sourceFor({
    id: "starter.secrets",
    version: "0.1.0",
    engines: { borg: "^0.2.0" },
    permissions: [],
    contributes: { kinds: ["secretStore"] },
    activate(context) {
      context.capability("borg.persistence", "^1").registerSecretStore(new MemorySecretStore());
    },
  });
}
