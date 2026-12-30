import { bindPluginContext, type PluginOperation } from "./plugin-context";
import type { AgentProfiles, CapabilityProvider } from "./host-services";
import {
  isKernelOnlyEvent,
  type ExecutionResultFlow,
  type ExecutionSubject,
  type ParentExecutionGrant,
} from "@borg-agent/contracts";
import {
  pluginManifestSchema,
  type BorgPluginManifest,
  type Disposable,
  type PluginContributionDeclaration,
  type PluginContext,
  type PluginDefinition,
} from "@borg-agent/plugin-sdk";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { CommandEventBus } from "./command-event-bus";
import type { ExecutionSecurityService } from "./execution-security";
import { satisfiesBorgEngine } from "./engine-range";
import { PluginLoadError } from "./errors";
import type { InteractionService } from "./interaction-service";
import type { LoopManager } from "./loop-manager";
import type { MemoryFacade } from "./memory-facade";
import type { ModelGateway } from "./model-gateway";
import type { NotificationService } from "./notification-service";
import type { SkillService } from "./skill-service";
import type { PromptAssembler } from "./prompt-assembler";
import type { ScannerRegistry } from "./scanner-registry";
import type {
  ConfigFacade,
  PersistenceRegistry,
  SecretFacade,
  StoreFacade,
} from "./persistence";
import type { ToolService } from "./tool-service";
import type { WorkspaceService } from "./workspace-service";
import {
  PLUGIN_ENABLEMENT_NAMESPACE,
  pluginEnablementSchema,
} from "./plugin-enablement";

export type PluginStatus =
  | "discovered"
  | "incompatible"
  | "activating"
  | "active"
  | "deactivating"
  | "disabled"
  | "failed";

export interface PluginSource {
  readonly manifest: unknown;
  /** Set by a trusted process adapter, never read from the plugin manifest. */
  readonly isolation?: { readonly grantedPermissions: readonly string[] };
  loadMain(onFailure?: (error: Error) => void): Promise<PluginDefinition | { readonly default: PluginDefinition }>;
}

export interface PluginRecord {
  readonly id: string;
  readonly version: string;
  readonly status: PluginStatus;
  readonly error?: string;
}

export interface PluginCatalogEntry {
  readonly id: string;
  readonly version: string;
  readonly status: PluginStatus;
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly lockReason?: string;
  readonly isolation?: {
    readonly declaredPermissions: readonly string[];
    readonly grantedPermissions: readonly string[];
  };
}

export interface ActivePluginMetadata {
  readonly id: string;
  readonly version: string;
  readonly uiCapability: string;
  readonly permissions: readonly string[];
  readonly contributes: PluginContributionDeclaration;
}

export interface PluginManagerOptions {
  readonly defaultDisabled?: readonly string[];
  readonly capabilities?: CapabilityProvider | undefined;
  readonly profiles?: AgentProfiles | undefined;
  readonly shutdownTimeoutMs?: number;
  readonly config?: ConfigFacade;
  readonly store?: StoreFacade;
  readonly secrets?: SecretFacade;
  readonly persistence?: PersistenceRegistry;
  readonly notifications?: NotificationService;
  readonly tools?: ToolService;
  readonly models?: ModelGateway;
  readonly executions?: ExecutionSecurityService;
  readonly loops?: LoopManager;
  readonly interactions?: InteractionService;
  readonly skills?: SkillService;
  readonly prompts?: PromptAssembler;
  readonly memory?: MemoryFacade;
  readonly workspaces?: WorkspaceService;
  readonly scanners?: ScannerRegistry;
  readonly showWindow?: () => void;
  executionResultFlow?(
    pluginId: string,
    subject: ExecutionSubject,
  ): ExecutionResultFlow;
  getPluginDataDirectory?(pluginId: string): string;
}

interface ActivePlugin {
  readonly manifest: BorgPluginManifest;
  readonly definition: PluginDefinition;
  readonly controller: AbortController;
  readonly context: PluginContext;
  readonly disposables: Disposable[];
  readonly operations: Set<Promise<unknown>>;
  readonly uiCapability: string;
}

interface StagedRegistration {
  commit(): void;
}

