import type { HostModules, HostServiceContext } from "@borg-agent/kernel";
import type { Disposable } from "@borg-agent/plugin-sdk";
import { hostCapabilities, NetworkService } from "@borg/host-services";
import { codeAct, react } from "@borg/plugin-loop-strategies/service";
import { PersonaService } from "@borg/plugin-personas/service";
import { ProcessSupervisor, SandboxFactory } from "@borg/plugin-sandbox/service";
import { CostLedger } from "@borg/plugin-usage/service";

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
      subscriptions.push(costs.subscribeRuns((event) => loops.reportUsage(event), (id) => loops.get(id)));
    },
    afterLoopShutdown: [
      () => processes.shutdown(),
      () => http.shutdown(),
      () => Promise.all(subscriptions.map((subscription) => subscription.dispose())),
    ],
  };
}
