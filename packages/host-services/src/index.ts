import { codeAct, react } from "@borg/plugin-loop-strategies/service";
import {
  createKernel, type CreateKernelOptions, type HostModules, type HostServiceContext, type Kernel,
} from "@borg-agent/kernel";
import { hostCapabilities } from "./capabilities";
export { hostCapabilities, type HostServices } from "./capabilities";
import type { Disposable } from "@borg-agent/plugin-sdk";
import { A2AService, A2A_OWNER_PLUGIN_ID } from "@borg/plugin-a2a/service";
import { GraphContributionRegistry } from "@borg/plugin-graphs/service";
import { PersonaService } from "@borg/plugin-personas/service";
import { CostLedger } from "@borg/plugin-usage/service";
import { CommunicationService } from "@borg/plugin-channels/service";
import { NetworkService } from "./network-service";
import { OAuthService } from "./oauth-service";
import { ProcessSupervisor } from "@borg/plugin-sandbox/service";
import { SandboxFactory } from "@borg/plugin-sandbox/service";
import { SchedulerCore } from "./scheduler-core";
import { TlsService } from "./tls-service";
import { WebSocketService } from "./websocket-service";

export { A2AService, CommunicationService, ProcessSupervisor };

interface DesktopServices {
  readonly personas: PersonaService;
  readonly costs: CostLedger;
}

export type DesktopKernel = Kernel & DesktopServices;

export function createDesktopKernel(options: Omit<CreateKernelOptions, "modules">): DesktopKernel {
  let desktop: DesktopServices | undefined;
  const kernel = createKernel({
    ...options,
    modules(context) {
      const modules = desktopModules(context);
      desktop = { personas: modules.personas, costs: modules.costs };
      return modules;
    },
  });
  if (!desktop) throw new Error("Desktop services unavailable");
  return Object.assign(kernel, desktop);
}

/** Full desktop host. Each kernel owns its own resources and subscriptions. */
export function desktopModules(context: HostServiceContext): HostModules & DesktopServices {
  const { bus, store, secrets, config, openExternal, skills, workspaces, hostVersion } = context;
  const personas = new PersonaService(store, context.fallbackPreferences);
  const costs = new CostLedger();
  const scheduler = new SchedulerCore();
  const sandbox = new SandboxFactory();
  const processes = new ProcessSupervisor();
  const http = new NetworkService();
  const channels = new CommunicationService(
    bus, store, context.classification, context.scanners, context.authorizer,
  );
  const webSockets = new WebSocketService();
  const tls = new TlsService();
  const oauth = new OAuthService({
    secrets,
    ...(openExternal ? { openExternal } : {}),
  });
  let a2a: A2AService | undefined;
  let usage: Disposable | undefined;
  let projection: Disposable | undefined;
  let watch: Disposable | undefined;

  return {
    strategies: [react, codeAct(sandbox)],
    personas,
    costs,
    profiles: personas.profiles,
    initialize: () => personas.initialize(),
    capabilities: hostCapabilities({
      personas, scheduler, processes, http, channels, webSockets, tls, oauth,
      graphContributions: new GraphContributionRegistry(),
      costs,
      sandbox,
      a2a: {
        snapshot() {
          if (!a2a) throw new Error("A2A service unavailable");
          return a2a.snapshot();
        },
      },
    }),
    connect(loops, models) {
      usage = models.subscribeUsage((event) => costs.record(event));
      projection = costs.subscribeRuns((event) => loops.reportUsage(event));
      a2a = new A2AService({ loops, personas, skills, workspaces, hostVersion });
    },
    async start(plugins) {
      if (!plugins.isActive(A2A_OWNER_PLUGIN_ID)) return;
      const sync = async (value: unknown): Promise<void> => {
        try {
          await a2a?.applyConfig(value);
        } catch (error) {
          context.logError("[host] A2A listener failed", error);
        }
      };
      watch = config.watch(A2A_OWNER_PLUGIN_ID, (next) => void sync(next));
      await sync(await config.get(A2A_OWNER_PLUGIN_ID));
    },
    beforeLoopShutdown: [
      () => watch?.dispose(),
      () => a2a?.close(),
      () => scheduler.shutdown(),
    ],
    afterLoopShutdown: [
      () => processes.shutdown(),
      () => channels.shutdown(),
      () => tls.shutdown(),
      () => oauth.shutdown(),
      () => webSockets.shutdown(),
      () => http.shutdown(),
      () => usage?.dispose(),
      () => projection?.dispose(),
    ],
  };
}
