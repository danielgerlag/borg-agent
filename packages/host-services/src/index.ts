import { codeAct, react } from "@borg/plugin-loop-strategies/service";
import {
  createKernel, type CapabilityScope, type CreateKernelOptions, type HostModules, type HostServiceContext, type Kernel,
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
  const { bus, store, secrets, openExternal, skills, workspaces, hostVersion } = context;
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
  const a2a = desktopListener(context);
  let createListener: () => A2AService;
  let usage: Disposable | undefined;
  let projection: Disposable | undefined;
  const capabilities = hostCapabilities({
    personas, scheduler, processes, http, channels, webSockets, tls, oauth,
    graphContributions: new GraphContributionRegistry(),
    costs, sandbox, a2a,
  });

  return {
    strategies: [react, codeAct(sandbox)],
    personas,
    costs,
    profiles: personas.profiles,
    initialize: () => personas.initialize(),
    capabilities: {
      bind(scope) {
        if (scope.pluginId === A2A_OWNER_PLUGIN_ID) a2a.bind(scope, createListener());
        return capabilities.bind(scope);
      },
      async release(owner) {
        try {
          if (owner === A2A_OWNER_PLUGIN_ID) await a2a.close();
        } finally {
          await capabilities.release?.(owner);
        }
      },
    },
    connect(loops, models) {
      usage = models.subscribeUsage((event) => costs.record(event));
      projection = costs.subscribeRuns((event) => loops.reportUsage(event));
      createListener = () => new A2AService({ loops, personas, skills, workspaces, hostVersion });
    },
    start: () => a2a.start(),
    beforeLoopShutdown: [
      () => a2a.close(),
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

/** The listener belongs to one activation. Never reuse its queue across toggles. */
function desktopListener({ config, logError }: HostServiceContext) {
  let started = false;
  let current: {
    service: A2AService;
    start(): Promise<void>;
    close(): Promise<void>;
  } | undefined;

  return {
    bind(scope: CapabilityScope, service: A2AService) {
      let watch: Disposable | undefined;
      let retired = false;
      let tail = Promise.resolve();
      let closing: Promise<void> | undefined;
      const apply = async (value: unknown) => {
        if (!retired && !scope.signal.aborted) await service.applyConfig(value);
      };
      const failed = (error: unknown) => logError("[host] A2A listener failed", error);
      const instance = {
        service,
        start() {
          if (watch || retired || scope.signal.aborted) return tail;
          watch = config.watch(A2A_OWNER_PLUGIN_ID, (next) => {
            tail = tail.then(() => apply(next)).catch(failed);
            return tail;
          });
          tail = config.get(A2A_OWNER_PLUGIN_ID).then(apply).catch(failed);
          return tail;
        },
        close() {
          retired = true;
          closing ??= (async () => {
            try {
              await watch?.dispose();
              await tail;
            } finally {
              await service.close();
            }
          })();
          return closing;
        },
      };
      current = instance;
      // During bootstrap wait for all plugins. Later activations start only on commit.
      scope.stage(() => {
        if (started) void instance.start();
        return { dispose: instance.close };
      });
    },
    async start() {
      started = true;
      await current?.start();
    },
    async close() {
      const instance = current;
      if (!instance) return;
      try {
        await instance.close();
      } finally {
        if (current === instance) current = undefined;
      }
    },
    snapshot() {
      if (!current) throw new Error("A2A service unavailable");
      return current.service.snapshot();
    },
  };
}
