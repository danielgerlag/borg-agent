import { capacityCeiling, exceedsCapacity, maxClassification } from "@borg-agent/kernel";
import type { HostModules, HostServiceContext } from "@borg-agent/kernel";
import {
  hostCapabilities, NetworkService, OAuthService, SchedulerCore, WebSocketService,
} from "@borg/host-services";
import { CommunicationService } from "@borg/plugin-channels/service";
import { react } from "@borg/plugin-loop-strategies/service";
import { PersonaService } from "@borg/plugin-personas/service";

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
