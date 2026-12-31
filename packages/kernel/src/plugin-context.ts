import type { AsyncLocalStorage } from "node:async_hooks";
import type { CommandDefinition, ParentExecutionGrant } from "@borg-agent/contracts";
import {
  CapabilityError,
  checkCapabilityVersion,
  type BorgPluginManifest,
  type PluginContext,
  type PluginLogger,
} from "@borg-agent/plugin-sdk";
import type { PluginCapabilities } from "@borg-agent/plugin-sdk/capabilities";
import type { CommandEventBus } from "./command-event-bus";
import type { CapabilityScope, HostCapabilities } from "./host-services";
import type { PersistenceRegistry } from "./persistence";
import type { PluginManagerOptions } from "./plugin-manager";

export interface PluginOperation {
  readonly pluginId: string;
  readonly commandId: string;
  readonly signal: AbortSignal;
  active: boolean;
}

/** A single activation's effective grants, resources and lifecycle hooks.
 * The manager alone publishes registrations, commits or rolls back the lifetime.
 */
interface PluginContextBinding extends Pick<CapabilityScope, "stage" | "track" | "trackOperation" | "signal"> {
  readonly manifest: BorgPluginManifest;
  readonly permissions: ReadonlySet<string>;
  readonly isolated: boolean;
  readonly bootstrapConfigStore: boolean;
  readonly dependencies: PluginManagerOptions;
  readonly bus: CommandEventBus;
  readonly hostVersion: string;
  readonly operationContext: AsyncLocalStorage<PluginOperation>;
  readonly parentExecutionGrantContext: AsyncLocalStorage<ParentExecutionGrant>;
  isActive(): boolean;
}

type Services = Omit<PluginContext, "capability"> &
  Omit<PluginCapabilities, keyof HostCapabilities> & HostCapabilities;

