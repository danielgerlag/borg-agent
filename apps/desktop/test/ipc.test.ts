import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { CommandEventBus, CommandInvocationError, PluginManager } from "@borg-agent/kernel";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { kernelMethods, type IpcResult, type KernelReply } from "../src/ipc-contract";
import { registerIpcBridge, type IpcBridgeOptions } from "../src/main/ipc";
import "../src/preload";
import type { BorgRendererBridge } from "../src/preload";

type Handler = (event: unknown, payload?: unknown) => Promise<IpcResult>;

const electron = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  expose: vi.fn<(name: string, bridge: BorgRendererBridge) => void>(),
  invoke: vi.fn<(channel: string, payload?: unknown) => Promise<IpcResult>>(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: electron.expose },
  ipcRenderer: { invoke: electron.invoke, on: vi.fn(), removeListener: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: Handler) => electron.handlers.set(channel, handler),
    removeHandler: (channel: string) => electron.handlers.delete(channel),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

const bridge = electron.expose.mock.calls[0]![1];
const shellCapability = randomUUID();
const rendererUrl = "file:///borg/index.html";
const pluginId = "test.isolated";
const isolation = {
  declaredPermissions: ["secrets:read", "secrets:write"],
  grantedPermissions: ["secrets:read"],
};

async function install() {
  const bus = new CommandEventBus();
  const plugins = new PluginManager(bus, "0.1.0");
  const manifest = {
    id: pluginId,
    main: "test.isolated/main",
    version: "0.1.0",
    engines: { borg: "^0.1.0" },
    permissions: isolation.declaredPermissions,
    contributes: {},
  };
  await plugins.activateAll([{
    manifest,
    isolation: { grantedPermissions: isolation.grantedPermissions },
    loadMain: async () => ({ ...manifest, activate() {} }),
  }]);

  const mainFrame = { url: rendererUrl };
  const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame });
  const event = { sender, senderFrame: mainFrame };
  const secrets = { has: vi.fn(async () => true), set: vi.fn() };
  const dispose = registerIpcBridge({
    bus,
    plugins,
    secrets,
    rendererUrl,
    shellCapability,
    interactions: { listPending: () => [] },
    getSetupState: async () => ({ secretBackend: "test", wizardCompleted: true }),
    getRecovery: () => undefined,
    getMainWindow: () => ({ webContents: sender }),
    runWithPausedPluginReload: async <T>(operation: () => Promise<T>) => operation(),
  } as unknown as IpcBridgeOptions);
  electron.invoke.mockImplementation((channel, payload) =>
    electron.handlers.get(channel)!(event, payload),
  );
  await bridge.kernel.bootstrap();
  const call = (payload: unknown, origin: unknown = event) =>
    electron.handlers.get("borg:kernel:call")!(origin, payload);
  return { call, sender, bus, secrets, plugins, dispose };
}

afterEach(() => {
  electron.invoke.mockReset();
  electron.handlers.clear();
});

