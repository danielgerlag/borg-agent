import type { CostSummary, UsageRecord } from "@borg-agent/contracts";
import type { LoopStrategyContribution, PluginCapabilities, PluginCost, PluginPersonas } from "@borg-agent/plugin-sdk";
import type { ClassificationService } from "./classification-service";
import type { CommandEventBus } from "./command-event-bus";
import type { LoopManager } from "./loop-manager";
import type { ConfigFacade, SecretFacade, StoreFacade } from "./persistence";
import type { PluginManager } from "./plugin-manager";
import type { ScannerRegistry } from "./scanner-registry";
import type { SkillService } from "./skill-service";
import type { TrustAuthorizer } from "./trust-authorizer";
import type { WorkspaceService } from "./workspace-service";

// Plugin identity is supplied by the kernel, never by the caller.
type Owned<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (owner: string, ...args: A) => R
    : never;
};
type Broker<K extends keyof PluginCapabilities> = Owned<PluginCapabilities[K]> & {
  abortOwned(owner: string): void | Promise<void>;
};
type Graphs = PluginCapabilities["graphs"];
export interface UsageSink extends PluginCost {
  record(usage: UsageRecord): unknown;
  list(runId: string): readonly UsageRecord[];
  totalForRun(runId: string): CostSummary;
}

export interface HostServices {
  readonly personas?: PluginPersonas & { initialize(): Promise<void> };
  readonly costs?: UsageSink;
  readonly graphContributions?: Owned<Pick<Graphs, "registerStep" | "registerTrigger">> &
    Pick<Graphs, "listSteps" | "listTriggers"> & { removePlugin(id: string): void };
  readonly scheduler?: Owned<PluginCapabilities["scheduler"]> & { cancelOwned(id: string): void };
  readonly processes?: Broker<"process">;
  readonly sandbox?: PluginCapabilities["sandbox"];
  readonly channels?: Owned<PluginCapabilities["channels"]> & { removePlugin(id: string): void };
  readonly http?: Broker<"http">;
  readonly webSockets?: Broker<"webSockets">;
  readonly tls?: Broker<"tls">;
  readonly oauth?: Broker<"oauth">;
  readonly a2a?: PluginCapabilities["a2a"];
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
  readonly services: HostServices;
  /** Connect modules which need the loop runner before activating plugins. */
  connect?(loops: Pick<LoopManager, "start" | "get" | "cancel">): Pick<HostServices, "a2a">;
  start?(plugins: Pick<PluginManager, "isActive">): Promise<void>;
  /** Stop producers before draining runs, then close the remaining resources. */
  readonly beforeLoopShutdown?: readonly (() => unknown)[];
  readonly afterLoopShutdown?: readonly (() => unknown)[];
}