const capabilityPermissions: Record<keyof PluginCapabilities, readonly string[]> = {
  loopStrategies: ["loops.strategy"],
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

function createConsoleLogger(pluginId: string): PluginLogger {
  const prefix = `[plugin:${pluginId}]`;
  return {
    debug: (message, metadata) => console.debug(prefix, message, metadata ?? {}),
    info: (message, metadata) => console.info(prefix, message, metadata ?? {}),
    warn: (message, metadata) => console.warn(prefix, message, metadata ?? {}),
    error: (message, metadata) => console.error(prefix, message, metadata ?? {}),
  };
}

function createScope(binding: PluginContextBinding) {
  const { manifest, permissions, dependencies, isolated, bootstrapConfigStore, signal: pluginSignal } = binding;
  const commandIds = new Set(manifest.contributes.commands ?? []);
  const eventIds = new Set(manifest.contributes.events ?? []);
  const contributionKinds = new Set(manifest.contributes.kinds ?? []);
  const assertContextActive = (): void => {
    if (pluginSignal.aborted) {
      throw new Error(`Plugin ${manifest.id} context is no longer active`);
    }
  };
  const assertOrdinaryContext = (): void => {
    if (bootstrapConfigStore) {
      throw new Error(
        `Bootstrap config store ${manifest.id} cannot use ordinary host services`,
      );
    }
  };
  const assertPermission = (permission: string): void => {
    if (!permissions.has(permission)) {
      const reason = isolated ? "was not granted" : "did not declare";
      throw new Error(`Plugin ${manifest.id} ${reason} permission ${permission}`);
    }
  };
  const assertContribution = (kind: string): void => {
    if (!contributionKinds.has(kind)) {
      throw new Error(`Plugin ${manifest.id} did not declare contribution ${kind}`);
    }
  };
  const requireService = <T>(service: T | undefined, name: string): T => {
    assertContextActive();
    assertOrdinaryContext();
    if (!service) throw new Error(`${name} is unavailable`);
    return service;
  };
  const requireConfig = () => requireService(dependencies.config, "Config facade");
  const requireStore = () => requireService(dependencies.store, "Store facade");
  const requireSecrets = () => requireService(dependencies.secrets, "Secrets facade");
  const requireSkills = () => requireService(dependencies.skills, "Skill service");
  const requireWorkspaces = () => requireService(dependencies.workspaces, "Workspace service");
  const requirePrompts = () => requireService(dependencies.prompts, "Prompt assembler");
  const requireMemory = () => requireService(dependencies.memory, "Memory facade");
  const requireTools = () => requireService(dependencies.tools, "Tool service");
  const requireModels = () => requireService(dependencies.models, "Model gateway");
  const requireExecutions = () => requireService(dependencies.executions, "Execution security service");
  const requireLoops = () => requireService(dependencies.loops, "Loop manager");
  const requireInteractions = () => requireService(dependencies.interactions, "Interaction service");
  const requireScanners = () => requireService(dependencies.scanners, "Prompt scanner registry");
  // The config store needs the registry before ordinary services are available.
  const requirePersistence = (): PersistenceRegistry => {
    assertContextActive();
    if (!dependencies.persistence) {
      throw new Error("Persistence registry is unavailable");
    }
    return dependencies.persistence;
  };

  return {
    ...binding,
    pluginSignal,
    commandIds,
    eventIds,
    contributionKinds,
    assertContextActive,
    assertOrdinaryContext,
    assertPermission,
    assertContribution,
    requireConfig,
    requireStore,
    requireSecrets,
    requireSkills,
    requireWorkspaces,
    requirePrompts,
    requireMemory,
    requireTools,
    requireModels,
    requireExecutions,
    requireLoops,
    requireInteractions,
    requireScanners,
    requirePersistence,
  };
}

type Scope = ReturnType<typeof createScope>;

function bindStorage(scope: Scope): Pick<Services, "config" | "store" | "secrets" | "persistence"> {
  const {
    assertOrdinaryContext,
    assertPermission,
    assertContribution,
    requireConfig,
    requireStore,
    requireSecrets,
    requirePersistence,
    manifest,
    stage,
  } = scope;
  return {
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
      list: (prefix, page) => requireStore().list(manifest.id, prefix, page),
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
  };
}

function bindExecutions(scope: Scope): Pick<Services, "executions"> {
  const {
    assertPermission,
    requireExecutions,
    manifest,
    dependencies,
  } = scope;
  return {
    executions: {
      bind: (intent) => {
        assertPermission("executions.manage");
        const resultFlow =
          intent.mode === "resume"
            ? "detached"
            : (dependencies.executionResultFlow?.(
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
  };
}

function bindTools(scope: Scope): Pick<Services, "tools"> {
  const {
    assertContextActive,
    assertOrdinaryContext,
    assertPermission,
    assertContribution,
    requireWorkspaces,
    requireTools,
    requireExecutions,
    manifest,
    permissions,
    dependencies,
    operationContext,
    parentExecutionGrantContext,
    pluginSignal,
    stage,
    trackOperation,
  } = scope;
  return {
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
                        pluginSignal,
                      ]),
                    }),
                  ),
                  );
                return execution.parentExecutionGrant
                  ? parentExecutionGrantContext.run(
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
                        pluginSignal,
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
                                  pluginSignal,
                                ]),
                              }),
                            ),
                          );
                        return execution.parentExecutionGrant
                          ? parentExecutionGrantContext.run(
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
              assertContextActive();
              assertOrdinaryContext();
              const match = dependencies.profiles?.get(personaId);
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
        const operation = operationContext.getStore();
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
            pluginSignal,
          ]),
        });
      },
      listCatalog: () => {
        assertPermission("tools.invoke");
        return requireTools().listDefinitions(["*"]);
      },
    },
  };
}

function bindModels(scope: Scope): Pick<Services, "models"> {
  const {
    assertOrdinaryContext,
    assertPermission,
    assertContribution,
    requireModels,
    manifest,
    dependencies,
    operationContext,
    pluginSignal,
    stage,
    trackOperation,
  } = scope;
  return {
    models: {
      registerProvider: (provider) => {
        assertPermission("models.register");
        assertContribution("llmProvider");
        return stage(() =>
          requireModels().registerProvider(manifest.id, provider, {
            ownerSignal: pluginSignal,
            trackOperation,
          }),
        );
      },
      complete: (request, signal) => {
        assertOrdinaryContext();
        assertPermission("models.complete");
        const operation = operationContext.getStore();
        if (operation && !operation.active) {
          throw new Error(
            `Command ${operation.commandId} context is no longer active`,
          );
        }
        let completionRequest = { ...request, tools: [] };
        if (
          completionRequest.providerId === undefined &&
          completionRequest.modelId === undefined &&
          dependencies.profiles
        ) {
          const personas = dependencies.profiles;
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
                pluginSignal,
              ])
            : operation
              ? AbortSignal.any([operation.signal, pluginSignal])
              : pluginSignal,
        );
      },
    },
  };
}

