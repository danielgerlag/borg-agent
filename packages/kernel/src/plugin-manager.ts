import {
  isKernelOnlyEvent,
  type CommandDefinition,
  type ExecutionResultFlow,
  type ExecutionSubject,
  type ParentExecutionGrant,
} from "@borg-agent/contracts";
import {
  CapabilityError,
  checkCapabilityVersion,
  type PluginCapabilities,
  pluginManifestSchema,
  type BorgPluginManifest,
  type Disposable,
  type PluginContributionDeclaration,
  type PluginContext,
  type PluginDefinition,
  type PluginLogger,
} from "@borg-agent/plugin-sdk";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { CommandEventBus } from "./command-event-bus";
import type { CommunicationService } from "./communication-service";
import type { CostLedger } from "./cost-ledger";
import type { ExecutionSecurityService } from "./execution-security";
import { satisfiesBorgEngine } from "./engine-range";
import { PluginLoadError } from "./errors";
import type { GraphContributionRegistry } from "./graph-contribution-registry";
import type { InteractionService } from "./interaction-service";
import type { LoopManager } from "./loop-manager";
import type { MemoryFacade } from "./memory-facade";
import type { ModelGateway } from "./model-gateway";
import type { NotificationService } from "./notification-service";
import type { PersonaService } from "./persona-service";
import type { SkillService } from "./skill-service";
import type { PromptAssembler } from "./prompt-assembler";
import type { SchedulerCore } from "./scheduler-core";
import type { ScannerRegistry } from "./scanner-registry";
import type {
  ConfigFacade,
  PersistenceRegistry,
  SecretFacade,
  StoreFacade,
} from "./persistence";
import type { NetworkService } from "./network-service";
import type { ProcessSupervisor } from "./process-supervisor";
import type { SandboxFactory } from "./sandbox-factory";
import type { ToolService } from "./tool-service";
import type { TlsService } from "./tls-service";
import type { OAuthService } from "./oauth-service";
import type { WebSocketService } from "./websocket-service";
import type { A2AService } from "./a2a-service";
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

const capabilityPermissions: Record<keyof PluginCapabilities, readonly string[]> = {
  persistence: [],
  executions: ["executions.manage"],
  cost: ["cost.read"],
  personas: ["personas.read", "personas.write"],
  skills: ["personas.read", "personas.write"],
  workspace: ["workspace.manage"],
  memory: ["memory.read", "memory.write", "memory.provide"],
  sandbox: ["sandbox.run"],
  scanners: ["scanners.register"],
  graphs: ["graphs.contribute", "graphs.readContributions"],
  scheduler: ["scheduler.manage"],
  runtime: ["runtime.background"],
  process: ["subprocess:mcp"],
  http: ["network:dynamic"],
  channels: ["channels.register", "channels.send"],
  webSockets: ["network:websocket"],
  tls: ["network:tls"],
  oauth: ["oauth.connect"],
  a2a: ["a2a.read"],
  window: ["window.show"],
  dataDir: ["fs:pluginData"],
  notify: ["notifications:send"],
};

export interface PluginSource {
  readonly manifest: unknown;
  loadMain(): Promise<PluginDefinition | { readonly default: PluginDefinition }>;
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
}

export interface ActivePluginMetadata {
  readonly id: string;
  readonly version: string;
  readonly uiCapability: string;
  readonly permissions: readonly string[];
  readonly contributes: PluginContributionDeclaration;
}

