import type { HostServiceContext, HostModules, AgentProfiles } from "./host-services";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { pluginManifestSchema, type Disposable } from "@borg-agent/plugin-sdk";
import { ClassificationService } from "./classification-service";
import { CommandEventBus } from "./command-event-bus";
import {
  distributionLabel,
  readDistribution,
  type Distribution,
} from "./distribution";
import { satisfiesBorgEngine } from "./engine-range";
import { ExecutionSecurityService } from "./execution-security";
import { InteractionService } from "./interaction-service";
import { LoopManager } from "./loop-manager";
import { MemoryFacade } from "./memory-facade";
import { DurableModelCallJournal, ModelGateway, type ModelGatewayOptions } from "./model-gateway";
import {
  NotificationService,
  type OsNotificationHandler,
} from "./notification-service";
import {
  ConfigFacade,
  PersistenceRegistry,
  SecretFacade,
  StoreFacade,
} from "./persistence";
import {
  PLUGIN_ENABLEMENT_NAMESPACE,
  pluginEnablementSchema,
} from "./plugin-enablement";
import { PluginManager, type PluginSource } from "./plugin-manager";
import { PromptAssembler } from "./prompt-assembler";
import { ScannerRegistry } from "./scanner-registry";
import { SkillService } from "./skill-service";
import { ToolService } from "./tool-service";
import { TrustAuthorizer } from "./trust-authorizer";
import { WorkspaceService } from "./workspace-service";

/** The kernel release; kept equal to packages/kernel/package.json by test/kernel-version.test.ts. */
export const KERNEL_VERSION = "0.1.0";
/** The version plugin `engines.borg` ranges are checked against. */
export const KERNEL_API_VERSION = "0.2.0";

export interface KernelHost {
  /** Root for kernel-owned files: `<dataDirectory>/workspaces/sessions` and `<dataDirectory>/plugins/<pluginId>`. */
  readonly dataDirectory: string;
  /** OS-level notification sink. Omit to keep notifications in-process only. */
  readonly showOsNotification?: OsNotificationHandler;
  /** Opens a URL in the system browser (OAuth). */
  readonly openExternal?: (url: string) => Promise<void>;
  /** Brings the host UI forward for plugins holding `window.show`. */
  readonly showWindow?: () => void;
  /** Receives non-fatal kernel errors. Defaults to console.error. */
  readonly logError?: (message: string, error: unknown) => void;
}

export interface CreateKernelOptions {
  readonly modelLimits?: Omit<ModelGatewayOptions, "fallbackPreferences">;
  readonly plugins: readonly PluginSource[];
  /** When set, only these plugins activate. Order follows `plugins`. */
  readonly distribution?: Distribution;
  readonly host: KernelHost;
  readonly modules?: (context: HostServiceContext) => HostModules;
  /** Returns the plugin id of the secret store to activate. Runs after the config store is active. */
  readonly resolveSecretStore: (config: ConfigFacade) => Promise<string>;
}

export interface Kernel {
  readonly version: string;
  readonly bus: CommandEventBus;
  readonly plugins: PluginManager;
  readonly config: ConfigFacade;
  readonly secrets: SecretFacade;
  readonly notifications: NotificationService;
  readonly interactions: InteractionService;
  readonly loops: LoopManager;
  readonly profiles: AgentProfiles | undefined;
  readonly skills: SkillService;
  readonly models: ModelGateway;
  readonly workspaces: WorkspaceService;
  /**
   * Activates the config store, secret store, then every other plugin. Throws on bootstrap failure; services stay usable.
   * A kernel starts at most once: calling start() again, or after stop(), throws.
   */
  start(): Promise<void>;
  /**
   * Deactivates plugins and shuts every service down. Allowed in any state, including while starting.
   * Every teardown step runs even if an earlier one fails; failures are reported together as an AggregateError.
   * Idempotent: later calls resolve without running teardown again.
   */
  stop(): Promise<void>;
}

type KernelState =
  | "idle"
  | "starting"
  | "started"
  | "failed"
  | "stopping"
  | "stopped";

function startRejection(state: Exclude<KernelState, "idle">): string {
  switch (state) {
    case "starting":
      return "Kernel is already starting";
    case "started":
      return "Kernel is already started";
    case "failed":
      return "Kernel start already failed; create a new kernel to retry";
    case "stopping":
    case "stopped":
      return "Kernel has been stopped; create a new kernel to start again";
  }
}

function manifestOf(source: PluginSource) {
  return pluginManifestSchema.parse(source.manifest);
}

function contributes(source: PluginSource, kind: string): boolean {
  return manifestOf(source).contributes.kinds?.includes(kind) ?? false;
}

function sourceManifestId(source: PluginSource): string | undefined {
  const manifest = source.manifest;
  if (typeof manifest !== "object" || manifest === null || !("id" in manifest)) {
    return undefined;
  }
  const { id } = manifest;
  return typeof id === "string" ? id : undefined;
}

