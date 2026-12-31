import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  definePlugin,
  defineTool,
  type BorgPluginManifest,
  type JsonValue,
  type StoreEntry,
  type StorePage,
  type StoreTransactionOperation,
  z,
} from "@borg-agent/plugin-sdk";
import type { ConfigStoreProvider, SecretStoreProvider } from "@borg-agent/plugin-sdk/capabilities";
import { afterEach, describe, expect, it, vi } from "vitest";
import a2aPlugin from "../../../plugins/a2a/src/main";
import a2aManifest from "../../../plugins/a2a/borg.plugin.json";
import {
  A2AService,
  CommunicationService,
  ProcessSupervisor,
  desktopModules,
} from "../../host-services/src";
import { NetworkService } from "../../host-services/src/network-service";
import { OAuthService } from "../../host-services/src/oauth-service";
import { SchedulerCore } from "../../host-services/src/scheduler-core";
import { TlsService } from "../../host-services/src/tls-service";
import { WebSocketService } from "../../host-services/src/websocket-service";
import {
  ExecutionSecurityService, PersistenceRegistry, StoreFacade,
  InteractionService,
  LoopManager,
  createKernel,
  type Kernel,
  type PluginSource,
} from "../src";
import { PLUGIN_ENABLEMENT_NAMESPACE } from "../src/plugin-enablement";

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
      .filter(([key]) => key.startsWith(prefix) && (!page?.after || key > page.after))
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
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