interface PluginActivationOptions {
  readonly bootstrapConfigStore?: boolean;
}

const DEFAULT_PLUGIN_SHUTDOWN_TIMEOUT_MS = 5_000;

function asDefinition(
  module: PluginDefinition | { readonly default: PluginDefinition },
): PluginDefinition {
  return "default" in module ? module.default : module;
}

function sorted(values: readonly string[] | undefined): readonly string[] {
  return [...(values ?? [])].sort();
}

function sameValues(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  return JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
}

function isJsonConfigDocument(value: unknown): boolean {
  const isJson = (candidate: unknown): boolean => {
    if (
      candidate === null ||
      typeof candidate === "string" ||
      typeof candidate === "boolean"
    ) {
      return true;
    }
    if (typeof candidate === "number") {
      return Number.isFinite(candidate);
    }
    if (Array.isArray(candidate)) {
      return candidate.every(isJson);
    }
    if (typeof candidate !== "object") {
      return false;
    }
    const prototype = Object.getPrototypeOf(candidate);
    return (
      (prototype === Object.prototype || prototype === null) &&
      Object.getOwnPropertySymbols(candidate).length === 0 &&
      Object.values(candidate).every(isJson)
    );
  };

  return (
    value !== null &&
    !Array.isArray(value) &&
    typeof value === "object" &&
    isJson(value)
  );
}

function definitionsAgree(manifest: BorgPluginManifest, definition: PluginDefinition): boolean {
  return (
    manifest.id === definition.id &&
    manifest.version === definition.version &&
    manifest.engines.borg === definition.engines.borg &&
    sameValues(manifest.permissions, definition.permissions) &&
    sameValues(manifest.contributes.commands, definition.contributes.commands) &&
    sameValues(manifest.contributes.events, definition.contributes.events) &&
    sameValues(manifest.contributes.extensionPoints, definition.contributes.extensionPoints) &&
    sameValues(manifest.contributes.kinds, definition.contributes.kinds)
  );
}

