import { hostCapabilities } from "../../host-services/src/capabilities";
import { react } from "../../../plugins/loop-strategies/src";
import {
  channelInboundMessage,
  defineCommand,
  defineEvent,
  feedbackAnswerSchema,
  interactionSourceSchema,
  modelOperationKeySchema,
} from "@borg-agent/contracts";
import {
  definePlugin,
  defineTool,
  defineToolProvider,
  type BorgPluginManifest,
  type JsonValue,
  type LlmProviderContribution,
  type PluginContext,
  type ProviderEgress,
  type StoreEntry,
  type StoreTransactionOperation,
  z,
} from "@borg-agent/plugin-sdk";
import type { ConfigStoreProvider, PluginProcess, SecretStoreProvider } from "@borg-agent/plugin-sdk/capabilities";
import { describe, expect, it, vi } from "vitest";
import { CostLedger } from "../../../plugins/usage/src/cost-ledger";
import { NetworkService } from "../../host-services/src/network-service";
import { OAuthService } from "../../host-services/src/oauth-service";
import { PersonaService } from "../../../plugins/personas/src/persona-service";
import { ProcessSupervisor } from "../../../plugins/sandbox/src/process-supervisor";
import { TlsService } from "../../host-services/src/tls-service";
import {
  CommandEventBus,
  CommandInvocationError,
  ConfigFacade,
  DurableModelCallJournal,
  ExecutionSecurityService,
  InteractionService,
  LoopManager,
  ModelGateway,
  PluginManager,
  PersistenceRegistry,
  PLUGIN_ENABLEMENT_NAMESPACE,
  pluginEnablementSchema,
  ScannerRegistry,
  satisfiesBorgEngine,
  SecretFacade,
  SkillService,
  StoreFacade,
  ToolService,
  TrustAuthorizer,
  type PluginSource,
} from "../src";

const feedbackAsk = defineCommand({
  id: "borg.feedback.ask",
  input: z
    .object({
      prompt: z.string().min(1),
      form: z.literal("text"),
      source: interactionSourceSchema
        .omit({ pluginId: true, feature: true })
        .default({}),
    })
    .strict(),
  output: z.object({
    interactionId: z.string().uuid(),
    answer: feedbackAnswerSchema,
  }),
  timeoutMs: 86_405_000,
});

const feedbackResolved = defineEvent({
  id: "borg.feedback.resolved",
  payload: z.object({
    interactionId: z.string().uuid(),
    source: interactionSourceSchema,
    status: z.enum(["answered", "cancelled", "timed_out"]),
  }),
});

const ping = defineCommand({
  id: "test.ping",
  input: z.object({ value: z.string() }),
  output: z.object({ echoed: z.string() }),
});