export interface PluginManagerOptions {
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
  readonly costs?: CostLedger;
  readonly personas?: PersonaService;
  readonly skills?: SkillService;
  readonly prompts?: PromptAssembler;
  readonly memory?: MemoryFacade;
  readonly workspaces?: WorkspaceService;
  readonly graphContributions?: GraphContributionRegistry;
  readonly scheduler?: SchedulerCore;
  readonly processes?: ProcessSupervisor;
  readonly sandbox?: SandboxFactory;
  readonly http?: NetworkService;
  readonly scanners?: ScannerRegistry;
  readonly channels?: CommunicationService;
  readonly webSockets?: WebSocketService;
  readonly tls?: TlsService;
  readonly oauth?: OAuthService;
  readonly a2a?: A2AService;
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

function createConsoleLogger(pluginId: string): PluginLogger {
  const prefix = `[plugin:${pluginId}]`;
  return {
    debug: (message, metadata) => console.debug(prefix, message, metadata ?? {}),
    info: (message, metadata) => console.info(prefix, message, metadata ?? {}),
    warn: (message, metadata) => console.warn(prefix, message, metadata ?? {}),
    error: (message, metadata) => console.error(prefix, message, metadata ?? {}),
  };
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

export class PluginManager {
  readonly #records = new Map<string, PluginRecord>();
  readonly #sources = new Map<string, PluginSource>();
  readonly #locks = new Map<string, string>();
  #disabled = new Set<string>();
  readonly #active = new Map<string, ActivePlugin>();
  readonly #activationOrder: string[] = [];
  readonly #subscribers = new Map<symbol, () => void | Promise<void>>();
  readonly #shutdownTimeoutMs: number;
  readonly #options: PluginManagerOptions;
  readonly #operationContext = new AsyncLocalStorage<{
    readonly pluginId: string;
    readonly commandId: string;
    readonly signal: AbortSignal;
    active: boolean;
  }>();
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
    this.#sources.set(manifest.id, source);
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
    if (existingRecord?.status === "disabled") {
      this.#records.delete(manifest.id);
    } else if (existingRecord) {
      throw new PluginLoadError(manifest.id, `Plugin ${manifest.id} was discovered twice`);
    }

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
    const disposables: Disposable[] = [];
    const operations = new Set<Promise<unknown>>();
    const stagedRegistrations: StagedRegistration[] = [];
    let activationCommitted = false;
    let definition: PluginDefinition | undefined;
    let context: PluginContext | undefined;

    try {
      definition = asDefinition(await source.loadMain());
      if (!definitionsAgree(manifest, definition)) {
        throw new PluginLoadError(
          manifest.id,
          `Plugin ${manifest.id} main definition does not agree with its static manifest`,
        );
      }

      const commandIds = new Set(manifest.contributes.commands ?? []);
      const eventIds = new Set(manifest.contributes.events ?? []);
      const contributionKinds = new Set(manifest.contributes.kinds ?? []);
      const permissions = new Set(manifest.permissions);
      const track = <TDisposable extends Disposable>(disposable: TDisposable): TDisposable => {
        disposables.push(disposable);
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
      const assertContextActive = (): void => {
        if (controller.signal.aborted) {
          throw new Error(`Plugin ${manifest.id} context is no longer active`);
        }
      };
      const assertOrdinaryContext = (): void => {
        if (activationOptions.bootstrapConfigStore === true) {
          throw new Error(
            `Bootstrap config store ${manifest.id} cannot use ordinary host services`,
          );
        }
      };
      const assertPermission = (permission: string): void => {
        if (!permissions.has(permission)) {
          throw new Error(`Plugin ${manifest.id} did not declare permission ${permission}`);
        }
      };
      const assertContribution = (kind: string): void => {
        if (!contributionKinds.has(kind)) {
          throw new Error(`Plugin ${manifest.id} did not declare contribution ${kind}`);
        }
      };
      const requireConfig = (): ConfigFacade => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.config) {
          throw new Error("Config facade is unavailable");
        }
        return this.#options.config;
      };
      const requireStore = (): StoreFacade => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.store) {
          throw new Error("Store facade is unavailable");
        }
        return this.#options.store;
      };
      const requireSecrets = (): SecretFacade => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.secrets) {
          throw new Error("Secrets facade is unavailable");
        }
        return this.#options.secrets;
      };
      const requirePersistence = (): PersistenceRegistry => {
        assertContextActive();
        if (!this.#options.persistence) {
          throw new Error("Persistence registry is unavailable");
        }
        return this.#options.persistence;
      };
      const requirePersonas = (): PersonaService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.personas) {
          throw new Error("Persona service is unavailable");
        }
        return this.#options.personas;
      };
      const requireSkills = (): SkillService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.skills) {
          throw new Error("Skill service is unavailable");
        }
        return this.#options.skills;
      };
      const requireWorkspaces = (): WorkspaceService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.workspaces) {
          throw new Error("Workspace service is unavailable");
        }
        return this.#options.workspaces;
      };
      const requirePrompts = (): PromptAssembler => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.prompts) {
          throw new Error("Prompt assembler is unavailable");
        }
        return this.#options.prompts;
      };
      const requireMemory = (): MemoryFacade => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.memory) {
          throw new Error("Memory facade is unavailable");
        }
        return this.#options.memory;
      };
      const requireSandbox = (): SandboxFactory => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.sandbox) {
          throw new Error("Sandbox factory is unavailable");
        }
        return this.#options.sandbox;
      };
      const requireTools = (): ToolService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.tools) {
          throw new Error("Tool service is unavailable");
        }
        return this.#options.tools;
      };
      const requireModels = (): ModelGateway => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.models) {
          throw new Error("Model gateway is unavailable");
        }
        return this.#options.models;
      };
      const requireExecutions = (): ExecutionSecurityService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.executions) {
          throw new Error("Execution security service is unavailable");
        }
        return this.#options.executions;
      };
      const requireLoops = (): LoopManager => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.loops) {
          throw new Error("Loop manager is unavailable");
        }
        return this.#options.loops;
      };
      const requireInteractions = (): InteractionService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.interactions) {
          throw new Error("Interaction service is unavailable");
        }
        return this.#options.interactions;
      };
      const requireScheduler = (): SchedulerCore => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.scheduler) {
          throw new Error("Scheduler service is unavailable");
        }
        return this.#options.scheduler;
      };
      const requireGraphContributions = (): GraphContributionRegistry => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.graphContributions) {
          throw new Error("Graph contribution registry is unavailable");
        }
        return this.#options.graphContributions;
      };
      const requireProcesses = (): ProcessSupervisor => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.processes) {
          throw new Error("Process supervisor is unavailable");
        }
        return this.#options.processes;
      };
      const requireHttp = (): NetworkService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.http) {
          throw new Error("Network service is unavailable");
        }
        return this.#options.http;
      };
      const requireScanners = (): ScannerRegistry => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.scanners) {
          throw new Error("Prompt scanner registry is unavailable");
        }
        return this.#options.scanners;
      };
      const requireChannels = (): CommunicationService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.channels) {
          throw new Error("Communication service is unavailable");
        }
        return this.#options.channels;
      };
      const requireWebSockets = (): WebSocketService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.webSockets) {
          throw new Error("WebSocket service is unavailable");
        }
        return this.#options.webSockets;
      };
      const requireTls = (): TlsService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.tls) {
          throw new Error("TLS service is unavailable");
        }
        return this.#options.tls;
      };
      const requireOauth = (): OAuthService => {
        assertContextActive();
        assertOrdinaryContext();
        if (!this.#options.oauth) {
          throw new Error("OAuth service is unavailable");
        }
        return this.#options.oauth;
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
        const config = requireConfig();
        track(config.registerSchema(manifest.id, definition.configSchema));
        await config.get(manifest.id);
      }

      const services: Omit<PluginContext, "capability"> & PluginCapabilities = {
        pluginId: manifest.id,
        signal: controller.signal,
        host: {
          version: this.hostVersion,
          platform: process.platform,
        },
        dataDir:
          permissions.has("fs:pluginData")
            ? (this.#options.getPluginDataDirectory?.(manifest.id) ?? "")
            : "",
        logger: createConsoleLogger(manifest.id),
        config: {
          get: () => requireConfig().get(manifest.id),
          update: (patch) => requireConfig().update(manifest.id, patch),
          watch: (handler) =>
            stage(() => requireConfig().watch(manifest.id, handler)),
        },
        store: {
          get: (key) => requireStore().get(manifest.id, key),
          set: (key, value) => requireStore().set(manifest.id, key, value),
          delete: (key) => requireStore().delete(manifest.id, key),
          list: (prefix) => requireStore().list(manifest.id, prefix),
          transaction: (operations) =>
            requireStore().transaction(manifest.id, operations),
        },
        secrets: {
          get: (key) => {
            assertOrdinaryContext();
            assertPermission("secrets:read");
            return requireSecrets().get(manifest.id, key);
          },
          set: (key, value) => {
            assertOrdinaryContext();
            assertPermission("secrets:write");
            return requireSecrets().set(manifest.id, key, value);
          },
          delete: (key) => {
            assertOrdinaryContext();
            assertPermission("secrets:write");
            return requireSecrets().delete(manifest.id, key);
          },
          has: (key) => {
            assertOrdinaryContext();
            assertPermission("secrets:read");
            return requireSecrets().has(manifest.id, key);
          },
        },
        persistence: {
          registerConfigStore: (provider) => {
            assertContribution("configStore");
            return stage(() =>
              requirePersistence().registerConfigStore(manifest.id, provider),
            );
          },
          registerSecretStore: (provider) => {
            assertOrdinaryContext();
            assertContribution("secretStore");
            return stage(() =>
              requirePersistence().registerSecretStore(manifest.id, provider),
            );
          },
        },
        executions: {
          bind: (intent) => {
            assertPermission("executions.manage");
            const resultFlow =
              intent.mode === "resume"
                ? "detached"
                : (this.#options.executionResultFlow?.(
                    manifest.id,
                    intent.subject,
                  ) ?? "merge_to_parent");
            return requireExecutions().bind(
              manifest.id,
              intent,
              resultFlow,
            );
          },
          grant: async (executionId) => {
            assertPermission("executions.manage");
            await requireExecutions().snapshot(
              manifest.id,
              executionId,
            );
            return await requireExecutions().createParentGrant({
              parentExecutionId: executionId,
              granteePluginId: manifest.id,
            });
          },
        },
        tools: {
          register: (tool) => {
            assertPermission("tools.register");
            assertContribution("tool");
            return stage(() =>
              requireTools().register(
                manifest.id,
                {
                  ...tool,
                  execute: (input, execution) => {
                    const execute = () =>
                      trackOperation(
                      Promise.resolve().then(async () =>
                        tool.execute(input, {
                          ...execution,
                          signal: AbortSignal.any([
                            execution.signal,
                            controller.signal,
                          ]),
                        }),
                      ),
                      );
                    return execution.parentExecutionGrant
                      ? this.#parentExecutionGrantContext.run(
                          execution.parentExecutionGrant,
                          execute,
                        )
                      : execute();
                  },
                },
                {
                  workspaceAccess:
                    permissions.has("fs:sessionWorkspace"),
                },
              ),
            );
          },
          registerProvider: (provider) => {
            assertPermission("tools.provide");
            assertContribution("toolProvider");
            const open = provider.prepare ?? provider.open;
            if (typeof open !== "function") {
              throw new Error(
                `Invalid tool provider contribution ${provider.id}`,
              );
            }
            return stage(() =>
              requireTools().registerProvider(
                manifest.id,
                {
                  ...provider,
                  prepare: (scope) =>
                    trackOperation(
                      Promise.resolve().then(async () => {
                        const catalog = await open({
                          ...scope,
                          signal: AbortSignal.any([
                            scope.signal,
                            controller.signal,
                          ]),
                        });
                        const closer = catalog.close ?? catalog.dispose;
                        let closed = false;
                        return {
                          definitions: catalog.definitions,
                          execute: (toolId, input, execution) => {
                            const execute = () =>
                              trackOperation(
                                Promise.resolve().then(() =>
                                  catalog.execute(toolId, input, {
                                    ...execution,
                                    signal: AbortSignal.any([
                                      execution.signal,
                                      controller.signal,
                                    ]),
                                  }),
                                ),
                              );
                            return execution.parentExecutionGrant
                              ? this.#parentExecutionGrantContext.run(
                                  execution.parentExecutionGrant,
                                  execute,
                                )
                              : execute();
                          },
                          ...(typeof closer === "function"
                            ? {
                                close: () => {
                                  if (closed) {
                                    return;
                                  }
                                  closed = true;
                                  return trackOperation(
                                    Promise.resolve().then(() =>
                                      closer.call(catalog),
                                    ),
                                  );
                                },
                              }
                            : {}),
                        };
                      }),
                    ),
                },
                {
                  workspaceAccess: permissions.has("fs:sessionWorkspace"),
                },
              ),
            );
          },
          registerExecutionScope: ({
            runId,
            executionId,
            sessionId,
            personaId,
            allowedTools = ["*"],
          }) => {
            assertPermission("tools.invoke");
            const persona = personaId
              ? (() => {
                  assertPermission("personas.read");
                  const match = requirePersonas().get(personaId);
                  if (!match || match.archived) {
                    throw new Error(`Persona ${personaId} is unavailable`);
                  }
                  return match;
                })()
              : undefined;
            let workspaceRoot: string | undefined;
            if (permissions.has("workspace.manage")) {
              const workspace = requireWorkspaces().get(manifest.id, sessionId);
              if (!workspace) {
                throw new Error(
                  `Workspace ${sessionId} is unavailable to ${manifest.id}`,
                );
              }
              workspaceRoot = workspace.rootPath;
            }
            const registration = stage(() =>
              requireTools().registerRunPolicy(
                runId,
                manifest.id,
                allowedTools,
                {
                  executionId,
                  sessionId,
                  ...(workspaceRoot ? { workspaceRoot } : {}),
                  ...(persona ? { persona, personaId: persona.id } : {}),
                  ...(persona
                    ? { additionalAllowedTools: persona.allowedTools }
                    : {}),
                },
              ),
            );
            return {
              dispose: () => registration.dispose(),
              prepare: () =>
                trackOperation(
                  Promise.resolve().then(async () => {
                    if (executionId) {
                      const summary = await requireExecutions().summary(
                        manifest.id,
                        executionId,
                      );
                      if (summary.lifecycle.state !== "open") {
                        throw new Error(
                          `Execution ${executionId} is closed`,
                        );
                      }
                      requireTools().bindExecutionClassification(
                        runId,
                        manifest.id,
                        executionId,
                        summary.classification,
                      );
                    }
                    await requireTools().prepareScope(runId);
                  }),
                ),
            };
          },
          invoke: (toolId, input, invocationOptions) => {
            assertPermission("tools.invoke");
            const operation = this.#operationContext.getStore();
            if (operation && !operation.active) {
              throw new Error(
                `Command ${operation.commandId} context is no longer active`,
              );
            }
            const runId = invocationOptions?.runId;
            const refreshExecutionClassification = runId
              ? async () => {
                  const executionId =
                    requireTools().executionIdForRun(runId);
                  if (!executionId) {
                    return;
                  }
                  const summary = await requireExecutions().summary(
                    manifest.id,
                    executionId,
                  );
                  requireTools().bindExecutionClassification(
                    runId,
                    manifest.id,
                    executionId,
                    summary.classification,
                  );
                }
              : undefined;
            return requireTools().invoke(toolId, input, {
              callerPluginId: manifest.id,
              runId,
              ...(refreshExecutionClassification
                ? {
                    beforeAuthorization:
                      refreshExecutionClassification,
                    beforeCommit: refreshExecutionClassification,
                  }
                : {}),
              signal: AbortSignal.any([
                ...(invocationOptions?.signal
                  ? [invocationOptions.signal]
                  : []),
                ...(operation ? [operation.signal] : []),
                controller.signal,
              ]),
            });
          },
          listCatalog: () => {
            assertPermission("tools.invoke");
            return requireTools().listDefinitions(["*"]);
          },
        },
        models: {
          registerProvider: (provider) => {
            assertPermission("models.register");
            assertContribution("llmProvider");
            return stage(() =>
              requireModels().registerProvider(manifest.id, provider, {
                ownerSignal: controller.signal,
                trackOperation,
              }),
            );
          },
          complete: (request, signal) => {
            assertOrdinaryContext();
            assertPermission("models.complete");
            const operation = this.#operationContext.getStore();
            if (operation && !operation.active) {
              throw new Error(
                `Command ${operation.commandId} context is no longer active`,
              );
            }
            let completionRequest = { ...request, tools: [] };
            if (
              completionRequest.providerId === undefined &&
              completionRequest.modelId === undefined &&
              this.#options.personas
            ) {
              const personas = requirePersonas();
              const persona = completionRequest.personaId
                ? personas.get(completionRequest.personaId)
                : personas.getDefault();
              const target = requireModels().resolveAuxiliaryTarget(persona);
              if (target) {
                completionRequest = {
                  ...completionRequest,
                  providerId: target.providerId,
                  modelId: target.modelId,
                };
              }
            }
            return requireModels().complete(
              {
                ownerPluginId: manifest.id,
                feature: "plugin_completion",
              },
              completionRequest,
              signal
                ? AbortSignal.any([
                    signal,
                    ...(operation ? [operation.signal] : []),
                    controller.signal,
                  ])
                : operation
                  ? AbortSignal.any([operation.signal, controller.signal])
                  : controller.signal,
            );
          },
        },
        loops: {
          start: async (input) => {
            assertPermission("loops.start");
            const operation = this.#operationContext.getStore();
            if (operation && !operation.active) {
              throw new Error(
                `Command ${operation.commandId} context is no longer active`,
              );
            }
            return this.#operationContext.exit(() =>
              requireLoops().start(
                input,
                manifest.id,
                operation
                  ? AbortSignal.any([operation.signal, controller.signal])
                  : controller.signal,
                permissions.has("tools.invoke"),
              ),
            );
          },
          get: (runId) => {
            assertPermission("loops.start");
            return requireLoops().get(runId, manifest.id);
          },
          list: () => {
            assertPermission("loops.start");
            return requireLoops().list(manifest.id);
          },
          pause: (runId) => {
            assertPermission("loops.start");
            return requireLoops().pause(runId, manifest.id);
          },
          resume: (runId) => {
            assertPermission("loops.start");
            return requireLoops().resume(runId, manifest.id);
          },
          cancel: (runId) => {
            assertPermission("loops.start");
            return requireLoops().cancel(runId, manifest.id);
          },
          subscribe: (runId, handler) => {
            assertPermission("loops.start");
            return track(
              requireLoops().subscribeRun(runId, manifest.id, (event) =>
                trackOperation(Promise.resolve(handler(event))),
              ),
            );
          },
        },
        interactions: {
          requestHumanInput: (request, signal) => {
            assertPermission("interactions.request:human_input");
            const operation = this.#operationContext.getStore();
            if (
              operation?.pluginId !== manifest.id ||
              !commandIds.has(operation.commandId) ||
              !operation.active
            ) {
              throw new Error(
                `Plugin ${manifest.id} may request human input only while handling its own active command`,
              );
            }
            const wait = requireInteractions().requestHumanInput(
              manifest.id,
              request,
              signal
                ? AbortSignal.any([
                    signal,
                    operation.signal,
                    controller.signal,
                  ])
                : AbortSignal.any([operation.signal, controller.signal]),
            );
            return {
              interactionId: wait.interaction.id,
              response: wait.response,
            };
          },
        },
        cost: {
          summary: () => {
            assertContextActive();
            assertPermission("cost.read");
            if (!this.#options.costs) {
              throw new Error("Cost ledger is unavailable");
            }
            return this.#options.costs.summary();
          },
          subscribe: (handler) => {
            assertContextActive();
            assertPermission("cost.read");
            if (!this.#options.costs) {
              throw new Error("Cost ledger is unavailable");
            }
            return track(
              this.#options.costs.subscribe((summary) =>
                trackOperation(Promise.resolve(handler(summary))),
              ),
            );
          },
        },
        personas: {
          get: (personaId) => {
            assertPermission("personas.read");
            return requirePersonas().get(personaId);
          },
          list: (includeArchived) => {
            assertPermission("personas.read");
            return requirePersonas().list(includeArchived);
          },
          getDefault: () => {
            assertPermission("personas.read");
            return requirePersonas().getDefault();
          },
          setDefault: (personaId) => {
            assertPermission("personas.write");
            return requirePersonas().setDefault(personaId);
          },
          create: (candidate) => {
            assertPermission("personas.write");
            return requirePersonas().create(candidate);
          },
          update: (personaId, patch) => {
            assertPermission("personas.write");
            return requirePersonas().update(personaId, patch);
          },
          archive: (personaId) => {
            assertPermission("personas.write");
            return requirePersonas().archive(personaId);
          },
        },
        skills: {
          get: (skillId) => {
            assertPermission("personas.read");
            return requireSkills().get(skillId);
          },
          list: (includeArchived) => {
            assertPermission("personas.read");
            return requireSkills().list(includeArchived);
          },
          create: (candidate) => {
            assertPermission("personas.write");
            return requireSkills().create(candidate);
          },
          update: (skillId, patch) => {
            assertPermission("personas.write");
            return requireSkills().update(skillId, patch);
          },
          archive: (skillId) => {
            assertPermission("personas.write");
            return requireSkills().archive(skillId);
          },
        },
        workspace: {
          allocate: (sessionId) => {
            assertPermission("workspace.manage");
            return requireWorkspaces().allocate(manifest.id, sessionId);
          },
          get: (sessionId) => {
            assertPermission("workspace.manage");
            return requireWorkspaces().get(manifest.id, sessionId);
          },
          listFiles: (sessionId) => {
            assertPermission("workspace.manage");
            return requireWorkspaces().listFiles(manifest.id, sessionId);
          },
          readFile: (sessionId, relativePath) => {
            assertPermission("workspace.manage");
            return requireWorkspaces().readFile(
              manifest.id,
              sessionId,
              relativePath,
            );
          },
          importNativePaths: (sessionId, nativePaths, destDir) => {
            assertPermission("workspace.manage");
            return requireWorkspaces().importNativePaths(
              manifest.id,
              sessionId,
              nativePaths,
              destDir,
            );
          },
          release: (sessionId) => {
            assertPermission("workspace.manage");
            return requireWorkspaces().release(manifest.id, sessionId);
          },
        },
        prompts: {
          registerSlot: (slot) => {
            assertPermission("prompts.register");
            assertContribution("promptSlot");
            if (!slot.id.startsWith(`${manifest.id}.`)) {
              throw new Error(
                `Prompt slot ${slot.id} must use the ${manifest.id} namespace`,
              );
            }
            return stage(() => requirePrompts().registerSlot(slot));
          },
        },
        memory: {
          registerProvider: (provider) => {
            assertPermission("memory.provide");
            assertContribution("memoryProvider");
            return stage(() =>
              requireMemory().registerProvider(manifest.id, provider),
            );
          },
          write: (input) => {
            assertPermission("memory.write");
            return requireMemory().write(manifest.id, input);
          },
          retrieve: (query) => {
            assertPermission("memory.read");
            return requireMemory().retrieve(query);
          },
        },
        sandbox: {
          run: (input) => {
            assertPermission("sandbox.run");
            return trackOperation(requireSandbox().run(input));
          },
        },
        scanners: {
          register: (scanner) => {
            assertPermission("scanners.register");
            assertContribution("promptScanner");
            return stage(() =>
              requireScanners().register(manifest.id, {
                ...scanner,
                scan: (scanContext) =>
                  trackOperation(
                    Promise.resolve().then(() =>
                      scanner.scan({
                        ...scanContext,
                        signal: AbortSignal.any([
                          scanContext.signal,
                          controller.signal,
                        ]),
                      }),
                    ),
                  ),
              }),
            );
          },
        },
        graphs: {
          registerStep: (contribution) => {
            assertPermission("graphs.contribute");
            assertContribution("graphStep");
            return stage(() =>
              requireGraphContributions().registerStep(
                manifest.id,
                {
                  ...contribution,
                  execute: (config, graphContext) => {
                    const signal = AbortSignal.any([
                      graphContext.signal,
                      controller.signal,
                    ]);
                    return this.#operationContext.exit(() =>
                      trackOperation(
                        Promise.resolve().then(() =>
                          contribution.execute(config, {
                            ...graphContext,
                            signal,
                          }),
                        ),
                      ),
                    );
                  },
                },
              ),
            );
          },
          registerTrigger: (contribution) => {
            assertPermission("graphs.contribute");
            assertContribution("graphTrigger");
            return stage(() =>
              requireGraphContributions().registerTrigger(
                manifest.id,
                {
                  ...contribution,
                  subscribe: (config, trigger, graphSignal) => {
                    const signal = AbortSignal.any([
                      graphSignal,
                      controller.signal,
                    ]);
                    return this.#operationContext.exit(() =>
                      trackOperation(
                        Promise.resolve().then(() =>
                          contribution.subscribe(
                            config,
                            async (input) => {
                              signal.throwIfAborted();
                              await trigger(input);
                            },
                            signal,
                          ),
                        ),
                      ),
                    );
                  },
                },
              ),
            );
          },
          listSteps: () => {
            assertPermission("graphs.readContributions");
            return requireGraphContributions().listSteps();
          },
          listTriggers: () => {
            assertPermission("graphs.readContributions");
            return requireGraphContributions().listTriggers();
          },
        },
        scheduler: {
          schedule: (id, runAt, callback) => {
            assertPermission("scheduler.manage");
            return stage(() =>
              requireScheduler().schedule(manifest.id, id, runAt, (signal) =>
                this.#operationContext.exit(() =>
                  trackOperation(
                    Promise.resolve(
                      callback(
                        AbortSignal.any([signal, controller.signal]),
                      ),
                    ),
                  ),
                ),
              ),
            );
          },
          scheduleCron: (id, expression, callback) => {
            assertPermission("scheduler.manage");
            return stage(() =>
              requireScheduler().scheduleCron(
                manifest.id,
                id,
                expression,
                (signal) =>
                  this.#operationContext.exit(() =>
                    trackOperation(
                      Promise.resolve(
                        callback(
                          AbortSignal.any([signal, controller.signal]),
                        ),
                      ),
                    ),
                  ),
              ),
            );
          },
          cancel: (id) => {
            assertPermission("scheduler.manage");
            return requireScheduler().cancel(manifest.id, id);
          },
        },
        process: {
          spawn: (command, args, spawnOptions) => {
            assertOrdinaryContext();
            assertPermission("subprocess:mcp");
            const processes = requireProcesses();
            const operation = this.#operationContext.getStore();
            if (operation && !operation.active) {
              throw new Error(
                `Command ${operation.commandId} context is no longer active`,
              );
            }
            return trackOperation(
              Promise.resolve().then(() =>
                processes.spawn(manifest.id, command, args, {
                  ...(spawnOptions?.cwd !== undefined
                    ? { cwd: spawnOptions.cwd }
                    : {}),
                  ...(spawnOptions?.env !== undefined
                    ? { env: spawnOptions.env }
                    : {}),
                  ...(spawnOptions?.graceTimeoutMs !== undefined
                    ? { graceTimeoutMs: spawnOptions.graceTimeoutMs }
                    : {}),
                  signal: AbortSignal.any([
                    ...(spawnOptions?.signal ? [spawnOptions.signal] : []),
                    ...(operation ? [operation.signal] : []),
                    controller.signal,
                  ]),
                }),
              ),
            );
          },
        },
        http: {
          fetch: (input, init) => {
            assertOrdinaryContext();
            assertPermission("network:dynamic");
            const network = requireHttp();
            const operation = this.#operationContext.getStore();
            if (operation && !operation.active) {
              throw new Error(
                `Command ${operation.commandId} context is no longer active`,
              );
            }
            return trackOperation(
              Promise.resolve().then(() =>
                network.fetch(manifest.id, input, {
                  ...(init ?? {}),
                  signal: AbortSignal.any([
                    ...(init?.signal ? [init.signal] : []),
                    ...(input instanceof Request && input.signal
                      ? [input.signal]
                      : []),
                    ...(operation ? [operation.signal] : []),
                    controller.signal,
                  ]),
                }),
              ),
            );
          },
        },
        channels: {
          register: (adapter) => {
            assertPermission("channels.register");
            assertContribution("channel");
            return stage(() =>
              requireChannels().register(manifest.id, {
                ...adapter,
                ...(adapter.start
                  ? {
                      start: (startContext) =>
                        trackOperation(
                          Promise.resolve().then(() =>
                            adapter.start?.({
                              ...startContext,
                              signal: AbortSignal.any([
                                startContext.signal,
                                controller.signal,
                              ]),
                            }),
                          ),
                        ),
                    }
                  : {}),
                send: (request) =>
                  trackOperation(
                    Promise.resolve().then(() =>
                      adapter.send({
                        ...request,
                        signal: AbortSignal.any([
                          ...(request.signal ? [request.signal] : []),
                          controller.signal,
                        ]),
                      }),
                    ),
                  ),
              }),
            );
          },
          send: (request) => {
            assertPermission("channels.send");
            const operation = this.#operationContext.getStore();
            return trackOperation(
              requireChannels().send(manifest.id, {
                ...request,
                signal: AbortSignal.any([
                  ...(request.signal ? [request.signal] : []),
                  ...(operation ? [operation.signal] : []),
                  controller.signal,
                ]),
              }),
            );
          },
        },
        webSockets: {
          connect: (url, connectOptions) => {
            assertPermission("network:websocket");
            const operation = this.#operationContext.getStore();
            return trackOperation(
              requireWebSockets().connect(manifest.id, url, {
                ...(connectOptions ?? {}),
                signal: AbortSignal.any([
                  ...(connectOptions?.signal ? [connectOptions.signal] : []),
                  ...(operation ? [operation.signal] : []),
                  controller.signal,
                ]),
              }),
            );
          },
        },
        tls: {
          connect: (connectOptions) => {
            assertPermission("network:tls");
            const operation = this.#operationContext.getStore();
            return trackOperation(
              requireTls().connect(manifest.id, {
                ...connectOptions,
                signal: AbortSignal.any([
                  ...(connectOptions?.signal ? [connectOptions.signal] : []),
                  ...(operation ? [operation.signal] : []),
                  controller.signal,
                ]),
              }),
            );
          },
        },
        oauth: {
          connect: (request, signal, accountId) => {
            assertPermission("oauth.connect");
            const operation = this.#operationContext.getStore();
            return trackOperation(
              requireOauth().connect(
                manifest.id,
                request,
                AbortSignal.any([
                  ...(signal ? [signal] : []),
                  ...(operation ? [operation.signal] : []),
                  controller.signal,
                ]),
                accountId,
              ),
            );
          },
          snapshot: (accountId) => {
            assertPermission("oauth.connect");
            return requireOauth().snapshot(manifest.id, accountId);
          },
          accessToken: (signal, accountId) => {
            assertPermission("oauth.connect");
            const operation = this.#operationContext.getStore();
            return trackOperation(
              requireOauth().accessToken(
                manifest.id,
                AbortSignal.any([
                  ...(signal ? [signal] : []),
                  ...(operation ? [operation.signal] : []),
                  controller.signal,
                ]),
                accountId,
              ),
            );
          },
          disconnect: (accountId) => {
            assertPermission("oauth.connect");
            return trackOperation(
              requireOauth().disconnect(manifest.id, accountId),
            );
          },
        },
        runtime: {
          spawn: (task) => {
            assertOrdinaryContext();
            assertPermission("runtime.background");
            assertContextActive();
            const taskController = new AbortController();
            const signal = AbortSignal.any([
              taskController.signal,
              controller.signal,
            ]);
            const operation = this.#operationContext.exit(() =>
              Promise.resolve().then(() => task(signal)),
            );
            void trackOperation(operation).catch((error: unknown) => {
              if (!signal.aborted) {
                console.error(
                  `[kernel] background task from ${manifest.id} failed`,
                  error,
                );
              }
            });
            return track({
              dispose: () => {
                taskController.abort(
                  new Error(`Background task from ${manifest.id} was cancelled`),
                );
              },
            });
          },
        },
        a2a: {
          snapshot: () => {
            const service = this.#options.a2a;
            if (!service) {
              return {
                enabled: false,
                listening: false,
                port: 8_733,
              };
            }
            return service.snapshot();
          },
        },
        window: {
          show: () => {
            assertContextActive();
            assertOrdinaryContext();
            assertPermission("window.show");
            if (!this.#options.showWindow) {
              throw new Error("Window service is unavailable");
            }
            this.#options.showWindow();
          },
        },
        notify: (request) => {
          assertContextActive();
          assertOrdinaryContext();
          assertPermission("notifications:send");
          if (!this.#options.notifications) {
            throw new Error("Notification service is unavailable");
          }
          void this.#options.notifications
            .notify(manifest.id, request)
            .catch((error: unknown) =>
              console.error(`[kernel] notification from ${manifest.id} failed`, error),
            );
        },
        bus: {
          handle: (command, handler) => {
            assertOrdinaryContext();
            return stage(() =>
              this.bus.handle(manifest.id, commandIds, command, (input, signal, envelope) => {
                const operationSignal = AbortSignal.any([
                  signal,
                  controller.signal,
                ]);
                const operation = {
                  pluginId: manifest.id,
                  commandId: command.id,
                  signal: operationSignal,
                  active: true,
                };
                const handle = () =>
                  this.#operationContext.run(operation, async () => {
                    const expire = (): void => {
                      operation.active = false;
                    };
                    operationSignal.addEventListener("abort", expire, {
                      once: true,
                    });
                    if (operationSignal.aborted) {
                      expire();
                    }
                    try {
                      return await handler(input, operationSignal, envelope);
                    } finally {
                      expire();
                      operationSignal.removeEventListener("abort", expire);
                    }
                  });
                const pending = envelope.parentExecutionGrant
                  ? this.#parentExecutionGrantContext.run(
                      envelope.parentExecutionGrant,
                      handle,
                    )
                  : handle();
                return trackOperation(pending);
              }),
            );
          },
          invoke: (command, input, invocationOptions) => {
            assertOrdinaryContext();
            if (controller.signal.aborted) {
              throw new Error(`Plugin ${manifest.id} context is no longer active`);
            }
            const operation = this.#operationContext.getStore();
            return this.bus.invoke(command, input, {
              source: { kind: "plugin", id: manifest.id },
              parentExecutionGrant:
                this.#parentExecutionGrantContext.getStore(),
              signal: invocationOptions?.signal
                ? AbortSignal.any([
                    invocationOptions.signal,
                    ...(operation ? [operation.signal] : []),
                    controller.signal,
                  ])
                : operation
                  ? AbortSignal.any([operation.signal, controller.signal])
                  : controller.signal,
            });
          },
          provides: (command: CommandDefinition) => {
            assertOrdinaryContext();
            return !controller.signal.aborted && this.bus.provides(command);
          },
          emit: (event, payload) => {
            assertOrdinaryContext();
            if (
              !activationCommitted ||
              (controller.signal.aborted && !this.#active.has(manifest.id))
            ) {
              throw new Error(
                `Plugin ${manifest.id} emitted ${event.id} outside its active lifecycle`,
              );
            }
            return this.bus.emit(manifest.id, eventIds, event, payload);
          },
          on: (event, handler) => {
            assertOrdinaryContext();
            return stage(() => this.bus.on(manifest.id, event, handler));
          },
        },
      };

      context = {
        pluginId: services.pluginId,
        signal: services.signal,
        bus: services.bus,
        config: services.config,
        store: services.store,
        secrets: services.secrets,
        tools: services.tools,
        models: services.models,
        loops: services.loops,
        interactions: services.interactions,
        prompts: services.prompts,
        logger: services.logger,
        host: services.host,
        capability: <K extends keyof PluginCapabilities>(id: `borg.${K}`, range: string) => {
          assertContextActive();
          const key = id.slice(5) as K;
          if (!id.startsWith("borg.") || !Object.hasOwn(capabilityPermissions, key)) {
            throw new CapabilityError(id, "unavailable", "unknown service");
          }
          const required = capabilityPermissions[key];
          if (key === "persistence") {
            if (!contributionKinds.has("configStore") && !contributionKinds.has("secretStore")) {
              throw new CapabilityError(id, "permission", "requires a storage contribution");
            }
          } else if (!required.some((permission) => permissions.has(permission))) {
            throw new CapabilityError(id, "permission", `requires ${required.join(" or ")}`);
          }
          checkCapabilityVersion(id, range);
          return services[key];
        },
      };

      const activationDisposable = await definition.activate(context);
      if (activationDisposable) {
        track(activationDisposable);
      }

      for (const registration of stagedRegistrations) {
        registration.commit();
      }
      activationCommitted = true;

      this.#active.set(manifest.id, {
        manifest,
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
      this.#options.http?.abortOwned(manifest.id);
      this.#options.scanners?.removePlugin(manifest.id);
      this.#options.channels?.removePlugin(manifest.id);
      this.#options.webSockets?.abortOwned(manifest.id);
      this.#options.tls?.abortOwned(manifest.id);
      this.#options.oauth?.abortOwned(manifest.id);
      await this.#options.processes?.abortOwned(manifest.id);
      await this.#disposeAll(disposables);
      this.bus.removePlugin(manifest.id);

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
    }
  }

  async activateAll(sources: readonly PluginSource[]): Promise<readonly PluginRecord[]> {
    this.#disabled = new Set(await this.#readDisabledIds());
    const records: PluginRecord[] = [];
    for (const source of sources) {
      const parsed = pluginManifestSchema.safeParse(source.manifest);
      if (parsed.success) {
        this.#sources.set(parsed.data.id, source);
        if (
          this.#disabled.has(parsed.data.id) &&
          !this.#locks.has(parsed.data.id)
        ) {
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
    const source = this.#sources.get(pluginId);
    const record = this.#records.get(pluginId);
    if (!source && !record) {
      throw new Error(`Unknown plugin ${pluginId}`);
    }
    const lockReason = this.#locks.get(pluginId);
    if (lockReason !== undefined) {
      throw new Error(`Plugin ${pluginId} is locked: ${lockReason}`);
    }

    const nextDisabled = new Set(this.#disabled);
    if (enabled) {
      nextDisabled.delete(pluginId);
    } else {
      nextDisabled.add(pluginId);
    }
    await this.#writeDisabledIds(nextDisabled);
    this.#disabled = nextDisabled;

    if (enabled) {
      if (!this.#active.has(pluginId)) {
        if (!source) {
          throw new Error(`Plugin ${pluginId} has no stored source`);
        }
        await this.activate(source);
      }
    } else if (this.#active.has(pluginId)) {
      await this.deactivate(pluginId);
    } else {
      this.#records.set(pluginId, {
        id: pluginId,
        version: record?.version ?? this.#sourceVersion(pluginId),
        status: "disabled",
      });
      this.#publishLifecycle();
    }

    return this.#toCatalogEntry(pluginId);
  }

  async deactivate(pluginId: string): Promise<void> {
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
    this.#options.channels?.removePlugin(pluginId);
    this.#options.graphContributions?.removePlugin(pluginId);
    this.#options.scheduler?.cancelOwned(pluginId);
    this.#options.http?.abortOwned(pluginId);
    this.#options.webSockets?.abortOwned(pluginId);
    this.#options.tls?.abortOwned(pluginId);
    this.#options.oauth?.abortOwned(pluginId);
    if (this.#options.processes) {
      try {
        await withTimeout(
          async () => this.#options.processes?.abortOwned(pluginId),
          Math.max(1, shutdownDeadline - Date.now()),
          `Plugin ${pluginId} process cancellation`,
        );
      } catch (error) {
        deactivationError = error;
        console.error(`[kernel] plugin ${pluginId} processes did not stop`, error);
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
        status: "disabled",
      });
      this.#publishLifecycle();
    }

    if (deactivationError !== undefined) {
      throw deactivationError;
    }
  }

  async deactivateAll(): Promise<void> {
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

  async #readDisabledIds(): Promise<readonly string[]> {
    const config = this.#options.config;
    if (!config) {
      return [];
    }
    try {
      const document = await config.get(PLUGIN_ENABLEMENT_NAMESPACE);
      return pluginEnablementSchema.parse(document).disabled;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message ===
          `Config schema for ${PLUGIN_ENABLEMENT_NAMESPACE} is unavailable`
      ) {
        return [];
      }
      throw error;
    }
  }

  async #writeDisabledIds(disabled: ReadonlySet<string>): Promise<void> {
    const config = this.#options.config;
    if (!config) {
      return;
    }
    await config.update(PLUGIN_ENABLEMENT_NAMESPACE, {
      disabled: [...disabled],
    });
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
    const entry = {
      id: pluginId,
      version: record?.version ?? this.#sourceVersion(pluginId),
      status: record?.status ?? "discovered",
      enabled: !this.#disabled.has(pluginId),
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