describe("desktop IPC contract", () => {
  it("routes every kernel method through its matching narrow preload wrapper", async () => {
    expect(electron.expose).toHaveBeenCalledWith("borg", bridge);
    expectTypeOf(bridge.plugins.list).returns.resolves.toEqualTypeOf<KernelReply<"plugins.list">>();
    expectTypeOf(bridge.plugins.setEnabled).returns.resolves.toEqualTypeOf<KernelReply<"plugins.setEnabled">>();
    electron.invoke.mockResolvedValueOnce({ ok: true, value: { shellCapability } });
    await bridge.kernel.bootstrap();
    electron.invoke.mockResolvedValue({ ok: true, value: randomUUID() });
    const routed = new Set<string>();
    // Subscription cleanup sends the matching unsubscribe privately. The
    // remaining exceptions use a separate Electron channel or a local API.
    const other = new Set([
      "kernel.bootstrap", "command.invoke", "notifications.subscribe",
      "interactions.subscribe", "files.getPathForFile", "files.startDrag",
    ]);
    for (const [group, wrappers] of Object.entries(bridge)) {
      for (const [name, wrapper] of Object.entries(wrappers)) {
        const method = group + "." + name;
        if (other.has(method)) continue;
        electron.invoke.mockClear();
        const result: unknown = await Reflect.apply(wrapper, undefined, [shellCapability, randomUUID(), []]);
        expect(electron.invoke).toHaveBeenCalledWith("borg:kernel:call", expect.objectContaining({ method }));
        routed.add(method);
        if (name === "subscribe") {
          if (typeof result !== "function") throw new Error("Missing unsubscribe");
          result();
          const unsubscribe = group + ".unsubscribe";
          expect(electron.invoke).toHaveBeenLastCalledWith(
            "borg:kernel:call", expect.objectContaining({ method: unsubscribe }),
          );
          routed.add(unsubscribe);
        }
      }
    }
    expect([...routed].sort()).toEqual(Object.keys(kernelMethods).sort());
  });

  it("rejects malformed or unknown requests before calling services", async () => {
    const { call, plugins, dispose } = await install();
    const enable = vi.spyOn(plugins, "setEnabled");
    const args = { capability: shellCapability, pluginId, enabled: true };
    for (const payload of [
      { method: "plugins.setEnabled", args: { ...args, enabled: "yes" } },
      { method: "plugins.setEnabled", args: { ...args, pluginId: "../bad" } },
      { method: "plugins.setEnabled", args: { ...args, grants: ["secrets:write"] } },
      { method: "plugins.list", args: { capability: "bad" } },
      { method: "not.a.method", args },
      { method: "constructor", args },
    ]) {
      await expect(call(payload)).resolves.toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
    expect(enable).not.toHaveBeenCalled();
    await expect(bridge.config.get("bad")).rejects.toThrow("Invalid UUID");
    await dispose();
  });

  it("checks the sender, shell and plugin permissions independently in main", async () => {
    const { call, sender, secrets, plugins, dispose } = await install();
    const denied = { ok: false, error: { code: "forbidden" } };
    const payload = { method: "plugins.list", args: { capability: shellCapability } };
    await expect(call(payload, { sender, senderFrame: { url: rendererUrl } })).resolves.toMatchObject(denied);
    await expect(call({ ...payload, args: { capability: randomUUID() } })).resolves.toMatchObject(denied);
    expect(() => bridge.plugins.list(randomUUID())).toThrow(/shell capability/);
    await expect(bridge.kernel.bootstrap()).rejects.toThrow(/already been consumed/);
    await expect(bridge.plugins.list(shellCapability)).resolves.toMatchObject([
      { id: pluginId, enabled: false, isolation },
    ]);
    await expect(bridge.plugins.setEnabled(shellCapability, pluginId, true)).resolves.toMatchObject({
      id: pluginId, enabled: true, isolation,
    });
    const capability = plugins.getActivePluginMetadata()[0]!.uiCapability;
    await expect(bridge.secrets.has(capability, "key")).resolves.toBe(true);
    await expect(bridge.secrets.set(capability, "key", "secret")).rejects.toMatchObject({ code: "forbidden" });
    expect(secrets.set).not.toHaveBeenCalled();
    await bridge.plugins.setEnabled(shellCapability, pluginId, false);
    await expect(bridge.secrets.has(capability, "key")).rejects.toMatchObject({ code: "forbidden" });
    await dispose();
  });

  it("preserves failure codes without passing plugin or backend details to the renderer", async () => {
    const { call, plugins, bus, dispose } = await install();
    const message = "private credential in /home/user/file";
    vi.spyOn(plugins, "setEnabled").mockRejectedValueOnce(new Error(message));
    await expect(call({
      method: "plugins.setEnabled", args: { capability: shellCapability, pluginId, enabled: true },
    })).resolves.toEqual({ ok: false, error: { code: "failed", message: "Kernel call failed" } });
    vi.spyOn(bus, "invokeById").mockRejectedValueOnce(new CommandInvocationError("timeout", message));
    await expect(bridge.command.invoke("test.command", {})).rejects.toMatchObject({
      code: "timeout", message: "Kernel call failed",
    });
    await dispose();
  });
});