const TEST_PROVIDER_EGRESS = {
  kind: "remote",
  capacity: "internal",
  destination: "https://models.test.invalid/v1/generate",
} satisfies ProviderEgress;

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
  ): Promise<readonly StoreEntry[]> {
    const values =
      this.values.get(namespace) ?? new Map<string, JsonValue>();
    return [...values.entries()]
      .filter(([key]) => key.startsWith(prefix))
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

function createModelRuntime() {
  const persistence = new PersistenceRegistry();
  persistence.registerConfigStore(
    "test.model-store",
    new MemoryConfigStore(),
  );
  const store = new StoreFacade(persistence);
  const interactions = new InteractionService();
  const costs = new CostLedger();
  const scanners = new ScannerRegistry();
  scanners.register("test.security", {
    id: "test.security.allow-model-io",
    stages: ["model_input", "model_output"],
    scan: async () => [],
  });
  const authorizer = new TrustAuthorizer(interactions);
  const executions = new ExecutionSecurityService(store);
  const tools = new ToolService(interactions, {
    executions,
    scanners,
    authorizer,
  });
  const models = new ModelGateway({
    journal: new DurableModelCallJournal(store),
    executions,
    scanners,
    authorizer,
  });
  models.subscribeUsage((event) => costs.record(event));
  return { costs, executions, interactions, models, tools };
}

function registerModelProvider(
  models: ModelGateway,
  ownerPluginId: string,
  provider: LlmProviderContribution,
) {
  return models.registerProvider(ownerPluginId, provider);
}

async function bindTestExecution(
  executions: ExecutionSecurityService,
  ownerPluginId: string,
  operationId: string,
) {
  return await executions.bind(
    ownerPluginId,
    {
      mode: "root",
      subject: {
        kind: "plugin-manager-test",
        id: operationId,
      },
      classification: "internal",
      provenance: {
        kind: "plugin",
        id: "borg.kernel.plugin-manager-test",
      },
    },
    "detached",
  );
}

async function createEnablementManager(disabled: readonly string[] = []) {
  const persistence = new PersistenceRegistry();
  persistence.registerConfigStore("test.config", new MemoryConfigStore());
  const config = new ConfigFacade(persistence);
  config.registerSchema(PLUGIN_ENABLEMENT_NAMESPACE, pluginEnablementSchema);
  if (disabled.length > 0) {
    await config.update(PLUGIN_ENABLEMENT_NAMESPACE, Object.fromEntries(disabled.map((id) => [id, false])));
  }
  const bus = new CommandEventBus();
  return {
    bus,
    config,
    manager: new PluginManager(bus, "0.1.0", { config }),
  };
}

function createSource(id: string, engine = "^0.1.0"): PluginSource {
  const manifest = {
    id,
    version: "0.1.0",
    engines: { borg: engine },
    main: `${id}/main`,
    permissions: [],
    contributes: {
      commands: [ping.id],
    },
  } as const satisfies BorgPluginManifest;

  return {
    manifest,
    loadMain: async () =>
      definePlugin({
        id,
        version: manifest.version,
        engines: manifest.engines,
        permissions: manifest.permissions,
        contributes: manifest.contributes,
        activate(context) {
          context.bus.handle(ping, ({ value }) => ({ echoed: value }));
        },
      }),
  };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

describe.each([false, true])("concurrent lifecycle (isolated = %s)", (isolated) => {
  const id = "test.toggle";
  async function prepare(defer: "load" | "activate") {
    const runtime = await createEnablementManager(isolated ? [] : [id]);
    const entered = gate();
    const resume = gate();
    const disposed = gate();
    const aborted = vi.fn();
    const dispose = vi.fn(disposed.release);
    const activated = vi.fn();
    const manifest = createSource(id).manifest as BorgPluginManifest;
    let loads = 0;
    const source: PluginSource = {
      manifest,
      ...(isolated && { isolation: { grantedPermissions: [] } }),
      async loadMain() {
        const instance = ++loads;
        if (instance === 1 && defer === "load") {
          entered.release();
          await resume.wait;
        }
        return definePlugin({
          ...manifest,
          async activate(ctx) {
            activated(instance);
            ctx.bus.handle(ping, () => ({ echoed: String(instance) }));
            if (instance === 1) {
              ctx.signal.addEventListener("abort", aborted);
              entered.release();
              await resume.wait;
              return { dispose };
            }
          },
        });
      },
    };
    await runtime.manager.activateAll([source]);
    const enabling = runtime.manager.setEnabled(id, true);
    await entered.wait;
    return { ...runtime, enabling, resume, disposed, dispose, activated, aborted };
  }

  it("disables without waiting for loadMain and never calls the stale definition", async () => {
    const { manager, enabling, resume, activated, config } = await prepare("load");
    await manager.setEnabled(id, false);
    resume.release();
    await enabling;
    expect(activated).not.toHaveBeenCalled();
    expect(manager.listCatalog()[0]).toMatchObject({ status: "disabled", enabled: false });
    expect(await config.get(PLUGIN_ENABLEMENT_NAMESPACE)).toEqual(isolated ? {} : { [id]: false });
  });

  it("aborts activation, disposes late results once and never publishes staged commands", async () => {
    const { manager, enabling, resume, aborted, disposed, dispose, bus } = await prepare("activate");
    await manager.setEnabled(id, false);
    expect(aborted).toHaveBeenCalledOnce();
    expect(bus.provides(ping)).toBe(false);
    resume.release();
    await Promise.all([enabling, disposed.wait]);
    expect(dispose).toHaveBeenCalledOnce();
    expect(manager.isActive(id)).toBe(false);
    expect(bus.provides(ping)).toBe(false);
  });

  it("a late activation cannot overwrite the next instance or its preferences", async () => {
    const { manager, enabling, resume, disposed, dispose, bus, config } = await prepare("activate");
    const disabling = manager.setEnabled(id, false);
    const reenabled = manager.setEnabled(id, true);
    await Promise.all([enabling, disabling, reenabled]);
    resume.release();
    await disposed.wait;
    expect(await bus.invoke(ping, { value: "ok" })).toEqual({ echoed: "2" });
    expect(manager.getActivePluginIds()).toEqual([id]);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await config.get(PLUGIN_ENABLEMENT_NAMESPACE)).toEqual(isolated ? {} : { [id]: true });
    await manager.deactivateAll();
  });

  it("shutdown cancels an activation and invalidates a queued enable", async () => {
    const { manager, resume, enabling, disposed, dispose, aborted, bus } = await prepare("activate");
    const queued = manager.setEnabled(id, true);
    await manager.deactivateAll();
    resume.release();
    await Promise.all([enabling, queued, disposed.wait]);
    expect(manager.getActivePluginIds()).toEqual([]);
    expect(bus.provides(ping)).toBe(false);
    expect(aborted).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe("PluginManager", () => {
  it("exposes only core services and reports incompatible capability versions at activation", async () => {
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", {
      capabilities: hostCapabilities({ costs: new CostLedger() }),
    });
    const manifest = {
      id: "test.capabilities",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      permissions: ["cost.read", "sandbox.run"],
      main: "test.capabilities/main",
      contributes: {},
    };
    await expect(manager.activate({
      manifest,
      loadMain: async () => definePlugin({
        ...manifest,
        activate(context) {
          expect(context).not.toHaveProperty("cost");
          expect(context).not.toHaveProperty("http");
          expect(context.capability("borg.cost", "^1")).toBe(
            context.capability("borg.cost", ">=1.0.0 <2.0.0"),
          );
          expect(() => context.capability("borg.http", "^1")).toThrow(/network:dynamic/);
          expect(() => context.capability("borg.sandbox", "^1")).toThrow(/host did not install/);
          context.capability("borg.cost", "^2");
        },
      }),
    })).rejects.toThrow(/borg.cost.*requested \^2.*1.0.0/);
    expect(manager.isActive(manifest.id)).toBe(false);
  });

  it("enforces read-only access and revokes cached host capabilities at deactivation", async () => {
    const persistence = new PersistenceRegistry();
    persistence.registerConfigStore("test.store", new MemoryConfigStore());
    const personas = new PersonaService(new StoreFacade(persistence));
    await personas.initialize();
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", {
      capabilities: hostCapabilities({ personas }),
    });
    const manifest = {
      id: "test.reader",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.reader/main",
      permissions: ["personas.read"],
      contributes: {},
    };
    let read: (() => string) | undefined;
    await manager.activate({
      manifest,
      loadMain: async () => definePlugin({
        ...manifest,
        activate(context) {
          const service = context.capability("borg.personas", "^1");
          read = () => service.getDefault().id;
          expect(() => service.update("system/general", { name: "Edited" })).toThrow(/personas.write/);
        },
      }),
    });
    expect(read?.()).toBe("system/general");
    await manager.deactivate(manifest.id);
    expect(read).toThrow(/no longer active/);
  });

  it("aborts sandbox operations and releases host resources when activation fails", async () => {
    let signal: AbortSignal | undefined;
    const capabilities = hostCapabilities({
      sandbox: {
        async run(input) {
          signal = input.signal;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    const release = vi.spyOn(capabilities, "release");
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", { capabilities });
    const manifest = {
      id: "test.failed",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.failed/main",
      permissions: ["sandbox.run"],
      contributes: {},
    };
    await expect(manager.activate({
      manifest,
      loadMain: async () => definePlugin({
        ...manifest,
        async activate(context) {
          await context.capability("borg.sandbox", "^1").run({ kind: "node", root: "/" });
          expect(signal?.aborted).toBe(false);
          throw new Error("activation stopped");
        },
      }),
    })).rejects.toThrow(/activation stopped/);
    expect(signal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledWith(manifest.id);
  });

  it("loads an in-process plugin and disposes its command", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");

    await expect(manager.activate(createSource("test.echo"))).resolves.toMatchObject({
      status: "active",
    });
    await expect(bus.invoke(ping, { value: "hello" })).resolves.toEqual({
      echoed: "hello",
    });

    await manager.deactivate("test.echo");
    await expect(bus.invoke(ping, { value: "after" })).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("refuses plugins that declare kernel-only events", async () => {
    const manager = new PluginManager(new CommandEventBus(), "0.1.0");
    const id = "test.forged-inbound";
    const manifest = {
      id,
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: `${id}/main`,
      permissions: [],
      contributes: {
        events: [channelInboundMessage.id],
      },
    } as const satisfies BorgPluginManifest;

    await expect(
      manager.activate({
        manifest,
        loadMain: async () =>
          definePlugin({
            id,
            version: manifest.version,
            engines: manifest.engines,
            permissions: manifest.permissions,
            contributes: manifest.contributes,
            activate() {},
          }),
      }),
    ).rejects.toThrow(/reserved by the kernel/);
    expect(manager.isActive(id)).toBe(false);
  });

  it("issues scoped renderer capabilities that expire on deactivation", async () => {
    const manager = new PluginManager(new CommandEventBus(), "0.1.0");
    await manager.activate(createSource("test.capability"));
    const metadata = manager.getActivePluginMetadata()[0];

    expect(metadata?.uiCapability).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(manager.resolveUiCapability(metadata?.uiCapability ?? "")).toBe(
      "test.capability",
    );

    await manager.deactivate("test.capability");
    expect(manager.resolveUiCapability(metadata?.uiCapability ?? "")).toBeUndefined();
  });

  it("activates a default-satisfiable config store through the constrained bootstrap", async () => {
    const persistence = new PersistenceRegistry();
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", {
      persistence,
    });
    const provider: ConfigStoreProvider = {
      readConfig: async () => undefined,
      writeConfig: async () => undefined,
      getStore: async () => undefined,
      listStore: async () => [],
      applyStoreTransaction: async () => undefined,
    };
    const manifest = {
      id: "test.config",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.config/main",
      permissions: [],
      contributes: { kinds: ["configStore"] },
    } as const satisfies BorgPluginManifest;

    await expect(
      manager.activateConfigStore({
        manifest,
        loadMain: async () =>
          definePlugin({
            ...manifest,
            configSchema: z.object({
              mode: z.string().default("safe"),
            }),
            activate(context) {
              context.capability("borg.persistence", "^1").registerConfigStore(provider);
            },
          }),
      }),
    ).resolves.toMatchObject({ status: "active" });
    expect(persistence.hasConfigStore()).toBe(true);
  });

  it("rejects bootstrap config defaults that are not JSON documents", async () => {
    const persistence = new PersistenceRegistry();
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", {
      persistence,
    });
    const activate = vi.fn();
    const manifest = {
      id: "test.invalid-config",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.invalid-config/main",
      permissions: [],
      contributes: { kinds: ["configStore"] },
    } as const satisfies BorgPluginManifest;

    await expect(
      manager.activateConfigStore({
        manifest,
        loadMain: async () =>
          definePlugin({
            ...manifest,
            configSchema: z.string().default("not-an-object"),
            activate,
          }),
      }),
    ).rejects.toThrow(/requires unavailable configuration/);
    expect(activate).not.toHaveBeenCalled();
  });

  it("rejects an incompatible engine before importing plugin code", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const loadMain = vi.fn(createSource("test.future", "^2.0.0").loadMain);

    await expect(
      manager.activate({
        ...createSource("test.future", "^2.0.0"),
        loadMain,
      }),
    ).resolves.toMatchObject({
      id: "test.future",
      status: "incompatible",
    });
    expect(loadMain).not.toHaveBeenCalled();
  });

  it("rejects a malformed engine range before importing plugin code", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const loadMain = vi.fn(createSource("test.invalid-range", "not-semver || ").loadMain);

    await expect(
      manager.activate({
        ...createSource("test.invalid-range", "not-semver || "),
        loadMain,
      }),
    ).resolves.toMatchObject({
      status: "incompatible",
    });
    expect(loadMain).not.toHaveBeenCalled();
  });

  it("fails the second plugin that claims an existing command", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    await manager.activate(createSource("test.first"));

    await expect(manager.activate(createSource("test.second"))).rejects.toThrow(
      /already handled/,
    );
    expect(manager.getRecords()).toContainEqual(
      expect.objectContaining({ id: "test.second", status: "failed" }),
    );
    await expect(bus.invoke(ping, { value: "owner" })).resolves.toEqual({
      echoed: "owner",
    });
  });

  it("checks each method against effective grants and revokes cached handles", async () => {
    const persistence = new PersistenceRegistry();
    persistence.registerConfigStore("test.config", new MemoryConfigStore());
    const skills = new SkillService(new StoreFacade(persistence));
    await skills.initialize();
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", { skills });
    const changed = defineEvent({ id: "test.changed", payload: z.object({}) });
    const manifest = {
      id: "test.scoped",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.scoped/main",
      permissions: ["personas.read", "personas.write"],
      contributes: { events: [changed.id] },
    };
    const contexts: PluginContext[] = [];
    const source = {
      manifest,
      isolation: { grantedPermissions: ["personas.read"] },
      loadMain: async () => definePlugin({
        ...manifest,
        activate(context) { contexts.push(context); },
      }),
    };
    await manager.activate(source);
    const original = contexts[0]!;
    const handle = original.capability("borg.skills", "^1");
    expect(handle.list()).toEqual([]);
    expect(() => handle.archive("test.skill")).toThrow(/was not granted permission personas.write/);
    expect(manager.hasPermission(manifest.id, "personas.write")).toBe(false);
    expect(manager.listCatalog()[0]?.isolation).toEqual({
      declaredPermissions: manifest.permissions,
      grantedPermissions: ["personas.read"],
    });
    await manager.deactivate(manifest.id);
    expect(() => handle.list()).toThrow(/no longer active/);
    expect(() => original.capability("borg.skills", "^1")).toThrow(/no longer active/);
    await manager.activate(source);
    expect(() => original.bus.emit(changed, {})).toThrow(/outside its active lifecycle/);
    await contexts[1]!.bus.emit(changed, {});
    await manager.deactivate(manifest.id);
  });

  it("rolls back an earlier registration when another fails during commit", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const manifest = createSource("test.partial").manifest as BorgPluginManifest;
    const register = vi.spyOn(bus, "handle");
    await expect(manager.activate({
      manifest,
      loadMain: async () => definePlugin({
        ...manifest,
        activate(context) {
          context.bus.handle(ping, ({ value }) => ({ echoed: value }));
          context.bus.handle(ping, ({ value }) => ({ echoed: value }));
          expect(register).not.toHaveBeenCalled();
        },
      }),
    })).rejects.toThrow(/already handled/);
    expect(register).toHaveBeenCalledTimes(2);
    expect(bus.provides(ping)).toBe(false);
    await manager.activate(createSource("test.replacement"));
    await expect(bus.invoke(ping, { value: "ok" })).resolves.toEqual({ echoed: "ok" });
    await manager.deactivateAll();
  });

  it("does not publish a command when activation later fails", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const source = createSource("test.rollback");

    await expect(
      manager.activate({
        manifest: source.manifest,
        loadMain: async () =>
          definePlugin({
            id: "test.rollback",
            version: "0.1.0",
            engines: { borg: "^0.1.0" },
            permissions: [],
            contributes: { commands: [ping.id] },
            activate(context) {
              context.bus.handle(ping, ({ value }) => ({ echoed: value }));
              throw new Error("activation failed");
            },
          }),
      }),
    ).rejects.toThrow("activation failed");
    expect(bus.provides(ping)).toBe(false);
  });

  it("keeps staged commands private while activation is pending", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const manifest = {
      id: "test.pending",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.pending/main",
      permissions: [],
      contributes: { commands: [ping.id] },
    } as const satisfies BorgPluginManifest;
    let releaseActivation: (() => void) | undefined;
    const enteredActivation = new Promise<void>((resolveEntered) => {
      releaseActivation = resolveEntered;
    });
    let continueActivation: (() => void) | undefined;
    const activationGate = new Promise<void>((resolveGate) => {
      continueActivation = resolveGate;
    });
    const activation = manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          id: manifest.id,
          version: manifest.version,
          engines: manifest.engines,
          permissions: manifest.permissions,
          contributes: manifest.contributes,
          async activate(context) {
            context.bus.handle(ping, ({ value }) => ({ echoed: value }));
            releaseActivation?.();
            await activationGate;
          },
        }),
    });

    await enteredActivation;
    expect(bus.provides(ping)).toBe(false);
    continueActivation?.();
    await activation;
    expect(bus.provides(ping)).toBe(true);
  });

  it("can reactivate a plugin after deactivation", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const source = createSource("test.restart");

    await manager.activate(source);
    await manager.deactivate("test.restart");
    await expect(manager.activate(source)).resolves.toMatchObject({ status: "active" });
    await expect(bus.invoke(ping, { value: "again" })).resolves.toEqual({
      echoed: "again",
    });
  });

  it("bounds a plugin that never finishes deactivating", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0", { shutdownTimeoutMs: 5 });
    const manifest = {
      id: "test.hanging-shutdown",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.hanging-shutdown/main",
      permissions: [],
      contributes: {},
    } as const satisfies BorgPluginManifest;

    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          id: manifest.id,
          version: manifest.version,
          engines: manifest.engines,
          permissions: manifest.permissions,
          contributes: manifest.contributes,
          activate: () => ({
            dispose: () => new Promise<void>(() => {}),
          }),
          deactivate: () => new Promise<void>(() => {}),
        }),
    });

    vi.useFakeTimers();
    try {
      const timedOut = expect(manager.deactivate(manifest.id)).rejects.toThrow(
        /deactivation exceeded 5ms/,
      );
      await vi.advanceTimersByTimeAsync(5);
      await timedOut;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(manager.getRecords()).toContainEqual(
      expect.objectContaining({ id: manifest.id, status: "disabled" }),
    );
  });

  it("continues deactivating earlier plugins after a shutdown failure", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0", { shutdownTimeoutMs: 5 });
    const healthyDeactivation = vi.fn();
    const createLifecycleSource = (
      id: string,
      deactivate: () => void | Promise<void>,
    ): PluginSource => {
      const manifest = {
        id,
        version: "0.1.0",
        engines: { borg: "^0.1.0" },
        main: `${id}/main`,
        permissions: [],
        contributes: {},
      } as const satisfies BorgPluginManifest;
      return {
        manifest,
        loadMain: async () =>
          definePlugin({
            id,
            version: manifest.version,
            engines: manifest.engines,
            permissions: manifest.permissions,
            contributes: manifest.contributes,
            activate() {},
            deactivate,
          }),
      };
    };

    await manager.activate(
      createLifecycleSource("test.healthy-shutdown", healthyDeactivation),
    );
    await manager.activate(
      createLifecycleSource("test.failed-shutdown", () => {
        throw new Error("shutdown failed");
      }),
    );

    await manager.deactivateAll();
    expect(healthyDeactivation).toHaveBeenCalledOnce();
    expect(manager.getActivePluginIds()).toEqual([]);
  });

  it("revokes outbound bus access from a deactivated plugin context", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    const source = createSource("test.revoked-context");
    let capturedContext: PluginContext | undefined;

    await manager.activate({
      manifest: source.manifest,
      loadMain: async () => {
        const loaded = await source.loadMain();
        const definition = "default" in loaded ? loaded.default : loaded;
        return {
          ...definition,
          activate(context: PluginContext) {
            capturedContext = context;
            return definition.activate(context);
          },
        };
      },
    });
    await manager.deactivate("test.revoked-context");

    expect(() => capturedContext?.bus.invoke(ping, { value: "late" })).toThrow(
      /no longer active/,
    );
  });

  it("revokes tool and model contributions before deactivation completes", async () => {
    const bus = new CommandEventBus();
    const { executions, models, tools } = createModelRuntime();
    const execution = await bindTestExecution(
      executions,
      "test.runtime-client",
      "runtime-provider-revocation",
    );
    const manager = new PluginManager(bus, "0.1.0", {
      tools,
      models,
      executions,
      shutdownTimeoutMs: 1_000,
    });
    let finishDeactivation: (() => void) | undefined;
    const manifest = {
      id: "test.runtime-provider",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.runtime-provider/main",
      permissions: ["tools.register", "models.register"],
      contributes: { kinds: ["tool", "llmProvider"] },
    } as const satisfies BorgPluginManifest;
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.tools.register(
              defineTool({
                id: "test.runtime-tool",
                description: "Runtime tool",
                input: z.object({}).strict(),
                output: z.object({ done: z.boolean() }).strict(),
                approval: "auto",
                sideEffect: false,
                execute: () => ({ done: true }),
              }),
            );
            context.models.registerProvider({
              id: "test.runtime-provider",
              models: ["test:model"],
              egress: TEST_PROVIDER_EGRESS,
              async complete(_request, permit) {
                await permit.commit();
                return {
                  content: "done",
                  usage: { inputTokens: 1, outputTokens: 1 },
                };
              },
            });
          },
          deactivate: () =>
            new Promise<void>((resolve) => {
              finishDeactivation = resolve;
            }),
        }),
    });

    const deactivation = manager.deactivate(manifest.id);
    expect(tools.has("test.runtime-tool")).toBe(false);
    await expect(
      models.complete(
        {
          ownerPluginId: "test.runtime-client",
          feature: "provider-revocation",
          runId: "run",
        },
        {
          executionId: execution.id,
          operationKey: modelOperationKeySchema.parse(
            "plugin-manager/runtime-provider/revocation",
          ),
          providerId: "test.runtime-provider",
          modelId: "test:model",
          messages: [{ role: "user", content: "test" }],
          tools: [],
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/unavailable/);
    finishDeactivation?.();
    await deactivation;
  });

  it("registers a tool provider only with tools.provide and toolProvider", async () => {
    const bus = new CommandEventBus();
    const tools = new ToolService(new InteractionService());
    const manager = new PluginManager(bus, "0.1.0", { tools });
    const denied = {
      id: "test.denied-provider",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.denied-provider/main",
      permissions: ["tools.register"],
      contributes: { kinds: ["tool"] },
    } as const satisfies BorgPluginManifest;
    const allowed = {
      id: "test.tool-provider",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.tool-provider/main",
      permissions: ["tools.provide"],
      contributes: { kinds: ["toolProvider"] },
    } as const satisfies BorgPluginManifest;

    await expect(
      manager.activate({
        manifest: denied,
        loadMain: async () =>
          definePlugin({
            ...denied,
            activate(context) {
              context.tools.registerProvider({
                id: "test.denied-provider",
                prepare: async () => ({
                  definitions: [],
                  execute: async () => ({}),
                }),
              });
            },
          }),
      }),
    ).rejects.toThrow(/tools\.provide/);

    await manager.activate({
      manifest: allowed,
      loadMain: async () =>
        definePlugin({
          ...allowed,
          activate(context) {
            context.tools.registerProvider({
              id: "test.tool-provider",
              namespace: "mcp.demo",
              async prepare() {
                return {
                  definitions: [
                    {
                      id: "mcp.demo.echo",
                      description: "Provided",
                      inputSchema: { type: "object" },
                      approval: "auto",
                      sideEffect: false,
                    },
                  ],
                  execute: async () => ({ ok: true }),
                };
              },
            });
          },
        }),
    });

    tools.registerRunPolicy("run-provided", allowed.id, ["*"]);
    await tools.prepareRun("run-provided");
    expect(
      tools.listDefinitions(["*"], undefined, "run-provided").map(({ id }) => id),
    ).toEqual(["mcp.demo.echo"]);
    await manager.deactivate(allowed.id);
    expect(
      tools.listDefinitions(["*"], undefined, "run-provided").map(({ id }) => id),
    ).toEqual([]);
  });

  it("invokes one catalog cleanup function once through the host wrapper", async () => {
    const bus = new CommandEventBus();
    const tools = new ToolService(new InteractionService());
    const manager = new PluginManager(bus, "0.1.0", { tools });
    const closed: string[] = [];
    const manifest = {
      id: "test.cleanup-provider",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.cleanup-provider/main",
      permissions: ["tools.provide"],
      contributes: { kinds: ["toolProvider"] },
    } as const satisfies BorgPluginManifest;
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.tools.registerProvider({
              id: "test.cleanup-provider",
              namespace: "mcp.demo",
              async prepare() {
                return {
                  definitions: [
                    {
                      id: "mcp.demo.echo",
                      description: "Provided",
                      inputSchema: { type: "object" },
                      approval: "auto" as const,
                      sideEffect: false,
                    },
                  ],
                  execute: async () => ({ ok: true }),
                  close: () => {
                    closed.push("close");
                  },
                  dispose: () => {
                    closed.push("dispose");
                  },
                };
              },
            });
          },
        }),
    });
    const policy = tools.registerRunPolicy("run-cleanup", manifest.id, ["*"]);
    await tools.prepareRun("run-cleanup");
    await manager.deactivate(manifest.id);
    policy.dispose();
    expect(closed).toEqual(["close"]);
  });

  it("expires human-input authority when the feedback command returns", async () => {
    const bus = new CommandEventBus();
    const manager = new PluginManager(bus, "0.1.0");
    let deferredError: unknown;
    let runDeferred: (() => void) | undefined;
    const deferredFinished = new Promise<void>((resolve) => {
      runDeferred = () => {
        resolve();
      };
    });
    const manifest = {
      id: "borg.feedback",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "borg.feedback/main",
      permissions: ["interactions.request:human_input"],
      contributes: { commands: [feedbackAsk.id] },
    } as const satisfies BorgPluginManifest;

    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(feedbackAsk, () => {
              setTimeout(() => {
                try {
                  context.interactions.requestHumanInput({
                    prompt: "Late question",
                    form: "text",
                    source: {},
                  });
                } catch (error) {
                  deferredError = error;
                } finally {
                  runDeferred?.();
                }
              }, 0);
              return {
                interactionId: "00000000-0000-4000-8000-000000000000",
                answer: { kind: "text" as const, text: "done" },
              };
            });
          },
        }),
    });

    await bus.invoke(feedbackAsk, {
      prompt: "Question",
      form: "text",
      source: {},
    });
    await deferredFinished;
    expect(deferredError).toBeInstanceOf(Error);
    expect(String(deferredError)).toContain(
      "only while handling its own active command",
    );
  });

  it("denies human input without the request permission", async () => {
    const bus = new CommandEventBus();
    const interactions = new InteractionService();
    const manager = new PluginManager(bus, "0.1.0", { interactions });
    const manifest = {
      id: "test.fake-feedback",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.fake-feedback/main",
      permissions: [],
      contributes: { commands: [feedbackAsk.id] },
    } as const satisfies BorgPluginManifest;
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(feedbackAsk, () => {
              context.interactions.requestHumanInput({
                prompt: "Impersonated question",
                form: "text",
                source: {},
              });
              throw new Error("unreachable");
            });
          },
        }),
    });

    await expect(
      bus.invoke(feedbackAsk, {
        prompt: "Question",
        form: "text",
        source: {},
      }),
    ).rejects.toMatchObject({ code: "failed" });
    expect(interactions.listPending()).toHaveLength(0);
  });

  it("cancels human input with its command even when the handler omits a signal", async () => {
    const bus = new CommandEventBus();
    const interactions = new InteractionService();
    const manager = new PluginManager(bus, "0.1.0", { interactions });
    const shortFeedback = defineCommand({
      id: "test.questions.ask",
      input: z.object({}).strict(),
      output: z.object({ done: z.boolean() }).strict(),
      timeoutMs: 20,
    });
    const manifest = {
      id: "test.questions",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.questions/main",
      permissions: ["interactions.request:human_input"],
      contributes: { commands: [shortFeedback.id] },
    } as const satisfies BorgPluginManifest;
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(shortFeedback, async () => {
              const wait = context.interactions.requestHumanInput({
                prompt: "Question",
                form: "text",
                source: {},
              });
              await wait.response;
              return { done: true };
            });
          },
        }),
    });

    const invocation = bus.invoke(shortFeedback, {});
    await vi.waitFor(() => expect(interactions.listPending()).toHaveLength(1));
    await expect(invocation).rejects.toMatchObject({ code: "timeout" });
    await vi.waitFor(() => expect(interactions.listPending()).toHaveLength(0));
  });

  it("allows an aborting feedback operation to publish its cancelled event", async () => {
    const bus = new CommandEventBus();
    const interactions = new InteractionService();
    const manager = new PluginManager(bus, "0.1.0", { interactions });
    const resolved = vi.fn();
    bus.on("test.observer", feedbackResolved, resolved);
    const manifest = {
      id: "borg.feedback",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "borg.feedback/main",
      permissions: ["interactions.request:human_input"],
      contributes: {
        commands: [feedbackAsk.id],
        events: [feedbackResolved.id],
      },
    } as const satisfies BorgPluginManifest;
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(feedbackAsk, async (request) => {
              const wait = context.interactions.requestHumanInput({
                ...request,
                source: request.source ?? {},
              });
              try {
                const answer = await wait.response;
                return { interactionId: wait.interactionId, answer };
              } catch (error) {
                await context.bus.emit(feedbackResolved, {
                  interactionId: wait.interactionId,
                  source: {
                    pluginId: "borg.feedback",
                    feature: "feedback",
                    ...request.source,
                  },
                  status: "cancelled",
                });
                throw error;
              }
            });
          },
        }),
    });

    const invocation = bus.invoke(feedbackAsk, {
      prompt: "Question",
      form: "text",
      source: {},
    });
    const rejection = expect(invocation).rejects.toMatchObject({
      code: "failed",
    });
    await vi.waitFor(() => expect(interactions.listPending()).toHaveLength(1));
    await manager.deactivate(manifest.id);
    await rejection;
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ status: "cancelled" }),
      expect.objectContaining({
        correlationId: expect.any(String),
      }),
    );
  });

  it("cancels command-scoped tool approval when the command times out", async () => {
    const bus = new CommandEventBus();
    const interactions = new InteractionService();
    const tools = new ToolService(interactions);
    const execute = vi.fn(() => ({ done: true }));
    tools.register(
      "test.tool-provider",
      defineTool({
        id: "test.scoped-tool",
        description: "Wait for approval",
        input: z.object({}).strict(),
        output: z.object({ done: z.boolean() }).strict(),
        approval: "ask",
        sideEffect: true,
        execute,
      }),
    );
    const invokeTool = defineCommand({
      id: "test.invoke-scoped-tool",
      input: z.object({}).strict(),
      output: z.object({ done: z.boolean() }).strict(),
      timeoutMs: 200,
    });
    const manifest = {
      id: "test.tool-caller",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.tool-caller/main",
      permissions: ["tools.invoke"],
      contributes: { commands: [invokeTool.id] },
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", { interactions, tools });

    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(invokeTool, async () => {
              await context.tools.invoke("test.scoped-tool", {});
              return { done: true };
            });
          },
        }),
    });

    const rejection = expect(bus.invoke(invokeTool, {})).rejects.toMatchObject({
      code: "timeout",
    });
    await vi.waitFor(() => expect(interactions.listPending()).toHaveLength(1));
    await rejection;
    await vi.waitFor(() => expect(interactions.listPending()).toHaveLength(0));
    expect(execute).not.toHaveBeenCalled();
  });

  it("routes permission-scoped auxiliary model completions without tools", async () => {
    const bus = new CommandEventBus();
    const { costs, executions, models } = createModelRuntime();
    registerModelProvider(models, "test.provider", {
      id: "test.provider",
      models: ["test:model"],
      egress: TEST_PROVIDER_EGRESS,
      async complete(request, permit) {
        await permit.commit();
        expect(request.tools).toEqual([]);
        return {
          content: "auxiliary result",
          usage: { inputTokens: 2, outputTokens: 3 },
        };
      },
    });
    const complete = defineCommand({
      id: "test.complete",
      input: z.object({}).strict(),
      output: z.object({ content: z.string() }).strict(),
    });
    const manifest = {
      id: "test.model-consumer",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.model-consumer/main",
      permissions: ["models.complete"],
      contributes: { commands: [complete.id] },
    } as const satisfies BorgPluginManifest;
    const execution = await bindTestExecution(
      executions,
      manifest.id,
      "auxiliary-model-completion",
    );
    const operationKey = modelOperationKeySchema.parse(
      "plugin-manager/auxiliary-completion",
    );
    const manager = new PluginManager(bus, "0.1.0", {
      models,
      executions,
    });
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(complete, async () => {
              const completion = await context.models.complete({
                executionId: execution.id,
                operationKey,
                providerId: "test.provider",
                modelId: "test:model",
                messages: [{ role: "user", content: "summarize" }],
              });
              return { content: completion.content ?? "" };
            });
          },
        }),
    });

    await expect(bus.invoke(complete, {})).resolves.toEqual({
      content: "auxiliary result",
    });
    expect(costs.list()).toHaveLength(1);
    expect(costs.list()[0]?.runId).toBeUndefined();
  });

  it("routes auxiliary completions through persona secondary models", async () => {
    const bus = new CommandEventBus();
    const persistence = new PersistenceRegistry();
    persistence.registerConfigStore("test.model-store", new MemoryConfigStore());
    const store = new StoreFacade(persistence);
    const personas = new PersonaService(store);
    await personas.initialize();
    const { costs, executions, models } = createModelRuntime();
    registerModelProvider(models, "primary.provider", {
      id: "primary.provider",
      models: ["primary:model"],
      egress: TEST_PROVIDER_EGRESS,
      async complete(_request, permit) {
        await permit.commit();
        return {
          content: "primary",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    });
    registerModelProvider(models, "secondary.provider", {
      id: "secondary.provider",
      models: ["secondary:model"],
      egress: TEST_PROVIDER_EGRESS,
      async complete(request, permit) {
        await permit.commit();
        expect(request.modelId).toBe("secondary:model");
        return {
          content: "secondary",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    });
    await personas.update("system/general", {
      preferredModels: ["primary.provider:primary:model"],
      secondaryModels: ["secondary.provider:secondary:model"],
    });
    const complete = defineCommand({
      id: "test.secondary-complete",
      input: z.object({}).strict(),
      output: z.object({ content: z.string() }).strict(),
    });
    const manifest = {
      id: "test.secondary-consumer",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.secondary-consumer/main",
      permissions: ["models.complete"],
      contributes: { commands: [complete.id] },
    } as const satisfies BorgPluginManifest;
    const execution = await bindTestExecution(
      executions,
      manifest.id,
      "secondary-model-completion",
    );
    const manager = new PluginManager(bus, "0.1.0", {
      models,
      executions,
      profiles: personas.profiles,
    });
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(complete, async () => {
              const completion = await context.models.complete({
                executionId: execution.id,
                operationKey: modelOperationKeySchema.parse(
                  "plugin-manager/secondary-completion",
                ),
                messages: [{ role: "user", content: "summarize" }],
              });
              return { content: completion.content ?? "" };
            });
          },
        }),
    });
    await expect(bus.invoke(complete, {})).resolves.toEqual({
      content: "secondary",
    });
    expect(costs.list()[0]?.modelId).toBe("secondary:model");
  });

  it("does not start a loop after its owning command times out", async () => {
    const bus = new CommandEventBus();
    const { executions, models, tools } = createModelRuntime();
    const complete: LlmProviderContribution["complete"] = vi.fn(
      async (_request, permit) => {
        await permit.commit();
        return {
          content: "should not run",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    );
    registerModelProvider(models, "test.provider", {
      id: "test.provider",
      models: ["test:model"],
      egress: TEST_PROVIDER_EGRESS,
      complete,
    });
    const loops = new LoopManager(models, executions, tools, { strategies: [react] });
    const startLater = defineCommand({
      id: "test.start-later",
      input: z.object({}).strict(),
      output: z.object({ done: z.boolean() }).strict(),
      timeoutMs: 20,
    });
    const manifest = {
      id: "test.loop-owner",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.loop-owner/main",
      permissions: ["loops.start"],
      contributes: { commands: [startLater.id] },
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", {
      executions,
      loops,
    });
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.bus.handle(startLater, async () => {
              await new Promise((resolve) => setTimeout(resolve, 30));
              await context.loops.start({
                prompt: "too late",
                security: {
                  kind: "root",
                  subject: {
                    kind: "plugin-command",
                    id: startLater.id,
                  },
                  classification: "internal",
                  provenance: {
                    kind: "plugin",
                    id: manifest.id,
                  },
                  operationPrefix: "plugin-manager/start-later",
                },
              });
              return { done: true };
            });
          },
        }),
    });

    await expect(bus.invoke(startLater, {})).rejects.toMatchObject({
      code: "timeout",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loops.list("test.loop-owner")).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
  });

  it("detaches a started loop from its completed command context", async () => {
    const bus = new CommandEventBus();
    const { executions, models, tools } = createModelRuntime();
    const advertisedTools = vi.fn<(toolIds: readonly string[]) => void>();
    const loops = new LoopManager(models, executions, tools, { strategies: [react] });
    const http = new NetworkService({
      fetch: vi.fn(async () => new Response("ok")),
    });
    const startLoop = defineCommand({
      id: "test.start-background-loop",
      input: z.object({}).strict(),
      output: z.object({ runId: z.string().uuid() }).strict(),
    });
    const manifest = {
      id: "test.background-loop-owner",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.background-loop-owner/main",
      permissions: [
        "loops.start",
        "models.register",
        "network:dynamic",
        "tools.invoke",
        "tools.provide",
      ],
      contributes: {
        commands: [startLoop.id],
        kinds: ["llmProvider", "toolProvider"],
      },
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", {
      executions,
      capabilities: hostCapabilities({ http }),
      loops,
      models,
      tools,
    });
    await manager.activate({
      manifest,
      loadMain: async () =>
        definePlugin({
          ...manifest,
          activate(context) {
            context.models.registerProvider({
              id: "test.background-provider",
              models: ["test:model"],
              egress: {
                kind: "local",
                capacity: "local-only",
              },
              async complete(request, permit) {
                advertisedTools(request.tools.map(({ id }) => id));
                await permit.commit();
                if (!request.tools.some(({ id }) => id === "dynamic.echo")) {
                  throw new Error("Dynamic tool was not advertised");
                }
                return {
                  content: "done",
                  usage: { inputTokens: 1, outputTokens: 1 },
                };
              },
            });
            context.tools.registerProvider(
              defineToolProvider({
                id: "test.dynamic-tools",
                namespace: "dynamic",
                async prepare() {
                  await context.capability("borg.http", "^1").fetch("https://example.test/catalog");
                  return {
                    definitions: [
                      {
                        id: "dynamic.echo",
                        description: "Echo a value",
                        inputSchema: {},
                        approval: "auto",
                        sideEffect: false,
                      },
                    ],
                    execute: () => ({ ok: true }),
                  };
                },
              }),
            );
            context.bus.handle(startLoop, async () => {
              const run = await context.loops.start({
                prompt: "background",
                providerId: "test.background-provider",
                modelId: "test:model",
                security: {
                  kind: "root",
                  subject: {
                    kind: "background-loop",
                    id: startLoop.id,
                  },
                  classification: "internal",
                  provenance: {
                    kind: "plugin",
                    id: manifest.id,
                  },
                  operationPrefix: "plugin-manager/background-loop",
                },
              });
              return { runId: run.id };
            });
          },
        }),
    });

    const { runId } = await bus.invoke(startLoop, {});
    await vi.waitFor(() => {
      expect(loops.get(runId, manifest.id)?.status).toBe("completed");
    });
    expect(advertisedTools).toHaveBeenCalledWith(["dynamic.echo"]);
  });
});

