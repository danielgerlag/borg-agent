import { createKernel, type CreateKernelOptions, type Kernel } from "@borg-agent/kernel";
import { hostCapabilities, NetworkService } from "@borg/host-services";
import { react } from "@borg/plugin-loop-strategies/service";
import { PersonaService } from "@borg/plugin-personas/service";

export type HarnessKernel = Kernel & { readonly personas: PersonaService };

/** The example test hosts use the harness persona catalog and HTTP broker. */
export function createHarnessKernel(options: Omit<CreateKernelOptions, "modules">): HarnessKernel {
  let personas: PersonaService | undefined;
  const kernel = createKernel({
    ...options,
    modules(context) {
      const service = new PersonaService(context.store, context.fallbackPreferences);
      personas = service;
      const http = new NetworkService();
      return {
        strategies: [react],
        profiles: service.profiles,
        initialize: () => service.initialize(),
        capabilities: hostCapabilities({ personas: service, http }),
        afterLoopShutdown: [() => http.shutdown()],
      };
    },
  });
  if (!personas) throw new Error("Harness services unavailable");
  return Object.assign(kernel, { personas });
}