function distributionRunProblems(
  distribution: Distribution,
  sources: readonly PluginSource[],
): readonly string[] {
  const problems: string[] = [];
  if (!satisfiesBorgEngine(distribution.kernel, KERNEL_API_VERSION)) {
    problems.push(
      `kernel range ${distribution.kernel} is not satisfied by kernel API version ${KERNEL_API_VERSION}`,
    );
  }

  const declared = new Map(distribution.plugins.map(({ id, enabled }) => [id, enabled]));
  const counts = new Map<string, number>();
  for (const source of sources) {
    const id = sourceManifestId(source);
    if (id === undefined || !declared.has(id)) {
      continue;
    }
    if (!declared.get(id) &&
        pluginManifestSchema.safeParse(source.manifest).data?.contributes.kinds?.includes("configStore")) {
      problems.push(`configStore plugin ${id} cannot declare enabled: false`);
    }
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const id of declared.keys()) {
    const count = counts.get(id) ?? 0;
    if (count === 0) {
      problems.push(`missing plugin source ${id}`);
    } else if (count > 1) {
      problems.push(`duplicate plugin source ${id}`);
    }
  }
  return problems;
}

/**
 * Re-validates the distribution with the same checks as `defineDistribution`,
 * because `Distribution` is structural and can be built by hand.
 */
function resolveDistribution(
  options: CreateKernelOptions,
): Distribution | undefined {
  const candidate: unknown = options.distribution;
  if (candidate === undefined) {
    return undefined;
  }
  const problems: string[] = [];
  const distribution = readDistribution(candidate, problems);
  if (distribution) {
    problems.push(...distributionRunProblems(distribution, options.plugins));
  }
  if (problems.length > 0) {
    const version =
      typeof candidate === "object" &&
      candidate !== null &&
      "version" in candidate &&
      typeof candidate.version === "string"
        ? candidate.version
        : "(unknown)";
    throw new Error(
      `Distribution ${distributionLabel(candidate)}@${version} cannot run on this kernel:\n${problems
        .map((problem) => `- ${problem}`)
        .join("\n")}`,
    );
  }
  return distribution;
}

function pluginsForDistribution(
  distribution: Distribution | undefined,
  plugins: readonly PluginSource[],
): readonly PluginSource[] {
  if (distribution === undefined) {
    return plugins;
  }
  const declared = new Set(distribution.plugins.map((plugin) => plugin.id));
  return plugins.filter((source) => {
    const id = sourceManifestId(source);
    return id !== undefined && declared.has(id);
  });
}