function sourceFor(definition: {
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

function memoryConfigSource(provider = new MemoryConfigStore()): PluginSource {
  return sourceFor({
    id: "test.config",
    version: "0.1.0",
    engines: { borg: "^0.2.0" },
    permissions: [],
    contributes: { kinds: ["configStore"] },
    activate(context) {
      context.capability("borg.persistence", "^1").registerConfigStore(provider);
    },
  });
}

function memorySecretSource(): PluginSource {
  return sourceFor({
    id: "test.secrets",
    version: "0.1.0",
    engines: { borg: "^0.2.0" },
    permissions: [],
    contributes: { kinds: ["secretStore"] },
    activate(context) {
      context.capability("borg.persistence", "^1").registerSecretStore(new MemorySecretStore());
    },
  });
}

describe("createKernel", () => {
  let dataDirectory: string | undefined;
  let kernel: Kernel | undefined;

  afterEach(async () => {
    await kernel?.stop();
    kernel = undefined;
    vi.restoreAllMocks();
    if (dataDirectory !== undefined) {
      rmSync(dataDirectory, { recursive: true, force: true });
      dataDirectory = undefined;
    }
  });

  describe("desktop A2A listener ownership", () => {
    function gate() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    }

    function fixture(enabled: boolean, fail = false) {
      dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-a2a-host-"));
      const store = new MemoryConfigStore();
      const owner = a2aPlugin.id;
      store.configs.set(PLUGIN_ENABLEMENT_NAMESPACE, { [owner]: enabled });
      store.configs.set(owner, { enabled: true, port: 8765 });
      const apply = vi.spyOn(A2AService.prototype, "applyConfig").mockResolvedValue(undefined);
      const close = vi.spyOn(A2AService.prototype, "close").mockResolvedValue(undefined);
      kernel = createKernel({
        plugins: [memoryConfigSource(store), memorySecretSource(), {
          manifest: a2aManifest,
          loadMain: async () => fail ? {
            ...a2aPlugin,
            activate() { throw new Error("activation failed"); },
          } : a2aPlugin,
        }],
        modules: desktopModules,
        host: { dataDirectory },
        resolveSecretStore: async () => "test.secrets",
      });
      const watch = kernel.config.watch.bind(kernel.config);
      const watchers = new Set<unknown>();
      vi.spyOn(kernel.config, "watch").mockImplementation((id, listener) => {
        const disposable = watch(id, listener);
        if (id !== owner) return disposable;
        watchers.add(listener);
        return { dispose() {
          watchers.delete(listener);
          return disposable.dispose();
        } };
      });
      return { app: kernel, owner, apply, close, watchers, store };
    }

    it.each([true, false])("starts with enabled=%s and applies current config once per activation", async (enabled) => {
      const { app, owner, apply, close, watchers } = fixture(enabled);
      await app.start();
      expect(watchers.size).toBe(Number(enabled));
      expect(apply).toHaveBeenCalledTimes(Number(enabled));
      await app.plugins.setEnabled(owner, true);
      expect(watchers.size).toBe(1);
      expect(apply).toHaveBeenCalledExactlyOnceWith({ enabled: true, port: 8765 });
      await app.config.update(owner, { port: 9012 });
      expect(apply).toHaveBeenCalledTimes(2);
      expect(apply).toHaveBeenLastCalledWith({ enabled: true, port: 9012 });
      await app.plugins.setEnabled(owner, false);
      expect(watchers.size).toBe(0);
      expect(close).toHaveBeenCalledOnce();
      await app.plugins.setEnabled(owner, true);
      expect(watchers.size).toBe(1);
      expect(apply).toHaveBeenCalledTimes(3);
      expect(apply).toHaveBeenLastCalledWith({ enabled: true, port: 9012 });
      expect(apply.mock.contexts[2]).not.toBe(apply.mock.contexts[0]);
      await app.stop();
      expect(watchers.size).toBe(0);
      expect(close).toHaveBeenCalledTimes(2);
    });

    it("retires queued changes, drains an active update and awaits close before re-enabling", async () => {
      const { app, owner, apply, close, watchers, store } = fixture(true);
      await app.start();
      const draining = gate();
      const closing = gate();
      apply.mockReturnValueOnce(draining.promise);
      close.mockReturnValueOnce(closing.promise);
      const first = app.config.update(owner, { port: 9013 });
      await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      const queued = app.config.update(owner, { port: 9014 });
      await vi.waitFor(() => expect(store.configs.get(owner)).toMatchObject({ port: 9014 }));
      const disable = app.plugins.setEnabled(owner, false);
      const enable = app.plugins.setEnabled(owner, true);
      await vi.waitFor(() => expect(watchers.size).toBe(0));
      expect(close).not.toHaveBeenCalled();
      draining.resolve();
      await Promise.all([first, queued]);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(apply).toHaveBeenCalledTimes(2);
      expect(watchers.size).toBe(0);
      closing.resolve();
      await Promise.all([disable, enable]);
      expect(watchers.size).toBe(1);
      expect(apply).toHaveBeenCalledTimes(3);
      expect(apply).toHaveBeenLastCalledWith({ enabled: true, port: 9014 });
      expect(close.mock.contexts[0]).toBe(apply.mock.contexts[1]);
      expect(close.mock.contexts[0]).not.toBe(apply.mock.contexts[2]);
    });

    it("closes an uncommitted activation without starting the listener", async () => {
      const { app, owner, apply, close, watchers } = fixture(false, true);
      await app.start();
      const closing = gate();
      close.mockReturnValueOnce(closing.promise);
      const finished = vi.fn();
      const enabling = app.plugins.setEnabled(owner, true).catch(finished);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(finished).not.toHaveBeenCalled();
      closing.resolve();
      await enabling;
      expect(finished).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("activation failed") }));
      expect(apply).not.toHaveBeenCalled();
      expect(watchers.size).toBe(0);
      await app.stop();
      expect(close).toHaveBeenCalledOnce();
    });

    it("awaits listener closure during kernel shutdown", async () => {
      const { app, close, watchers } = fixture(true);
      await app.start();
      const closing = gate();
      close.mockReturnValueOnce(closing.promise);
      const stopped = vi.fn();
      const stopping = app.stop().then(stopped);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(stopped).not.toHaveBeenCalled();
      expect(watchers.size).toBe(0);
      closing.resolve();
      await stopping;
      expect(stopped).toHaveBeenCalledOnce();
    });
  });

  it("boots headless in plain Node, runs a tool call through the loop, and stops cleanly", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    const toolInputs: { readonly text: string }[] = [];
    const afterTurn = vi.fn();
    const compact = vi.fn(() => "summary");
    const plugins: PluginSource[] = [
      sourceFor({
        id: "test.strategy",
        version: "0.1.0",
        engines: { borg: "^0.2.0" },
        permissions: ["loops.strategy"],
        contributes: { kinds: ["loopStrategy"] },
        activate(context) {
          context.capability("borg.loopStrategies", "^1").register({
            id: "test.strategy.short",
            useTools: true,
            decide: ({ turn }) => turn === 0 ? "tools" : "finish",
            beforeModel: () => "use the echo tool",
            afterTurn: ({ turn }) => { afterTurn(turn); },
            onCompact: compact,
          });
        },
      }),
      sourceFor({
        id: "test.config",
        version: "0.1.0",
        engines: { borg: "^0.2.0" },
        permissions: [],
        contributes: { kinds: ["configStore"] },
        activate(context) {
          context.capability("borg.persistence", "^1").registerConfigStore(new MemoryConfigStore());
        },
      }),
      sourceFor({
        id: "test.secrets",
        version: "0.1.0",
        engines: { borg: "^0.2.0" },
        permissions: [],
        contributes: { kinds: ["secretStore"] },
        activate(context) {
          context.capability("borg.persistence", "^1").registerSecretStore(new MemorySecretStore());
        },
      }),
      // Without a distribution preference the first provider is selected.
      sourceFor({
        id: "borg.mock-llm",
        version: "0.1.0",
        engines: { borg: "^0.2.0" },
        permissions: ["models.register"],
        contributes: { kinds: ["llmProvider"] },
        activate(context) {
          context.models.registerProvider({
            id: "borg.mock-llm",
            models: ["mock:scripted"],
            egress: {
              kind: "remote",
              capacity: "internal",
              destination: "https://models.test.invalid/v1/generate",
            },
            async complete(request, permit) {
              await permit.commit();
              const contents = request.messages.map((message) => message.content);
              expect(contents).toContain("summary");
              expect(contents).toContain("Echo kernel");
              expect(contents).toContain("use the echo tool");
              expect(contents).not.toContain("old");
              const toolMessage = request.messages.find(
                (message) => message.role === "tool",
              );
              if (toolMessage) {
                return {
                  content: `continued with ${toolMessage.content}`,
                  usage: { inputTokens: 2, outputTokens: 2 },
                };
              }
              return {
                toolCalls: [
                  {
                    id: "call-1",
                    name: "test.echo",
                    input: { text: "kernel" },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1 },
              };
            },
          });
        },
      }),
      sourceFor({
        id: "test.tools",
        version: "0.1.0",
        engines: { borg: "^0.2.0" },
        permissions: ["tools.register"],
        contributes: { kinds: ["tool"] },
        activate(context) {
          context.tools.register(
            defineTool({
              id: "test.echo",
              description: "Echo one string",
              input: z.object({ text: z.string() }).strict(),
              output: z.object({ echoed: z.string() }).strict(),
              approval: "auto",
              sideEffect: false,
              execute: (input) => {
                toolInputs.push({ text: input.text });
                return { echoed: input.text };
              },
            }),
          );
        },
      }),
    ];

    kernel = createKernel({
      plugins,
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });
    await kernel.start();

    expect(kernel.profiles).toBeUndefined();
    expect(kernel).not.toHaveProperty("personas");
    expect(kernel).not.toHaveProperty("costs");
    expect(kernel.plugins.getActivePluginIds()).toEqual([
      "test.config",
      "test.secrets",
      "test.strategy",
      "borg.mock-llm",
      "test.tools",
    ]);

    const run = await kernel.loops.start({
      prompt: "Echo kernel",
      strategyId: "test.strategy.short",
      maxHistoryMessages: 2,
      conversation: [
        { role: "user", content: "old" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "recent" },
        { role: "assistant", content: "recent response" },
      ],
      security: {
        kind: "root",
        subject: { kind: "kernel-test", id: "tool-call" },
        classification: "internal",
        provenance: {
          kind: "plugin",
          id: "borg.kernel.create-kernel-test",
        },
        operationPrefix: "create-kernel/tool-call",
      },
    });
    await vi.waitFor(() => {
      const status = kernel?.loops.get(run.id)?.status;
      expect(
        status === "completed" || status === "failed" || status === "cancelled",
      ).toBe(true);
    });

    expect(kernel.loops.get(run.id)?.status).toBe("completed");
    expect(kernel.loops.get(run.id)?.output).toBe(
      'continued with {"echoed":"kernel"}',
    );
    expect(toolInputs).toEqual([{ text: "kernel" }]);
    expect(compact).toHaveBeenCalledTimes(2);
    expect(afterTurn.mock.calls).toEqual([[0], [1]]);

    await kernel.stop();
    expect(kernel.plugins.getActivePluginIds()).toEqual([]);
    await expect(kernel.stop()).resolves.toBeUndefined();
  });

  it("boots without listing historical executions and validates referenced contexts lazily", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-history-"));
    const db = new MemoryConfigStore();
    const registry = new PersistenceRegistry();
    registry.registerConfigStore("test.config", db);
    const service = new ExecutionSecurityService(new StoreFacade(registry));
    const ids = [];
    for (let i = 0; i < 260; i++) {
      const binding = await service.bind("test.runs", {
        mode: "root", classification: "internal", subject: { kind: "run", id: String(i) },
        provenance: { kind: "plugin", id: "test.runs" },
      }, "detached");
      ids.push(binding.id);
      if (i < 258) await binding.close({ outcome: "completed", reason: "done" });
    }
    const list = vi.spyOn(db, "listStore");
    const get = vi.spyOn(db, "getStore");
    kernel = createKernel({
      plugins: [memoryConfigSource(db), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });
    await kernel.start();
    const namespace = "kernel.execution-security";
    expect(list.mock.calls.filter(([ns]) => ns === namespace)).toHaveLength(0);
    expect(get.mock.calls.filter(([ns]) => ns === namespace)).toHaveLength(0);
    const restored = kernel.loops.executions;
    const resumed = await restored.bind("test.runs", { mode: "resume", executionId: ids[258] }, "detached");
    expect((await resumed.summary()).lifecycle.state).toBe("open");
    expect((await restored.snapshot("test.runs", ids[0])).lifecycle.state).toBe("closed");
    await restored.auditStoredContexts();
    expect(list.mock.calls.filter(([ns]) => ns === namespace)).toHaveLength(3);
    const values = db.values.get(namespace)!;
    const key = `contexts/${ids[258]}`;
    values.set(key, values.get(`contexts/${ids[259]}`)!);
    await expect(resumed.summary()).rejects.toThrow(/key mismatch/);
    values.set(key, {});
    await expect(resumed.summary()).rejects.toThrow();
    await expect(restored.auditStoredContexts()).rejects.toThrow();
  });
  it("keeps persistence available through a late bind, repeated stop and restart", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    const store = new MemoryConfigStore();
    const write = vi.spyOn(store, "applyStoreTransaction");
    const options = {
      plugins: [memoryConfigSource(store), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    };
    kernel = createKernel(options);
    await kernel.start();
    const executions = kernel.loops.executions;
    const bind = executions.bind.bind(executions);
    const close = vi.spyOn(executions, "close");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(executions, "bind").mockImplementationOnce(async (...args) => {
      await gate;
      return bind(...args);
    });
    const run = await kernel.loops.start({
      prompt: "cancel before setup",
      security: {
        kind: "root",
        subject: { kind: "kernel-test", id: "shutdown" },
        classification: "internal",
        provenance: { kind: "plugin", id: "borg.kernel.create-kernel-test" },
        operationPrefix: "create-kernel/shutdown",
      },
    });
    const stopped = Promise.all([kernel.stop(), kernel.stop()]);
    await vi.waitFor(() => expect(kernel?.loops.get(run.id)?.status).toBe("cancelled"));
    expect(kernel.plugins.isActive("test.config")).toBe(true);
    release();
    await stopped;
    expect(close).toHaveBeenCalledTimes(1);
    expect(kernel.plugins.isActive("test.config")).toBe(false);
    const writes = write.mock.calls.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(write).toHaveBeenCalledTimes(writes);

    kernel = createKernel(options);
    await kernel.start();
    const result = await kernel.loops.executions.summary("kernel.loop", close.mock.calls[0]![1]);
    expect(result.lifecycle).toMatchObject({ state: "closed", outcome: "cancelled" });
    expect(kernel.loops.list()).toHaveLength(0);
  });

  it("rejects a second start() while the kernel is started", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    kernel = createKernel({
      plugins: [memoryConfigSource(), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });
    await kernel.start();

    await expect(kernel.start()).rejects.toThrow("Kernel is already started");
    expect(kernel.plugins.getActivePluginIds()).toEqual([
      "test.config",
      "test.secrets",
    ]);
  });

  it("rejects a concurrent start() while the kernel is starting", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    kernel = createKernel({
      plugins: [memoryConfigSource(), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });
    const first = kernel.start();

    await expect(kernel.start()).rejects.toThrow("Kernel is already starting");
    await expect(first).resolves.toBeUndefined();
  });

  it("rejects start() after stop()", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    kernel = createKernel({
      plugins: [memoryConfigSource(), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });
    await kernel.start();
    await kernel.stop();

    await expect(kernel.start()).rejects.toThrow(
      "Kernel has been stopped; create a new kernel to start again",
    );
    expect(kernel.plugins.getActivePluginIds()).toEqual([]);
  });

  it("stops activating plugins when stop() is called while starting", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    let markRequested!: () => void;
    const secretStoreRequested = new Promise<void>((resolve) => {
      markRequested = resolve;
    });
    let releaseSecretStore!: (id: string) => void;
    kernel = createKernel({
      plugins: [memoryConfigSource(), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: () =>
        new Promise<string>((resolve) => {
          releaseSecretStore = resolve;
          markRequested();
        }),
    });
    const starting = kernel.start();
    await secretStoreRequested;

    await kernel.stop();
    releaseSecretStore("test.secrets");

    await expect(starting).rejects.toThrow("Kernel was stopped while starting");
    expect(kernel.plugins.getActivePluginIds()).toEqual([]);
  });

  it("runs every teardown step when earlier steps fail and rejects stop() with an AggregateError", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    kernel = createKernel({
      modules: desktopModules,
      plugins: [memoryConfigSource(), memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });
    const registerSchema = kernel.config.registerSchema.bind(kernel.config);
    const disposeEnablementSchema = vi.fn();
    vi.spyOn(kernel.config, "registerSchema").mockImplementation(
      (namespace, schema) => {
        const registration = registerSchema(namespace, schema);
        if (namespace !== PLUGIN_ENABLEMENT_NAMESPACE) {
          return registration;
        }
        return {
          dispose: async () => {
            disposeEnablementSchema();
            await registration.dispose();
          },
        };
      },
    );
    await kernel.start();

    const pluginFailure = new Error("plugin deactivation failed");
    const processFailure = new Error("process supervisor shutdown failed");
    const deactivateAll = vi
      .spyOn(kernel.plugins, "deactivateAll")
      .mockRejectedValueOnce(pluginFailure);
    const processShutdown = vi
      .spyOn(ProcessSupervisor.prototype, "shutdown")
      .mockRejectedValueOnce(processFailure);
    const steps = [
      vi.spyOn(SchedulerCore.prototype, "shutdown"),
      vi.spyOn(LoopManager.prototype, "shutdown"),
      deactivateAll,
      vi.spyOn(InteractionService.prototype, "cancelAll"),
      processShutdown,
      vi.spyOn(CommunicationService.prototype, "shutdown"),
      vi.spyOn(TlsService.prototype, "shutdown"),
      vi.spyOn(OAuthService.prototype, "shutdown"),
      vi.spyOn(WebSocketService.prototype, "shutdown"),
      vi.spyOn(NetworkService.prototype, "shutdown"),
      disposeEnablementSchema,
    ];

    const failure = await kernel.stop().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toBe(
      "Kernel stop completed with 2 teardown failure(s)",
    );
    expect((failure as AggregateError).errors).toEqual([
      pluginFailure,
      processFailure,
    ]);
    for (const step of steps) {
      expect(step).toHaveBeenCalledTimes(1);
    }
    const callOrder = steps.map((step) => step.mock.invocationCallOrder[0] ?? -1);
    expect(callOrder).toEqual([...callOrder].sort((left, right) => left - right));

    await expect(kernel.stop()).resolves.toBeUndefined();
    for (const step of steps) {
      expect(step).toHaveBeenCalledTimes(1);
    }
  });

  it("stops cleanly after start() fails because no config store is available", async () => {
    dataDirectory = mkdtempSync(path.join(os.tmpdir(), "borg-kernel-"));
    kernel = createKernel({
      plugins: [memorySecretSource()],
      host: { dataDirectory },
      resolveSecretStore: async () => "test.secrets",
    });

    await expect(kernel.start()).rejects.toThrow(
      "Expected one compatible config store, found 0",
    );
    expect(kernel.plugins.getActivePluginIds()).toEqual([]);

    await expect(kernel.stop()).resolves.toBeUndefined();
    expect(kernel.plugins.getActivePluginIds()).toEqual([]);
    expect(kernel.loops.countLive()).toBe(0);
    expect(kernel.interactions.listPending()).toEqual([]);
    await expect(kernel.start()).rejects.toThrow(
      "Kernel has been stopped; create a new kernel to start again",
    );
  });
});