describe("cost host API", () => {
  it("exposes process-session summaries only with cost.read", async () => {
    const bus = new CommandEventBus();
    const costs = new CostLedger();
    costs.record({
      providerId: "borg.provider",
      modelId: "provider:model",
      inputTokens: 4,
      outputTokens: 2,
      amount: 0.01,
      currency: "USD",
      correlationId: "one",
    });
    const read = defineCommand({
      id: "test.cost.read",
      input: z.object({}).strict(),
      output: z.object({ inputTokens: z.number() }).strict(),
    });
    const denied = defineCommand({
      id: "test.cost.denied",
      input: z.object({}).strict(),
      output: z.object({ ok: z.boolean() }).strict(),
    });
    const readerManifest = {
      id: "test.cost-reader",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.cost-reader/main",
      permissions: ["cost.read"],
      contributes: { commands: [read.id] },
    } as const satisfies BorgPluginManifest;
    const deniedManifest = {
      id: "test.cost-denied",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.cost-denied/main",
      permissions: [],
      contributes: { commands: [denied.id] },
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", { capabilities: hostCapabilities({ costs }) });
    await manager.activate({
      manifest: readerManifest,
      loadMain: async () =>
        definePlugin({
          ...readerManifest,
          activate(context) {
            context.bus.handle(read, () => ({
              inputTokens: context.capability("borg.cost", "^1").summary().inputTokens,
            }));
          },
        }),
    });
    await manager.activate({
      manifest: deniedManifest,
      loadMain: async () =>
        definePlugin({
          ...deniedManifest,
          activate(context) {
            context.bus.handle(denied, () => {
              context.capability("borg.cost", "^1").summary();
              return { ok: true };
            });
          },
        }),
    });

    await expect(bus.invoke(read, {})).resolves.toEqual({ inputTokens: 4 });
    await expect(bus.invoke(denied, {})).rejects.toMatchObject({
      code: "failed",
      cause: expect.objectContaining({
        message: expect.stringMatching(/cost\.read/),
      }),
    });
  });
});

describe("process and http host APIs", () => {
  it("requires subprocess:mcp and network:dynamic on the exact host surfaces", async () => {
    const bus = new CommandEventBus();
    const processes = new ProcessSupervisor();
    const fetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const http = new NetworkService({ fetch });
    const denied = {
      id: "test.host-denied",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.host-denied/main",
      permissions: [],
      contributes: {},
    } as const satisfies BorgPluginManifest;
    const allowed = {
      id: "test.host-allowed",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.host-allowed/main",
      permissions: ["subprocess:mcp", "network:dynamic"],
      contributes: {},
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", { capabilities: hostCapabilities({ processes, http }) });

    await expect(
      manager.activate({
        manifest: denied,
        loadMain: async () =>
          definePlugin({
            ...denied,
            activate(context) {
              void context.capability("borg.process", "^1").spawn(process.execPath, ["-e", "process.exit(0)"]);
            },
          }),
      }),
    ).rejects.toThrow(/subprocess:mcp/);

    await expect(
      manager.activate({
        manifest: {
          ...denied,
          id: "test.http-denied",
          main: "test.http-denied/main",
        },
        loadMain: async () =>
          definePlugin({
            ...denied,
            id: "test.http-denied",
            activate(context) {
              void context.capability("borg.http", "^1").fetch("https://example.com");
            },
          }),
      }),
    ).rejects.toThrow(/network:dynamic/);

    await manager.activate({
      manifest: allowed,
      loadMain: async () =>
        definePlugin({
          ...allowed,
            activate(context) {
              void context.capability("borg.process", "^1")
                .spawn(process.execPath, ["-e", "process.exit(0)"])
                .catch(() => undefined);
              void context.capability("borg.http", "^1")
                .fetch("https://example.com/ok")
                .catch(() => undefined);
            },
        }),
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await manager.deactivate(allowed.id);
    await processes.shutdown();
    http.shutdown();
  });

  it("rejects process and http from the bootstrap config-store context", async () => {
    const persistence = new PersistenceRegistry();
    const processes = new ProcessSupervisor();
    const http = new NetworkService({
      fetch: async () => new Response("ok"),
    });
    const manager = new PluginManager(new CommandEventBus(), "0.1.0", {
      persistence,
      capabilities: hostCapabilities({ processes, http }),
    });
    const manifest = {
      id: "test.bootstrap-host",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.bootstrap-host/main",
      permissions: ["subprocess:mcp", "network:dynamic"],
      contributes: { kinds: ["configStore"] },
    } as const satisfies BorgPluginManifest;

    await expect(
      manager.activateConfigStore({
        manifest,
        loadMain: async () =>
          definePlugin({
            ...manifest,
            activate(context) {
              void context.capability("borg.process", "^1").spawn(process.execPath, ["-e", "process.exit(0)"]);
            },
          }),
      }),
    ).rejects.toThrow(/ordinary host services/);
    await processes.shutdown();
    http.shutdown();
  });

  it("aborts one plugin's process and http resources without touching another", async () => {
    const bus = new CommandEventBus();
    const processes = new ProcessSupervisor();
    const signals = new Map<string, AbortSignal>();
    const http = new NetworkService({
      fetch: async (input, init) => {
        const url = String(input);
        const pluginId = url.includes("first") ? "test.proc-first" : "test.proc-second";
        signals.set(pluginId, init?.signal ?? new AbortController().signal);
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        });
        return new Response("ok");
      },
    });
    const manager = new PluginManager(bus, "0.1.0", { capabilities: hostCapabilities({ processes, http }) });
    const children = new Map<string, PluginProcess>();
    const createHostSource = (id: string) => {
      const manifest = {
        id,
        version: "0.1.0",
        engines: { borg: "^0.1.0" },
        main: `${id}/main`,
        permissions: ["subprocess:mcp", "network:dynamic"],
        contributes: {},
      } as const satisfies BorgPluginManifest;
      return {
        manifest,
        loadMain: async () =>
          definePlugin({
            ...manifest,
            activate(context) {
              void context.capability("borg.process", "^1")
                .spawn(
                  process.execPath,
                  ["-e", "setInterval(() => {}, 1000)"],
                  { graceTimeoutMs: 50 },
                )
                .then((child) => {
                  children.set(id, child);
                  return child;
                })
                .catch(() => undefined);
              void context.capability("borg.http", "^1")
                .fetch(`https://example.com/${id.split(".").at(-1)}`)
                .catch(() => undefined);
            },
          }),
      };
    };

    await manager.activate(createHostSource("test.proc-first"));
    await manager.activate(createHostSource("test.proc-second"));
    await vi.waitFor(() => expect(signals.size).toBe(2));
    await vi.waitFor(() => expect(children.size).toBe(2));

    await manager.deactivate("test.proc-first");
    expect(signals.get("test.proc-first")?.aborted).toBe(true);
    expect(signals.get("test.proc-second")?.aborted).toBe(false);
    expect(manager.isActive("test.proc-second")).toBe(true);
    const firstPid = children.get("test.proc-first")?.pid;
    const secondPid = children.get("test.proc-second")?.pid;
    expect(firstPid).toEqual(expect.any(Number));
    expect(secondPid).toEqual(expect.any(Number));
    expect(() => process.kill(firstPid!, 0)).toThrow();
    expect(() => process.kill(secondPid!, 0)).not.toThrow();

    await manager.deactivate("test.proc-second");
    expect(signals.get("test.proc-second")?.aborted).toBe(true);
    expect(() => process.kill(secondPid!, 0)).toThrow();
    await processes.shutdown();
    http.shutdown();
  });
});

describe("tls host API", () => {
  it("requires network:tls and aborts owned sockets on deactivate", async () => {
    let connectSignal: AbortSignal | undefined;
    const tls = new TlsService({
      handshakeTimeoutMs: 30_000,
      tlsConnect: ({ signal }) =>
        new Promise((_resolve, reject) => {
          connectSignal = signal;
          signal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        }),
    });
    const bus = new CommandEventBus();
    const denied = {
      id: "test.tls-denied",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.tls-denied/main",
      permissions: [],
      contributes: {},
    } as const satisfies BorgPluginManifest;
    const allowed = {
      id: "test.tls-allowed",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.tls-allowed/main",
      permissions: ["network:tls"],
      contributes: {},
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", { capabilities: hostCapabilities({ tls }) });

    await expect(
      manager.activate({
        manifest: denied,
        loadMain: async () =>
          definePlugin({
            ...denied,
            activate(context) {
              void context.capability("borg.tls", "^1").connect({ host: "imap.example.com", port: 993 });
            },
          }),
      }),
    ).rejects.toThrow(/network:tls/);

    await manager.activate({
      manifest: allowed,
      loadMain: async () =>
        definePlugin({
          ...allowed,
          activate(context) {
            void context.capability("borg.tls", "^1")
              .connect({ host: "imap.example.com", port: 993 })
              .catch(() => undefined);
          },
        }),
    });
    await vi.waitFor(() => expect(connectSignal).toBeDefined());
    expect(tls.countOwned(allowed.id)).toBe(1);
    await manager.deactivate(allowed.id);
    expect(tls.countOwned(allowed.id)).toBe(0);
    tls.shutdown();
  });
});

describe("oauth host API", () => {
  it("requires oauth.connect and aborts owned grants on deactivate", async () => {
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
    const persistence = new PersistenceRegistry();
    persistence.registerSecretStore("test.secrets", new MemorySecretStore());
    const secrets = new SecretFacade(persistence);
    const oauth = new OAuthService({
      secrets,
      openExternal: () => new Promise(() => undefined),
      listen: async () => ({
        port: 3_456,
        close: async () => undefined,
      }),
    });
    const bus = new CommandEventBus();
    const denied = {
      id: "test.oauth-denied",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.oauth-denied/main",
      permissions: [],
      contributes: {},
    } as const satisfies BorgPluginManifest;
    const allowed = {
      id: "test.oauth-allowed",
      version: "0.1.0",
      engines: { borg: "^0.1.0" },
      main: "test.oauth-allowed/main",
      permissions: ["oauth.connect"],
      contributes: {},
    } as const satisfies BorgPluginManifest;
    const manager = new PluginManager(bus, "0.1.0", { capabilities: hostCapabilities({ oauth }) });

    await expect(
      manager.activate({
        manifest: denied,
        loadMain: async () =>
          definePlugin({
            ...denied,
            activate(context) {
              void context.capability("borg.oauth", "^1").connect({
                clientId: "public-client",
                authorizationEndpoint: "https://auth.example/authorize",
                tokenEndpoint: "https://auth.example/token",
                scopes: ["mail"],
              });
            },
          }),
      }),
    ).rejects.toThrow(/oauth.connect/);

    await manager.activate({
      manifest: allowed,
      loadMain: async () =>
        definePlugin({
          ...allowed,
          activate(context) {
            void context.capability("borg.oauth", "^1")
              .connect({
                clientId: "public-client",
                authorizationEndpoint: "https://auth.example/authorize",
                tokenEndpoint: "https://auth.example/token",
                scopes: ["mail"],
              })
              .catch(() => undefined);
          },
        }),
    });
    await vi.waitFor(() => expect(oauth.countOwned(allowed.id)).toBe(1));
    await manager.deactivate(allowed.id);
    expect(oauth.countOwned(allowed.id)).toBe(0);
    oauth.shutdown();
  });

  it("skips a disabled plugin during activateAll without calling activate", async () => {
    const { manager } = await createEnablementManager(["test.skip"]);
    const skipped = createSource("test.skip");
    const activate = vi.fn();
    const loadMain = vi.fn(async () =>
      definePlugin({
        id: "test.skip",
        version: "0.1.0",
        engines: { borg: "^0.1.0" },
        permissions: [],
        contributes: { commands: [ping.id] },
        activate,
      }),
    );
    const kept = createSource("test.kept");

    await manager.activateAll([
      { ...skipped, loadMain },
      kept,
    ]);

    expect(loadMain).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(manager.isActive("test.skip")).toBe(false);
    expect(manager.isActive("test.kept")).toBe(true);
    expect(manager.getRecords()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "test.skip", status: "disabled" }),
        expect.objectContaining({ id: "test.kept", status: "active" }),
      ]),
    );
    expect(manager.listCatalog()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "test.skip",
          status: "disabled",
          enabled: false,
          locked: false,
        }),
      ]),
    );
  });

  it("setEnabled(false) deactivates a plugin and persists disabled", async () => {
    const { manager, config, bus } = await createEnablementManager();
    await manager.activate(createSource("test.echo"));
    await expect(bus.invoke(ping, { value: "before" })).resolves.toEqual({
      echoed: "before",
    });

    await expect(manager.setEnabled("test.echo", false)).resolves.toMatchObject({
      id: "test.echo",
      status: "disabled",
      enabled: false,
      locked: false,
    });
    expect(manager.isActive("test.echo")).toBe(false);
    await expect(config.get(PLUGIN_ENABLEMENT_NAMESPACE)).resolves.toEqual({
      "test.echo": false,
    });
    await expect(bus.invoke(ping, { value: "after" })).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("setEnabled(true) activates the stored source and stores an explicit choice", async () => {
    const { manager, config, bus } = await createEnablementManager();
    const source = createSource("test.echo");
    await manager.activate(source);
    await manager.setEnabled("test.echo", false);

    await expect(manager.setEnabled("test.echo", true)).resolves.toMatchObject({
      id: "test.echo",
      status: "active",
      enabled: true,
      locked: false,
    });
    expect(manager.isActive("test.echo")).toBe(true);
    await expect(config.get(PLUGIN_ENABLEMENT_NAMESPACE)).resolves.toEqual({ "test.echo": true });
    await expect(bus.invoke(ping, { value: "again" })).resolves.toEqual({
      echoed: "again",
    });
  });

  it("refuses to disable a locked plugin", async () => {
    const { manager, config } = await createEnablementManager();
    await manager.activate(createSource("test.echo"));
    manager.lock("test.echo", "Required for Borg to start");

    await expect(manager.setEnabled("test.echo", false)).rejects.toThrow(
      /locked/,
    );
    expect(manager.isActive("test.echo")).toBe(true);
    await expect(config.get(PLUGIN_ENABLEMENT_NAMESPACE)).resolves.toEqual({});
    expect(manager.listCatalog()).toEqual([
      expect.objectContaining({
        id: "test.echo",
        status: "active",
        enabled: true,
        locked: true,
        lockReason: "Required for Borg to start",
      }),
    ]);
  });

  it("never reuses a stored enablement decision for an isolated plugin", async () => {
    const { manager, config } = await createEnablementManager();
    await config.update(PLUGIN_ENABLEMENT_NAMESPACE, { "test.echo": true });
    const source = { ...createSource("test.echo"), isolation: { grantedPermissions: [] } };
    await manager.activateAll([source]);
    expect(manager.isActive("test.echo")).toBe(false);
    await manager.setEnabled("test.echo", true);
    expect(manager.isActive("test.echo")).toBe(true);
    await manager.setEnabled("test.echo", false);
    expect(await config.get(PLUGIN_ENABLEMENT_NAMESPACE)).toEqual({ "test.echo": true });
    const restart = new PluginManager(new CommandEventBus(), "0.1.0", { config });
    const changed = {
      ...source,
      manifest: { ...(source.manifest as BorgPluginManifest), permissions: ["tools.register"] },
      isolation: { grantedPermissions: ["tools.register"] },
    };
    await restart.activateAll([changed]);
    expect(restart.listCatalog()[0]).toMatchObject({
      enabled: false, isolation: { grantedPermissions: ["tools.register"] },
    });
  });

  it.each(["configStore", "secretStore"])("rejects isolated %s before loading", async (kind) => {
    const { manager } = await createEnablementManager();
    const source = createSource("test.store");
    const loadMain = vi.fn(source.loadMain);
    const isolated = {
      manifest: { ...(source.manifest as BorgPluginManifest), contributes: { kinds: [kind] } },
      loadMain,
      isolation: { grantedPermissions: [] },
    };
    const activation = kind === "configStore"
      ? manager.activateConfigStore(isolated)
      : manager.activate(isolated);
    await expect(activation).rejects.toThrow(/cannot provide kernel storage/);
    expect(loadMain).not.toHaveBeenCalled();
  });

  it("uses current defaults for new plugins and keeps explicit choices across restarts", async () => {
    const { config } = await createEnablementManager(["test.old"]);
    const sources = [createSource("test.old"), createSource("test.new")];
    const restart = () => new PluginManager(new CommandEventBus(), "0.1.0", {
      config, defaultDisabled: ["test.new"],
    });
    const first = restart();
    await first.activateAll(sources);
    expect(first.getActivePluginIds()).toEqual([]);
    await first.setEnabled("test.new", true);
    await first.deactivate("test.new");
    const second = restart();
    await second.activateAll(sources);
    expect(second.getActivePluginIds()).toEqual(["test.new"]);
  });

  it("activateAll with no stored enablement document keeps plugins on", async () => {
    const { manager, config } = await createEnablementManager();
    await manager.activateAll([createSource("test.echo")]);
    expect(manager.isActive("test.echo")).toBe(true);
    await expect(config.get(PLUGIN_ENABLEMENT_NAMESPACE)).resolves.toEqual({});
    expect(manager.listCatalog()).toEqual([
      expect.objectContaining({
        id: "test.echo",
        status: "active",
        enabled: true,
        locked: false,
      }),
    ]);
  });

  it("activateAll still loads a locked plugin listed in disabled", async () => {
    const { manager } = await createEnablementManager(["test.echo"]);
    manager.lock("test.echo", "Required for Borg to start");
    await manager.activateAll([createSource("test.echo")]);
    expect(manager.isActive("test.echo")).toBe(true);
    expect(manager.listCatalog()).toEqual([
      expect.objectContaining({
        id: "test.echo",
        status: "active",
        enabled: true,
        locked: true,
        lockReason: "Required for Borg to start",
      }),
    ]);
  });

  it("setEnabled(true) activates a plugin skipped at boot", async () => {
    const { manager, config, bus } = await createEnablementManager([
      "test.echo",
    ]);
    await manager.activateAll([createSource("test.echo")]);
    expect(manager.isActive("test.echo")).toBe(false);

    await expect(manager.setEnabled("test.echo", true)).resolves.toMatchObject({
      id: "test.echo",
      status: "active",
      enabled: true,
      locked: false,
    });
    expect(manager.isActive("test.echo")).toBe(true);
    await expect(config.get(PLUGIN_ENABLEMENT_NAMESPACE)).resolves.toEqual({ "test.echo": true });
    await expect(bus.invoke(ping, { value: "after-skip" })).resolves.toEqual({
      echoed: "after-skip",
    });
  });
});