function bindLoops(scope: Scope): Pick<Services, "loopStrategies" | "loops" | "interactions"> {
  const {
    commandIds,
    assertPermission,
    assertContribution,
    requireLoops,
    requireInteractions,
    manifest,
    permissions,
    operationContext,
    pluginSignal,
    stage,
    track,
    trackOperation,
  } = scope;
  return {
    loopStrategies: {
      register: (strategy) => {
        assertPermission("loops.strategy");
        assertContribution("loopStrategy");
        return stage(() => requireLoops().registerStrategy(manifest.id, strategy));
      },
    },
    loops: {
      start: async (input) => {
        assertPermission("loops.start");
        const operation = operationContext.getStore();
        if (operation && !operation.active) {
          throw new Error(
            `Command ${operation.commandId} context is no longer active`,
          );
        }
        return operationContext.exit(() =>
          requireLoops().start(
            input,
            manifest.id,
            operation
              ? AbortSignal.any([operation.signal, pluginSignal])
              : pluginSignal,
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
        const operation = operationContext.getStore();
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
                pluginSignal,
              ])
            : AbortSignal.any([operation.signal, pluginSignal]),
        );
        return {
          interactionId: wait.interaction.id,
          response: wait.response,
        };
      },
    },
  };
}

function bindSkills(scope: Scope): Pick<Services, "skills"> {
  const {
    assertPermission,
    requireSkills,
  } = scope;
  return {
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
  };
}

function bindWorkspace(scope: Scope): Pick<Services, "workspace"> {
  const {
    assertPermission,
    requireWorkspaces,
    manifest,
  } = scope;
  return {
    workspace: {
      unload: (sessionId) => {
        assertPermission("workspace.manage");
        requireWorkspaces().unload(manifest.id, sessionId);
      },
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
      release: async (sessionId) => {
        assertPermission("workspace.manage");
        await requireWorkspaces().release(manifest.id, sessionId);
        scope.dependencies.loops?.forgetSession(manifest.id, sessionId);
      },
    },
  };
}

function bindPrompts(scope: Scope): Pick<Services, "prompts"> {
  const {
    assertPermission,
    assertContribution,
    requirePrompts,
    manifest,
    stage,
  } = scope;
  return {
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
  };
}

function bindMemory(scope: Scope): Pick<Services, "memory"> {
  const {
    assertPermission,
    assertContribution,
    requireMemory,
    manifest,
    stage,
  } = scope;
  return {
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
  };
}

function bindScanners(scope: Scope): Pick<Services, "scanners"> {
  const {
    assertPermission,
    assertContribution,
    requireScanners,
    manifest,
    pluginSignal,
    stage,
    trackOperation,
  } = scope;
  return {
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
                      pluginSignal,
                    ]),
                  }),
                ),
              ),
          }),
        );
      },
    },
  };
}

