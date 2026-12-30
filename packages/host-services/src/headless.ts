import { capacityCeiling, exceedsCapacity, maxClassification } from "@borg-agent/kernel";
import type { HostModules, HostServiceContext, PluginSource } from "@borg-agent/kernel";
import type { Disposable, PluginDefinition } from "@borg-agent/plugin-sdk";
import { CommunicationService } from "@borg/plugin-channels/service";
import { codeAct, react } from "@borg/plugin-loop-strategies/service";
import { PersonaService } from "@borg/plugin-personas/service";
import { ProcessSupervisor, SandboxFactory } from "@borg/plugin-sandbox/service";
import { CostLedger } from "@borg/plugin-usage/service";
import { hostCapabilities } from "./capabilities";
import { NetworkService } from "./network-service";
import { OAuthService } from "./oauth-service";
import { SchedulerCore } from "./scheduler-core";
import { WebSocketService } from "./websocket-service";

/** Resolve static manifests in the distribution and defer loading code until activation. */
export function pluginSources(
  dependencies: Readonly<Record<string, string>>,
  fromDistribution: NodeRequire,
): PluginSource[] {
  return Object.keys(dependencies)
    .filter((name) => name.startsWith("@borg/plugin-"))
    .map((name) => ({
      manifest: fromDistribution(`${name}/borg.plugin.json`),
      loadMain: async () => fromDistribution(`${name}/main`).default as PluginDefinition,
    }));
}

export function codeModules(context: HostServiceContext): HostModules {
  const personas = new PersonaService(context.store, context.fallbackPreferences);
  const costs = new CostLedger();
  const http = new NetworkService();
  const sandbox = new SandboxFactory();
  const processes = new ProcessSupervisor();
  const subscriptions: Disposable[] = [];
  return {
    strategies: [react, codeAct(sandbox)],
    profiles: personas.profiles,
    initialize: () => personas.initialize(),
    capabilities: hostCapabilities({ personas, costs, http, sandbox, processes }),
    connect(loops, models) {
      subscriptions.push(models.subscribeUsage((usage) => costs.record(usage)));
      subscriptions.push(costs.subscribeRuns((event) => loops.reportUsage(event)));
    },
    afterLoopShutdown: [
      () => processes.shutdown(),
      () => http.shutdown(),
      () => Promise.all(subscriptions.map((subscription) => subscription.dispose())),
    ],
  };
}

export function inboxModules(context: HostServiceContext): HostModules {
  const personas = new PersonaService(context.store, context.fallbackPreferences);
  const scheduler = new SchedulerCore();
  const http = new NetworkService();
  const webSockets = new WebSocketService();
  const oauth = new OAuthService({
    secrets: context.secrets,
    ...(context.openExternal && { openExternal: context.openExternal }),
  });
  const channels = new CommunicationService(
    context.bus, context.store, context.classification, context.scanners, {
      async authorize(request) {
        // A human may review other findings, but cannot waive this ceiling.
        if (request.feature === "channel_send" && request.capacity) {
          const level = maxClassification(
            context.classification.snapshot(request.runId).level,
            request.payloadClassification ?? "internal",
          );
          if (exceedsCapacity(level, request.capacity)) {
            return {
              allowed: false,
              interactionUsed: false,
              reasons: [`${level} data exceeds the ${request.capacity} channel ceiling of ${capacityCeiling(request.capacity)}.`],
            };
          }
        }
        return context.authorizer.authorize(request);
      },
    },
  );
  return {
    strategies: [react],
    profiles: personas.profiles,
    initialize: () => personas.initialize(),
    capabilities: hostCapabilities({ personas, channels, scheduler, http, webSockets, oauth }),
    beforeLoopShutdown: [() => scheduler.shutdown()],
    afterLoopShutdown: [
      () => channels.shutdown(),
      () => oauth.shutdown(),
      () => webSockets.shutdown(),
      () => http.shutdown(),
    ],
  };
}