describe("satisfiesBorgEngine", () => {
  it("rejects leading zeroes and orders prerelease identifiers numerically", () => {
    expect(satisfiesBorgEngine("^0.1.0", "00.1.0")).toBe(false);
    expect(satisfiesBorgEngine(">1.0.0-beta.2", "1.0.0-beta.10")).toBe(true);
    expect(satisfiesBorgEngine("<1.0.0-beta.2", "1.0.0-beta.10")).toBe(false);
  });
});

describe("CommandEventBus", () => {
  it("returns the closed unavailable error when a command has no handler", async () => {
    const bus = new CommandEventBus();

    await expect(bus.invoke(ping, { value: "none" })).rejects.toEqual(
      expect.objectContaining<Partial<CommandInvocationError>>({
        code: "unavailable",
      }),
    );
  });

  it("isolates a failing event subscriber", async () => {
    const bus = new CommandEventBus();
    const changed = defineEvent({
      id: "test.changed",
      payload: z.object({ value: z.number() }),
    });
    const received: number[] = [];

    bus.on("test.bad-subscriber", changed, () => {
      throw new Error("subscriber failure");
    });
    bus.on("test.good-subscriber", changed, ({ value }) => {
      received.push(value);
    });

    await expect(
      bus.emit("test.emitter", new Set([changed.id]), changed, { value: 42 }),
    ).resolves.toBeUndefined();
    expect(received).toEqual([42]);
  });

  it("reports cooperative handler cancellation as a timeout", async () => {
    const bus = new CommandEventBus();
    const slow = defineCommand({
      id: "test.slow",
      timeoutMs: 5,
      input: z.object({}).strict(),
      output: z.object({ done: z.boolean() }),
    });
    bus.handle("test.slow-owner", new Set([slow.id]), slow, (_input, signal) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });

    await expect(bus.invoke(slow, {})).rejects.toMatchObject({
      code: "timeout",
    });
  });
});
