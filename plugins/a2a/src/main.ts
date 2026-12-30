import {
  a2aConfigSchema,
  type A2AConfig,
  type A2AStatus,
} from "@borg-agent/contracts";
import { a2aGetStatus } from "./contract";
import { definePlugin } from "@borg-agent/plugin-sdk";

function asStatus(
  config: A2AConfig,
  live:
    | {
        readonly listening: boolean;
        readonly port: number;
      }
    | undefined,
): A2AStatus {
  return {
    enabled: config.enabled,
    listening: live?.listening ?? false,
    port: live?.port ?? config.port,
    ...(config.personaId !== undefined ? { personaId: config.personaId } : {}),
  };
}

export default definePlugin({
  id: "borg.a2a",
  version: "0.1.0",
  engines: {
    borg: "^0.2.0",
  },
  permissions: [
    "a2a.read",
    "loops.start",
    "personas.read",
    "tools.invoke",
    "ui.flightDeck",
    "ui.settings",
    "workspace.manage",
  ],
  contributes: {
    commands: [a2aGetStatus.id],
    kinds: ["flightDeckWidget", "settingsPage"],
  },
  configSchema: a2aConfigSchema,
  activate(context) {
    context.bus.handle(a2aGetStatus, async () =>
      asStatus(
        a2aConfigSchema.parse(await context.config.get()),
        context.capability("borg.a2a", "^1")?.snapshot(),
      ),
    );
  },
});