async function withTimeout(
  operation: () => void | Promise<void>,
  timeoutMs: number,
  description: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${description} exceeded ${timeoutMs}ms`)),
      timeoutMs,
    );
  });

  try {
    await Promise.race([Promise.resolve().then(operation), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

class ActivationCancelled extends Error {}

interface PendingActivation {
  cancel(): void;
  readonly finished: Promise<void>;
}

// Plugin code may ignore cancellation. Release the manager immediately while
// retaining a rejection handler for the abandoned operation.
async function duringActivation<T>(signal: AbortSignal, operation: Promise<T>): Promise<T> {
  let abort!: () => void;
  const cancellation = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    const result = await Promise.race([operation, cancellation]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class PluginManager {
  readonly #records = new Map<string, PluginRecord>();
  readonly #sources = new Map<string, PluginSource>();
  readonly #locks = new Map<string, string>();
  #overrides: Record<string, boolean> = {};
  readonly #active = new Map<string, ActivePlugin>();
  readonly #activationOrder: string[] = [];
  readonly #pending = new Map<string, PendingActivation>();
  readonly #changes = new Map<string, Promise<PluginCatalogEntry>>();
  #shutdownGeneration = 0;
  #draining = 0;
  readonly #stopping = new Map<string, Promise<void>>();
  readonly #subscribers = new Map<symbol, () => void | Promise<void>>();
  readonly #shutdownTimeoutMs: number;
  readonly #options: PluginManagerOptions;
  readonly #operationContext = new AsyncLocalStorage<PluginOperation>();
  readonly #parentExecutionGrantContext =
    new AsyncLocalStorage<ParentExecutionGrant>();

  constructor(
    readonly bus: CommandEventBus,
    readonly hostVersion: string,
    options: PluginManagerOptions = {},
  ) {
    this.#shutdownTimeoutMs =
      options.shutdownTimeoutMs ?? DEFAULT_PLUGIN_SHUTDOWN_TIMEOUT_MS;
    this.#options = options;
  }

  subscribe(subscriber: () => void | Promise<void>): Disposable {
    const token = Symbol("plugin-lifecycle-subscriber");
    this.#subscribers.set(token, subscriber);
    return {
      dispose: () => {
        this.#subscribers.delete(token);
      },
    };
  }

  async activateConfigStore(source: PluginSource): Promise<PluginRecord> {
    const parsed = pluginManifestSchema.safeParse(source.manifest);
    if (
      !parsed.success ||
      !parsed.data.contributes.kinds?.includes("configStore")
    ) {
      throw new PluginLoadError(
        parsed.success ? parsed.data.id : "unknown",
        "Bootstrap source does not declare configStore",
      );
    }
    return this.activate(source, { bootstrapConfigStore: true });
  }

  async activate(
    source: PluginSource,
    activationOptions: PluginActivationOptions = {},
  ): Promise<PluginRecord> {
    const parsedManifest = pluginManifestSchema.safeParse(source.manifest);
    if (!parsedManifest.success) {
      throw new PluginLoadError(
        "unknown",
        "Plugin manifest did not match the Borg manifest schema",
        { cause: parsedManifest.error },
      );
    }

    const manifest: BorgPluginManifest = parsedManifest.data;
    if (this.#draining) throw new PluginLoadError(manifest.id, "Plugins are shutting down");
    if (source.isolation && manifest.contributes.kinds?.some(
      (kind) => kind === "configStore" || kind === "secretStore",
    )) {
      throw new PluginLoadError(manifest.id, "Isolated plugins cannot provide kernel storage");
    }
    const reservedEvent = manifest.contributes.events?.find((eventId) =>
      isKernelOnlyEvent(eventId),
    );
    if (reservedEvent !== undefined) {
      throw new PluginLoadError(
        manifest.id,
        `Event ${reservedEvent} is reserved by the kernel`,
      );
    }
    const existingRecord = this.#records.get(manifest.id);
    if (existingRecord?.status === "disabled" ||
        (source.isolation && existingRecord?.status === "failed")) {
      this.#records.delete(manifest.id);
    } else if (existingRecord) {
      throw new PluginLoadError(manifest.id, `Plugin ${manifest.id} was discovered twice`);
    }

    this.#sources.set(manifest.id, source);
    if (!satisfiesBorgEngine(manifest.engines.borg, this.hostVersion)) {
      const record: PluginRecord = {
        id: manifest.id,
        version: manifest.version,
        status: "incompatible",
        error: `Requires Borg ${manifest.engines.borg}; host is ${this.hostVersion}`,
      };
      this.#records.set(manifest.id, record);
      this.#publishLifecycle();
      return record;
    }

    this.#records.set(manifest.id, {
      id: manifest.id,
      version: manifest.version,
      status: "activating",
    });

    const controller = new AbortController();
    let finish!: () => void;
    const pending = {
      cancel: () => controller.abort(new ActivationCancelled()),
      finished: new Promise<void>((resolve) => { finish = resolve; }),
    };
    this.#pending.set(manifest.id, pending);
    const disposables: Disposable[] = [];
    const operations = new Set<Promise<unknown>>();
    const stagedRegistrations: StagedRegistration[] = [];
    let activationCommitted = false;
    let definition: PluginDefinition | undefined;
    let context: PluginContext | undefined;

    try {
      const grants = source.isolation?.grantedPermissions ?? manifest.permissions;
      if (grants.some((permission) => !manifest.permissions.includes(permission))) {
        throw new PluginLoadError(manifest.id, "Cannot grant undeclared permissions");
      }
      // Only the trusted adapter receives this lifecycle callback. A stale exit
      // notification must never revoke a different instance of the same plugin.
      const onFailure = (error: Error) => {
        if (controller.signal.aborted) return;
        if (this.#active.get(manifest.id)?.controller === controller) {
          void this.#stop(manifest.id, error).catch((failure: unknown) =>
            console.error(`[kernel] failed to stop ${manifest.id}`, failure),
          );
        } else {
          controller.abort(error);
        }
      };
      definition = asDefinition(await duringActivation(
        controller.signal,
        source.isolation ? source.loadMain(onFailure) : source.loadMain(),
      ));
      if (!definitionsAgree(manifest, definition)) {
        throw new PluginLoadError(
          manifest.id,
          `Plugin ${manifest.id} main definition does not agree with its static manifest`,
        );
      }

      const permissions = new Set(grants);
      const track = <TDisposable extends Disposable>(disposable: TDisposable): TDisposable => {
        if (controller.signal.aborted) {
          void this.#disposeAll([disposable]);
        } else {
          disposables.push(disposable);
        }
        return disposable;
      };
      const trackOperation = <T>(operation: Promise<T>): Promise<T> => {
        operations.add(operation);
        return operation.finally(() => {
          operations.delete(operation);
        });
      };
      const stage = (factory: () => Disposable): Disposable => {
        if (controller.signal.aborted) {
          throw new Error(`Plugin ${manifest.id} context is no longer active`);
        }
        if (activationCommitted) {
          return track(factory());
        }

        let committed: Disposable | undefined;
        let disposed = false;
        const placeholder: Disposable = {
          dispose: async () => {
            if (disposed) return;
            disposed = true;
            await committed?.dispose();
          },
        };
        track(placeholder);
        stagedRegistrations.push({
          commit: () => {
            if (!disposed) {
              committed = factory();
            }
          },
        });
        return placeholder;
      };
      if (
        definition.configSchema &&
        activationOptions.bootstrapConfigStore === true
      ) {
        const defaults = definition.configSchema.safeParse({});
        if (!defaults.success || !isJsonConfigDocument(defaults.data)) {
          throw new PluginLoadError(
            manifest.id,
            `Bootstrap config schema for ${manifest.id} requires unavailable configuration`,
            defaults.success ? undefined : { cause: defaults.error },
          );
        }
      } else if (definition.configSchema) {
        controller.signal.throwIfAborted();
        const config = this.#options.config;
        if (!config) throw new Error("Config facade is unavailable");
        track(config.registerSchema(manifest.id, definition.configSchema));
        await duringActivation(controller.signal, config.get(manifest.id));
      }

      context = bindPluginContext({
        manifest,
        permissions,
        isolated: !!source.isolation,
        bootstrapConfigStore: activationOptions.bootstrapConfigStore === true,
        dependencies: this.#options,
        hostVersion: this.hostVersion,
        bus: this.bus,
        operationContext: this.#operationContext,
        parentExecutionGrantContext: this.#parentExecutionGrantContext,
        signal: controller.signal,
        isActive: () => this.#active.get(manifest.id)?.controller === controller,
        stage,
        track,
        trackOperation,
      });

      controller.signal.throwIfAborted();
      await duringActivation(
        controller.signal,
        Promise.resolve(definition.activate(context)).then((disposable) => {
          if (disposable) track(disposable);
        }),
      );

      controller.signal.throwIfAborted();
      for (const registration of stagedRegistrations) {
        registration.commit();
      }
      controller.signal.throwIfAborted();
      activationCommitted = true;
      this.#pending.delete(manifest.id);

      this.#active.set(manifest.id, {
        manifest: { ...manifest, permissions: [...permissions] },
        definition,
        controller,
        context,
        disposables,
        operations,
        uiCapability: randomUUID(),
      });
      this.#activationOrder.push(manifest.id);

      const record: PluginRecord = {
        id: manifest.id,
        version: manifest.version,
        status: "active",
      };
      this.#records.set(manifest.id, record);
      this.#publishLifecycle();
      return record;
    } catch (error) {
      controller.abort(error);
      this.#options.tools?.removePlugin(manifest.id);
      this.#options.models?.removePlugin(manifest.id);
      this.#options.prompts?.removePlugin(manifest.id);
      this.#options.memory?.removePlugin(manifest.id);
      this.#options.scanners?.removePlugin(manifest.id);
      try {
        await this.#options.capabilities?.release?.(manifest.id);
      } catch (failure) {
        console.error(`[kernel] plugin ${manifest.id} resource cleanup failed`, failure);
      }
      await this.#disposeAll(disposables);
      this.bus.removePlugin(manifest.id);

      if (controller.signal.reason instanceof ActivationCancelled) {
        const record: PluginRecord = { id: manifest.id, version: manifest.version, status: "disabled" };
        this.#records.set(manifest.id, record);
        this.#publishLifecycle();
        return record;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.#records.set(manifest.id, {
        id: manifest.id,
        version: manifest.version,
        status: "failed",
        error: message,
      });
      this.#publishLifecycle();

      throw error instanceof PluginLoadError
        ? error
        : new PluginLoadError(manifest.id, `Plugin ${manifest.id} failed to activate: ${message}`, {
            cause: error,
          });
    } finally {
      if (this.#pending.get(manifest.id) === pending) this.#pending.delete(manifest.id);
      finish();
    }
  }

  async activateAll(sources: readonly PluginSource[]): Promise<readonly PluginRecord[]> {
    if (this.#draining) return [];
    const generation = this.#shutdownGeneration;
    this.#overrides = await this.#readOverrides();
    const records: PluginRecord[] = [];
    for (const source of sources) {
      if (generation !== this.#shutdownGeneration) break;
      const parsed = pluginManifestSchema.safeParse(source.manifest);
      if (parsed.success) {
        this.#sources.set(parsed.data.id, source);
        if (!this.#enabled(parsed.data.id)) {
          const record: PluginRecord = {
            id: parsed.data.id,
            version: parsed.data.version,
            status: "disabled",
          };
          this.#records.set(parsed.data.id, record);
          this.#publishLifecycle();
          records.push(record);
          continue;
        }
      }
      try {
        records.push(await this.activate(source));
      } catch (error) {
        console.error("[kernel] plugin activation failed", error);
        if (parsed.success) {
          const record = this.#records.get(parsed.data.id);
          if (record) {
            records.push(record);
          }
        }
      }
    }
    return records;
  }

  lock(pluginId: string, reason: string): void {
    this.#locks.set(pluginId, reason);
  }

  listCatalog(): readonly PluginCatalogEntry[] {
    const ids = new Set([...this.#sources.keys(), ...this.#records.keys()]);
    return [...ids]
      .map((pluginId) => this.#toCatalogEntry(pluginId))
      .sort((left, right) => {
        if (left.locked !== right.locked) {
          return left.locked ? -1 : 1;
        }
        return left.id.localeCompare(right.id);
      });
  }

  async setEnabled(
    pluginId: string,
    enabled: boolean,
  ): Promise<PluginCatalogEntry> {
    if (this.#draining) throw new Error("Plugins are shutting down");
    const source = this.#sources.get(pluginId);
    const record = this.#records.get(pluginId);
    if (!source && !record) {
      throw new Error(`Unknown plugin ${pluginId}`);
    }
    const lockReason = this.#locks.get(pluginId);
    if (lockReason !== undefined) {
      throw new Error(`Plugin ${pluginId} is locked: ${lockReason}`);
    }

    // Serialize preference writes and teardown per id, but interrupt a pending
    // load/activation synchronously so a disable never waits on plugin code.
    const previous = this.#changes.get(pluginId);
    const generation = this.#shutdownGeneration;
    const change = Promise.resolve(previous).catch(() => undefined).then(async () => {
      if (!source?.isolation) {
        await this.#options.config?.update(PLUGIN_ENABLEMENT_NAMESPACE, { [pluginId]: enabled });
        this.#overrides[pluginId] = enabled;
      }
      await this.#pending.get(pluginId)?.finished;
      await this.#stopping.get(pluginId);
      if (enabled) {
        if (generation === this.#shutdownGeneration && this.#changes.get(pluginId) === change &&
            !this.#active.has(pluginId)) {
          if (!source) throw new Error(`Plugin ${pluginId} has no stored source`);
          await this.activate(source);
        }
      } else if (this.#active.has(pluginId)) {
        await this.deactivate(pluginId);
      } else if (this.#records.get(pluginId)?.status !== "disabled") {
        this.#records.set(pluginId, {
          id: pluginId,
          version: record?.version ?? this.#sourceVersion(pluginId),
          status: "disabled",
        });
        this.#publishLifecycle();
      }
      return this.#toCatalogEntry(pluginId);
    });
    this.#changes.set(pluginId, change);
    if (!enabled) this.#pending.get(pluginId)?.cancel();
    try {
      return await change;
    } finally {
      if (this.#changes.get(pluginId) === change) this.#changes.delete(pluginId);
    }
  }

  async deactivate(pluginId: string): Promise<void> {
    const pending = this.#pending.get(pluginId);
    if (pending) {
      pending.cancel();
      return pending.finished;
    }
    return this.#stop(pluginId);
  }

  #stop(pluginId: string, failure?: Error): Promise<void> {
    const existing = this.#stopping.get(pluginId);
    if (existing) return existing;
    const stopping = this.#deactivate(pluginId, failure).finally(() => {
      this.#stopping.delete(pluginId);
    });
    this.#stopping.set(pluginId, stopping);
    return stopping;
  }

  async #deactivate(pluginId: string, failure?: Error): Promise<void> {
    const active = this.#active.get(pluginId);
    if (!active) {
      return;
    }

    this.#records.set(pluginId, {
      id: pluginId,
      version: active.manifest.version,
      status: "deactivating",
    });
    let deactivationError: unknown;
    const shutdownDeadline = Date.now() + this.#shutdownTimeoutMs;
    this.bus.removePlugin(pluginId);
    active.controller.abort(new Error(`Plugin ${pluginId} is deactivating`));
    this.#options.tools?.removePlugin(pluginId);
    this.#options.models?.removePlugin(pluginId);
    this.#options.prompts?.removePlugin(pluginId);
    this.#options.memory?.removePlugin(pluginId);
    this.#options.scanners?.removePlugin(pluginId);
    if (this.#options.capabilities?.release) {
      try {
        await withTimeout(
          async () => this.#options.capabilities?.release?.(pluginId),
          Math.max(1, shutdownDeadline - Date.now()),
          `Plugin ${pluginId} capability cleanup`,
        );
      } catch (error) {
        deactivationError = error;
        console.error(`[kernel] plugin ${pluginId} capabilities did not stop`, error);
      }
    }
    try {
      await withTimeout(
        async () => this.#options.loops?.cancelOwned(pluginId),
        Math.max(1, shutdownDeadline - Date.now()),
        `Plugin ${pluginId} loop cancellation`,
      );
    } catch (error) {
      deactivationError = error;
      console.error(`[kernel] plugin ${pluginId} loops did not stop`, error);
    }

    if (active.operations.size > 0) {
      try {
        await withTimeout(
          async () => {
            await Promise.allSettled([...active.operations]);
          },
          Math.max(1, shutdownDeadline - Date.now()),
          `Plugin ${pluginId} active operations`,
        );
      } catch (error) {
        deactivationError = error;
        console.error(`[kernel] plugin ${pluginId} operations did not stop`, error);
      }
    }
    try {
      await withTimeout(
        async () => active.definition.deactivate?.(active.context),
        Math.max(1, shutdownDeadline - Date.now()),
        `Plugin ${pluginId} deactivation`,
      );
    } catch (error) {
      deactivationError ??= error;
      console.error(`[kernel] plugin ${pluginId} deactivation failed`, error);
    } finally {
      await this.#disposeAll(active.disposables, shutdownDeadline);
      this.#active.delete(pluginId);
      const orderIndex = this.#activationOrder.lastIndexOf(pluginId);
      if (orderIndex >= 0) {
        this.#activationOrder.splice(orderIndex, 1);
      }
      this.#records.set(pluginId, {
        id: pluginId,
        version: active.manifest.version,
        ...(failure
          ? { status: "failed" as const, error: failure.message }
          : { status: "disabled" as const }),
      });
      this.#publishLifecycle();
    }

    if (deactivationError !== undefined) {
      throw deactivationError;
    }
  }

  async deactivateAll(): Promise<void> {
    this.#shutdownGeneration++;
    this.#draining++;
    try {
      await this.#drain();
    } finally {
      this.#draining--;
    }
  }

  async #drain(): Promise<void> {
    const pending = [...this.#pending.values()];
    for (const activation of pending) activation.cancel();
    await Promise.allSettled([...this.#changes.values(), ...pending.map(({ finished }) => finished)]);
    for (const pluginId of [...this.#activationOrder].reverse()) {
      try {
        await this.deactivate(pluginId);
      } catch (error) {
        console.error(`[kernel] continuing after ${pluginId} shutdown failure`, error);
      }
    }
  }

  getRecords(): readonly PluginRecord[] {
    return [...this.#records.values()];
  }

  getActivePluginIds(): readonly string[] {
    return [...this.#activationOrder];
  }

  isActive(pluginId: string): boolean {
    return this.#active.has(pluginId);
  }

  hasPermission(pluginId: string, permission: string): boolean {
    return this.#active
      .get(pluginId)
      ?.manifest.permissions.includes(permission) ?? false;
  }

  hasDeclaredEvent(eventId: string): boolean {
    return [...this.#active.values()].some(({ manifest }) =>
      manifest.contributes.events?.includes(eventId),
    );
  }

  resolveUiCapability(capability: string): string | undefined {
    for (const [pluginId, active] of this.#active) {
      if (active.uiCapability === capability) {
        return pluginId;
      }
    }
    return undefined;
  }

  getActivePluginMetadata(): readonly ActivePluginMetadata[] {
    return this.#activationOrder.flatMap((pluginId) => {
      const active = this.#active.get(pluginId);
      return active
        ? [
            {
              id: active.manifest.id,
              version: active.manifest.version,
              uiCapability: active.uiCapability,
              permissions: active.manifest.permissions,
              contributes: active.manifest.contributes,
            },
          ]
        : [];
    });
  }

  #publishLifecycle(): void {
    for (const subscriber of this.#subscribers.values()) {
      try {
        const result = subscriber();
        void Promise.resolve(result).catch((error: unknown) =>
          console.error("[kernel] plugin lifecycle subscriber failed", error),
        );
      } catch (error) {
        console.error("[kernel] plugin lifecycle subscriber failed", error);
      }
    }
  }

  #enabled(id: string): boolean {
    // Consent is scoped to this running instance. Never inherit a stored
    // override for the same id, which may belong to different code or grants.
    if (this.#sources.get(id)?.isolation) return this.isActive(id);
    return this.#locks.has(id) ||
      (this.#overrides[id] ?? !this.#options.defaultDisabled?.includes(id));
  }

  async #readOverrides(): Promise<Record<string, boolean>> {
    const config = this.#options.config;
    if (!config) {
      return {};
    }
    try {
      const document = await config.get(PLUGIN_ENABLEMENT_NAMESPACE);
      return pluginEnablementSchema.parse(document);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message ===
          `Config schema for ${PLUGIN_ENABLEMENT_NAMESPACE} is unavailable`
      ) {
        return {};
      }
      throw error;
    }
  }

  #sourceVersion(pluginId: string): string {
    const source = this.#sources.get(pluginId);
    if (!source) {
      return "0.0.0";
    }
    const parsed = pluginManifestSchema.safeParse(source.manifest);
    return parsed.success ? parsed.data.version : "0.0.0";
  }

  #toCatalogEntry(pluginId: string): PluginCatalogEntry {
    const record = this.#records.get(pluginId);
    const lockReason = this.#locks.get(pluginId);
    const source = this.#sources.get(pluginId);
    const entry = {
      ...(source?.isolation && {
        isolation: {
          declaredPermissions: pluginManifestSchema.parse(source.manifest).permissions,
          grantedPermissions: [...source.isolation.grantedPermissions],
        },
      }),
      id: pluginId,
      version: record?.version ?? this.#sourceVersion(pluginId),
      status: record?.status ?? "discovered",
      enabled: this.#enabled(pluginId),
      locked: lockReason !== undefined,
    };
    return lockReason === undefined ? entry : { ...entry, lockReason };
  }

  async #disposeAll(
    disposables: readonly Disposable[],
    deadline = Date.now() + this.#shutdownTimeoutMs,
  ): Promise<void> {
    for (const disposable of [...disposables].reverse()) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        console.error("[kernel] plugin disposal deadline exhausted");
        break;
      }
      try {
        await withTimeout(
          () => disposable.dispose(),
          remainingMs,
          "Plugin disposable",
        );
      } catch (error) {
        console.error("[kernel] plugin disposal failed", error);
      }
    }
  }
}
