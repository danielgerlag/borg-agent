import type { ModelGateway } from "./model-gateway";
import type { LoopStrategyContribution, PluginCapabilities } from "@borg-agent/plugin-sdk/capabilities";
import type { AgentProfile, Disposable } from "@borg-agent/plugin-sdk";
import type { ClassificationService } from "./classification-service";
import type { CommandEventBus } from "./command-event-bus";
import type { LoopManager } from "./loop-manager";
import type { ConfigFacade, SecretFacade, StoreFacade } from "./persistence";
import type { PluginManager } from "./plugin-manager";
import type { ScannerRegistry } from "./scanner-registry";
import type { SkillService } from "./skill-service";
import type { TrustAuthorizer } from "./trust-authorizer";
import type { WorkspaceService } from "./workspace-service";

/** Trusted host adapters use this scope to bind an API to one plugin lifetime. */
export interface CapabilityScope {
  readonly pluginId: string;
  readonly signal: AbortSignal;
  assertPermission(permission: string): void;
  assertContribution(kind: string): void;
  track<T extends Disposable>(resource: T): T;
  trackOperation<T>(operation: Promise<T>): Promise<T>;
  stage(factory: () => Disposable): Disposable;
  outsideCommand<T>(operation: () => T): T;
  currentCommand(): { readonly signal: AbortSignal; readonly active: boolean; readonly commandId: string } | undefined;
}

export type HostCapabilities = Partial<Pick<PluginCapabilities,
  "cost" | "personas" | "graphs" | "channels" | "a2a" | "scheduler" |
  "process" | "sandbox" | "http" | "webSockets" | "tls" | "oauth"
>>;

export interface CapabilityProvider {
  bind(scope: CapabilityScope): HostCapabilities;
  release?(pluginId: string): void | Promise<void>;
}

export interface AgentProfiles {
  get(id: string): AgentProfile | undefined;
  getDefault(): AgentProfile;
}

export interface HostServiceContext {
  readonly bus: Pick<CommandEventBus, "emitKernel">;
  readonly config: Pick<ConfigFacade, "get" | "watch">;
  readonly store: Pick<StoreFacade, "get" | "set" | "transaction" | "list">;
  readonly secrets: Pick<SecretFacade, "get" | "set" | "delete">;
  readonly classification: Pick<ClassificationService, "isOpen" | "snapshot" | "raise">;
  readonly scanners: Pick<ScannerRegistry, "scan">;
  readonly authorizer: Pick<TrustAuthorizer, "authorize">;
  readonly skills: Pick<SkillService, "resolve">;
  readonly workspaces: Pick<WorkspaceService, "allocate">;
  readonly fallbackPreferences: readonly string[];
  readonly hostVersion: string;
  readonly openExternal: ((url: string) => Promise<void>) | undefined;
  readonly logError: (message: string, error: unknown) => void;
}

/** Only a host-installed provider receives trusted run resources. */
export type HostLoopStrategy = LoopStrategyContribution | {
  readonly id: string;
  create(run: {
    readonly profileStrategy: string | undefined;
    readonly workspaceRoot: string | undefined;
  }): LoopStrategyContribution & { readonly instruction?: string };
};

export interface HostModules {
  readonly strategies?: readonly HostLoopStrategy[];
  readonly profiles?: AgentProfiles;
  readonly capabilities?: CapabilityProvider;
  /** Called after the config store starts and before ordinary plugins can activate. */
  initialize?(): Promise<void>;
  /** Connect modules which need the loop runner before activating plugins. */
  connect?(
    loops: Pick<LoopManager, "start" | "get" | "cancel" | "reportUsage">,
    models: Pick<ModelGateway, "subscribeUsage">,
  ): void;
  start?(plugins: Pick<PluginManager, "isActive">): Promise<void>;
  /** Stop producers before draining runs, then close the remaining resources. */
  readonly beforeLoopShutdown?: readonly (() => unknown)[];
  readonly afterLoopShutdown?: readonly (() => unknown)[];
}