export function createKernel(options: CreateKernelOptions): Kernel {
  const distribution = resolveDistribution(options);
  const availablePlugins = pluginsForDistribution(distribution, options.plugins);
  const fallbackPreferences =
    distribution?.defaults.models ?? [];
  const detachedResults = distribution?.policy.detachedResults;
  const defaultDisabled =
    distribution?.plugins
      .filter((plugin) => !plugin.enabled)
      .map((plugin) => plugin.id) ?? [];

  const {
    dataDirectory,
    showOsNotification,
    openExternal,
    showWindow,
    logError = console.error,
  } = options.host;

  const bus = new CommandEventBus();
  const persistence = new PersistenceRegistry();
  const config = new ConfigFacade(persistence);
  const store = new StoreFacade(persistence);
  const secrets = new SecretFacade(persistence);
  const notifications = showOsNotification
    ? new NotificationService(showOsNotification)
    : new NotificationService();
  const interactions = new InteractionService();
  const classification = new ClassificationService();
  const scanners = new ScannerRegistry();
  const authorizer = new TrustAuthorizer(interactions, {
    classification,
    store,
  });
  const skills = new SkillService(store);
  const workspaces = new WorkspaceService(
    path.join(dataDirectory, "workspaces", "sessions"),
  );
  const modules = options.modules?.({
    bus, store, config, secrets, classification, scanners, authorizer, skills,
    workspaces, fallbackPreferences, hostVersion: KERNEL_VERSION, openExternal, logError,
  });
  const profiles = modules?.profiles;
  const executions = new ExecutionSecurityService(store);
  const tools = new ToolService(interactions, {
    classification,
    executions,
    scanners,
    authorizer,
  });
  const models = new ModelGateway({
    journal: new DurableModelCallJournal(store),
    executions,
    scanners,
    authorizer,
    options: {
      ...options.modelLimits,
      fallbackPreferences,
    },
  });
  const memory = new MemoryFacade();
  const prompts = new PromptAssembler(profiles, memory, skills);
  const loops = new LoopManager(
    models,
    executions,
    tools,
    {
      logError,
      canInvokeTools: (pluginId) => pluginId === "kernel.loop" ||
        plugins.hasPermission(pluginId, "tools.invoke"),
      profiles,
      prompts,
      workspaces,
      strategies: modules?.strategies,
    },
  );
  const plugins = new PluginManager(bus, KERNEL_API_VERSION, {
    defaultDisabled,
    config,
    store,
    secrets,
    persistence,
    notifications,
    tools,
    models,
    executions,
    loops,
    interactions,
    skills,
    prompts,
    memory,
    workspaces,
    scanners,
    profiles,
    capabilities: modules?.capabilities,
    executionResultFlow: (pluginId, subject) => {
      if (detachedResults) {
        return detachedResults.some(
          (entry) =>
            entry.pluginId === pluginId &&
            entry.subjectKinds.includes(subject.kind),
        )
          ? "detached"
          : "merge_to_parent";
      }
      return "merge_to_parent";
    },
    ...(showWindow ? { showWindow } : {}),
    getPluginDataDirectory: (pluginId) => {
      const directory = path.join(dataDirectory, "plugins", pluginId);
      mkdirSync(directory, { recursive: true });
      return directory;
    },
  });
  modules?.connect?.(loops, models);

  let pluginEnablementRegistration: Disposable | undefined;
  let state: KernelState = "idle";

  // stop() may run while start() is awaiting; bail out before activating more plugins.
  function assertStarting(): void {
    if (state !== "starting") {
      throw new Error("Kernel was stopped while starting");
    }
  }

  async function start(): Promise<void> {
    if (state !== "idle") {
      throw new Error(startRejection(state));
    }
    state = "starting";
    try {
      await bootstrap();
      assertStarting();
      state = "started";
    } catch (error) {
      if (state === "starting") {
        state = "failed";
      }
      throw error;
    }
  }

  async function bootstrap(): Promise<void> {
    const configStoreSources = availablePlugins.filter(
      (source) =>
        contributes(source, "configStore") &&
        satisfiesBorgEngine(
          manifestOf(source).engines.borg,
          KERNEL_API_VERSION,
        ),
    );
    if (configStoreSources.length !== 1 || !configStoreSources[0]) {
      throw new Error(
        `Expected one compatible config store, found ${configStoreSources.length}`,
      );
    }
    const configStoreSource = configStoreSources[0];
    await plugins.activateConfigStore(configStoreSource);
    assertStarting();
    if (!persistence.hasConfigStore()) {
      throw new Error("The selected config store did not install its provider");
    }
    await modules?.initialize?.();
    await skills.initialize();
    assertStarting();

    pluginEnablementRegistration = config.registerSchema(
      PLUGIN_ENABLEMENT_NAMESPACE,
      pluginEnablementSchema,
    );
    const secretStoreId = await options.resolveSecretStore(config);
    assertStarting();
    const secretStoreSources = availablePlugins.filter((source) =>
      contributes(source, "secretStore"),
    );
    const selectedSecretSource = secretStoreSources.find(
      (source) => manifestOf(source).id === secretStoreId,
    );
    if (!selectedSecretSource) {
      throw new Error(
        `Configured secret store ${secretStoreId} is unavailable`,
      );
    }
    await plugins.activate(selectedSecretSource);
    assertStarting();
    if (!persistence.hasSecretStore()) {
      throw new Error("The selected secret store did not install its provider");
    }

    plugins.lock(manifestOf(configStoreSource).id, "Required for Borg to start");
    plugins.lock(
      manifestOf(selectedSecretSource).id,
      "Required for Borg to start",
    );

    const ordinarySources = availablePlugins.filter(
      (source) =>
        source !== configStoreSource &&
        source !== selectedSecretSource &&
        !contributes(source, "secretStore"),
    );
    await plugins.activateAll(ordinarySources);
    assertStarting();
    await modules?.start?.(plugins);
  }

  let teardown: Promise<void> | undefined;

  async function stop(): Promise<void> {
    if (teardown) {
      // Teardown runs once; later calls wait for it and resolve even if it reported failures.
      await teardown.catch(() => undefined);
      return;
    }
    state = "stopping";
    teardown = runTeardown();
    try {
      await teardown;
    } finally {
      state = "stopped";
    }
  }

  // Stop producers, then drain runs while model, tool and persistence plugins are still available.
  async function runTeardown(): Promise<void> {
    const errors: unknown[] = [];
    const step = async (action: () => unknown): Promise<void> => {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    };

    for (const close of modules?.beforeLoopShutdown ?? []) await step(close);
    await step(() => loops.shutdown());
    await step(() => plugins.deactivateAll());
    await step(() => interactions.cancelAll());
    for (const close of modules?.afterLoopShutdown ?? []) await step(close);
    await step(async () => {
      const registration = pluginEnablementRegistration;
      pluginEnablementRegistration = undefined;
      await registration?.dispose();
    });

    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Kernel stop completed with ${errors.length} teardown failure(s)`,
      );
    }
  }

  return {
    version: KERNEL_VERSION,
    bus,
    plugins,
    config,
    secrets,
    notifications,
    interactions,
    loops,
    profiles,
    skills,
    models,
    workspaces,
    start,
    stop,
  };
}
