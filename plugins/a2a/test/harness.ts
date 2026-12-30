import { createFakePluginContext } from "@borg-agent/plugin-sdk/testing";
import { a2aGetStatus } from "../src/contract";
import { createTestHarness } from "@borg-agent/plugin-sdk/testing";
import { type PluginBus } from "@borg-agent/plugin-sdk";
import a2aPlugin from "../src/main";

type CommandHandler = (
  input: unknown,
  signal: AbortSignal,
) => unknown | Promise<unknown>;

export function createA2AHarness() {
  const handlers = new Map<string, CommandHandler>();
  let config: Record<string, unknown> = {};
  const bus = {
    handle: (command: { readonly id: string }, handler: CommandHandler) => {
      handlers.set(command.id, handler);
      return {
        dispose: () => {
          handlers.delete(command.id);
        },
      };
    },
    invoke: async (command: { readonly id: string }, input: unknown) => {
      const handler = handlers.get(command.id);
      if (!handler) {
        throw new Error(`Missing handler ${command.id}`);
      }
      return handler(input, new AbortController().signal);
    },
    provides: (command: { readonly id: string }) => handlers.has(command.id),
    emit: async () => undefined,
    on: () => ({ dispose: () => undefined }),
  } as unknown as PluginBus;

  const context = createFakePluginContext({
    pluginId: "borg.a2a",
    a2a: { snapshot: () => ({ listening: false, enabled: false, port: 8733 }) },
    signal: new AbortController().signal,
    bus,
    config: {
      get: async () => config,
      update: async (patch: Readonly<Record<string, unknown>>) => {
        config = { ...config, ...patch };
        return config;
      },
      watch: () => ({ dispose: () => undefined }),
    },
    sandbox: {
      run: async () => {
        throw new Error("Sandbox runs are unused");
      },
    },
  });

  return {
    context,
    invokeStatus: () => bus.invoke(a2aGetStatus as never, {} as never),
    activate: () => createTestHarness(a2aPlugin, context),
  };
}