function bindRuntime(scope: Scope): Pick<Services, "runtime" | "window" | "notify"> {
  const {
    assertContextActive,
    assertOrdinaryContext,
    assertPermission,
    manifest,
    dependencies,
    operationContext,
    pluginSignal,
    track,
    trackOperation,
  } = scope;
  return {
    runtime: {
      spawn: (task) => {
        assertOrdinaryContext();
        assertPermission("runtime.background");
        assertContextActive();
        const taskController = new AbortController();
        const signal = AbortSignal.any([
          taskController.signal,
          pluginSignal,
        ]);
        const operation = operationContext.exit(() =>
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
    window: {
      show: () => {
        assertContextActive();
        assertOrdinaryContext();
        assertPermission("window.show");
        if (!dependencies.showWindow) {
          throw new Error("Window service is unavailable");
        }
        dependencies.showWindow();
      },
    },
    notify: (request) => {
      assertContextActive();
      assertOrdinaryContext();
      assertPermission("notifications:send");
      if (!dependencies.notifications) {
        throw new Error("Notification service is unavailable");
      }
      void dependencies.notifications
        .notify(manifest.id, request)
        .catch((error: unknown) =>
          console.error(`[kernel] notification from ${manifest.id} failed`, error),
        );
    },
  };
}

function bindBus(scope: Scope): Pick<Services, "bus"> {
  const {
    commandIds,
    eventIds,
    assertOrdinaryContext,
    manifest,
    bus,
    operationContext,
    parentExecutionGrantContext,
    pluginSignal,
    stage,
    trackOperation,
    isActive,
  } = scope;
  return {
    bus: {
      handle: (command, handler) => {
        assertOrdinaryContext();
        return stage(() =>
          bus.handle(manifest.id, commandIds, command, (input, signal, envelope) => {
            const operationSignal = AbortSignal.any([
              signal,
              pluginSignal,
            ]);
            const operation = {
              pluginId: manifest.id,
              commandId: command.id,
              signal: operationSignal,
              active: true,
            };
            const handle = () =>
              operationContext.run(operation, async () => {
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
              ? parentExecutionGrantContext.run(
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
        if (pluginSignal.aborted) {
          throw new Error(`Plugin ${manifest.id} context is no longer active`);
        }
        const operation = operationContext.getStore();
        return bus.invoke(command, input, {
          source: { kind: "plugin", id: manifest.id },
          parentExecutionGrant:
            parentExecutionGrantContext.getStore(),
          signal: invocationOptions?.signal
            ? AbortSignal.any([
                invocationOptions.signal,
                ...(operation ? [operation.signal] : []),
                pluginSignal,
              ])
            : operation
              ? AbortSignal.any([operation.signal, pluginSignal])
              : pluginSignal,
        });
      },
      provides: (command: CommandDefinition) => {
        assertOrdinaryContext();
        return !pluginSignal.aborted && bus.provides(command);
      },
      emit: (event, payload) => {
        assertOrdinaryContext();
        if (!isActive()) {
          throw new Error(
            `Plugin ${manifest.id} emitted ${event.id} outside its active lifecycle`,
          );
        }
        return bus.emit(manifest.id, eventIds, event, payload);
      },
      on: (event, handler) => {
        assertOrdinaryContext();
        return stage(() => bus.on(manifest.id, event, handler));
      },
    },
  };
}

export function bindPluginContext(binding: PluginContextBinding): PluginContext {
  const scope = createScope(binding);
  const {
    contributionKinds,
    assertContextActive,
    assertOrdinaryContext,
    assertPermission,
    assertContribution,
    manifest,
    permissions,
    dependencies,
    hostVersion,
    operationContext,
    pluginSignal,
    stage,
    track,
    trackOperation,
  } = scope;
  const services: Services = {
    ...dependencies.capabilities?.bind({
      pluginId: manifest.id,
      signal: pluginSignal,
      assertPermission: (permission) => {
        assertContextActive();
        assertOrdinaryContext();
        assertPermission(permission);
      },
      assertContribution,
      stage,
      track,
      trackOperation,
      currentCommand: () => operationContext.getStore(),
      outsideCommand: (operation) => operationContext.exit(operation),
    }),
    pluginId: manifest.id,
    signal: pluginSignal,
    host: {
      version: hostVersion,
      platform: process.platform,
    },
    dataDir:
      permissions.has("fs:pluginData")
        ? (dependencies.getPluginDataDirectory?.(manifest.id) ?? "")
        : "",
    logger: createConsoleLogger(manifest.id),
    ...bindStorage(scope),
    ...bindExecutions(scope),
    ...bindTools(scope),
    ...bindModels(scope),
    ...bindLoops(scope),
    ...bindSkills(scope),
    ...bindWorkspace(scope),
    ...bindPrompts(scope),
    ...bindMemory(scope),
    ...bindScanners(scope),
    ...bindRuntime(scope),
    ...bindBus(scope),
  };

  return {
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
      const service = services[key];
      if (service === undefined) {
        throw new CapabilityError(id, "unavailable", "host did not install this service");
      }
      return service as PluginCapabilities[K];
    },
  };
}
