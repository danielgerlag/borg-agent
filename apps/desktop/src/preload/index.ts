import type { BusEnvelope, CostSummary, LoopEvent, PendingInteraction } from "@borg-agent/contracts";
import type { KernelNotification } from "@borg-agent/kernel";
import type {
  BootstrapSnapshot,
  IpcResult,
  KernelArgs,
  KernelMethod,
  KernelReply,
} from "../ipc-contract";
import {
  contextBridge,
  ipcRenderer,
  webUtils,
  type IpcRendererEvent,
} from "electron";

class BorgBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BorgBridgeError";
    this.code = code;
  }
}

function unwrap<T>(result: IpcResult<T>): T {
  if (!result.ok) {
    throw new BorgBridgeError(result.error.code, result.error.message);
  }
  return result.value;
}

async function invokeKernel<M extends KernelMethod>(
  method: M,
  args: KernelArgs<NoInfer<M>>,
): Promise<KernelReply<M>> {
  const result = await ipcRenderer.invoke("borg:kernel:call", { method, args });
  return unwrap(result as IpcResult<KernelReply<M>>);
}

let activeShellCapability: string | undefined;

function assertShellCapability(capability: string): void {
  if (
    typeof capability !== "string" ||
    typeof activeShellCapability !== "string" ||
    capability !== activeShellCapability
  ) {
    throw new BorgBridgeError("forbidden", "Renderer shell capability is invalid");
  }
}

const bridge = Object.freeze({
  command: Object.freeze({
    invoke: async (id: string, input: unknown) =>
      unwrap(await ipcRenderer.invoke("borg:command:invoke", { id, input }) as IpcResult),
    provides: (id: string) =>
      invokeKernel("command.provides", { id }),
  }),
  events: Object.freeze({
    subscribe: async (
      capability: string,
      eventId: string,
      listener: (payload: unknown, envelope: BusEnvelope) => void,
    ): Promise<(() => void)> => {
      let subscriptionId: string | undefined;
      const pending: {
        readonly subscriptionId?: unknown;
        readonly payload?: unknown;
        readonly envelope: BusEnvelope;
      }[] = [];
      const wrapped = (
        _event: IpcRendererEvent,
        delivery: {
          readonly subscriptionId?: unknown;
          readonly payload?: unknown;
          readonly envelope: BusEnvelope;
        },
      ): void => {
        if (subscriptionId === undefined) {
          pending.push(delivery);
        } else if (delivery?.subscriptionId === subscriptionId) {
          listener(delivery.payload, delivery.envelope);
        }
      };
      ipcRenderer.on("borg:event:deliver", wrapped);
      try {
        subscriptionId = await invokeKernel("events.subscribe", { capability, eventId });
        for (const delivery of pending) {
          if (
            delivery &&
            typeof delivery === "object" &&
            (
              delivery as {
                readonly subscriptionId?: unknown;
              }
            ).subscriptionId === subscriptionId
          ) {
            listener(
              (delivery as { readonly payload?: unknown }).payload,
              delivery.envelope,
            );
          }
        }
      } catch (error) {
        ipcRenderer.removeListener("borg:event:deliver", wrapped);
        throw error;
      }
      return () => {
        ipcRenderer.removeListener("borg:event:deliver", wrapped);
        if (subscriptionId) {
          void invokeKernel("events.unsubscribe", { capability, subscriptionId }).catch(() => undefined);
        }
      };
    },
  }),
  kernel: Object.freeze({
    bootstrap: async () => {
      const snapshot = unwrap(
        await ipcRenderer.invoke("borg:kernel:bootstrap") as IpcResult<BootstrapSnapshot>,
      );
      if (typeof snapshot.shellCapability === "string") {
        activeShellCapability = snapshot.shellCapability;
      }
      return snapshot;
    },
  }),
  config: Object.freeze({
    get: (capability: string) =>
      invokeKernel("config.get", { capability }),
    update: (
      capability: string,
      patch: Readonly<Record<string, unknown>>,
    ) =>
      invokeKernel("config.update", { capability, patch }),
  }),
  secrets: Object.freeze({
    has: (capability: string, key: string) =>
      invokeKernel("secrets.has", { capability, key }),
    set: (capability: string, key: string, value: string) =>
      invokeKernel("secrets.set", { capability, key, value }),
    delete: (capability: string, key: string) =>
      invokeKernel("secrets.delete", { capability, key }),
  }),
  notifications: Object.freeze({
    show: (capability: string, request: KernelArgs<"notifications.show">["request"]) =>
      invokeKernel("notifications.show", { capability, request }),
    subscribe: (
      capability: string,
      listener: (notification: KernelNotification) => void,
    ): (() => void) => {
      assertShellCapability(capability);
      const wrapped = (_event: IpcRendererEvent, notification: KernelNotification): void => {
        listener(notification);
      };
      ipcRenderer.on("borg:notification", wrapped);
      return () => {
        ipcRenderer.removeListener("borg:notification", wrapped);
      };
    },
  }),
  setup: Object.freeze({
    complete: (capability: string) => {
      assertShellCapability(capability);
      return invokeKernel("setup.complete", { capability });
    },
  }),
  plugins: Object.freeze({
    list: (capability: string) => {
      assertShellCapability(capability);
      return invokeKernel("plugins.list", { capability });
    },
    setEnabled: (
      capability: string,
      pluginId: string,
      enabled: boolean,
    ) => {
      assertShellCapability(capability);
      return invokeKernel("plugins.setEnabled", { capability, pluginId, enabled });
    },
  }),
  loops: Object.freeze({
    start: (capability: string, input: KernelArgs<"loops.start">["input"]) =>
      invokeKernel("loops.start", { capability, input }),
    get: (capability: string, runId: string) =>
      invokeKernel("loops.get", { capability, runId }),
    list: (capability: string) =>
      invokeKernel("loops.list", { capability }),
    subscribe: async (
      capability: string,
      runId: string,
      listener: (event: LoopEvent) => void,
    ): Promise<(() => void)> => {
      let subscriptionId: string | undefined;
      const pending: { readonly subscriptionId?: unknown; readonly event: LoopEvent }[] = [];
      const wrapped = (
        _event: IpcRendererEvent,
        payload: { readonly subscriptionId?: unknown; readonly event: LoopEvent },
      ): void => {
        if (subscriptionId === undefined) {
          pending.push(payload);
        } else if (payload?.subscriptionId === subscriptionId) {
          listener(payload.event);
        }
      };
      ipcRenderer.on("borg:loops:event", wrapped);
      try {
        subscriptionId = await invokeKernel("loops.subscribe", { capability, runId });
        for (const payload of pending) {
          if (payload?.subscriptionId === subscriptionId) listener(payload.event);
        }
      } catch (error) {
        ipcRenderer.removeListener("borg:loops:event", wrapped);
        throw error;
      }
      return () => {
        ipcRenderer.removeListener("borg:loops:event", wrapped);
        if (subscriptionId) {
          void invokeKernel("loops.unsubscribe", { capability, subscriptionId }).catch(() => undefined);
        }
      };
    },
    pause: (capability: string, runId: string) =>
      invokeKernel("loops.pause", { capability, runId }),
    resume: (capability: string, runId: string) =>
      invokeKernel("loops.resume", { capability, runId }),
    cancel: (capability: string, runId: string) =>
      invokeKernel("loops.cancel", { capability, runId }),
  }),
  interactions: Object.freeze({
    list: (capability: string) =>
      invokeKernel("interactions.list", { capability }),
    respond: (
      shellCapability: string,
      interactionId: string,
      response: KernelArgs<"interactions.respond">["response"],
    ) => {
      assertShellCapability(shellCapability);
      return invokeKernel("interactions.respond", { capability: shellCapability, interactionId, response });
    },
    subscribe: (
      shellCapability: string,
      listener: (pending: readonly PendingInteraction[]) => void,
    ): (() => void) => {
      assertShellCapability(shellCapability);
      const wrapped = (_event: IpcRendererEvent, pending: readonly PendingInteraction[]): void => {
        listener(pending);
      };
      ipcRenderer.on("borg:interactions", wrapped);
      return () => {
        ipcRenderer.removeListener("borg:interactions", wrapped);
      };
    },
  }),
  personas: Object.freeze({
    list: (capability: string, includeArchived = false) =>
      invokeKernel("personas.list", { capability, includeArchived }),
    get: (capability: string, personaId: string) =>
      invokeKernel("personas.get", { capability, personaId }),
    getDefault: (capability: string) =>
      invokeKernel("personas.getDefault", { capability }),
    setDefault: (
      capability: string,
      personaId: string,
    ) =>
      invokeKernel("personas.setDefault", { capability, personaId }),
    create: (capability: string, candidate: unknown) =>
      invokeKernel("personas.create", { capability, candidate }),
    update: (
      capability: string,
      personaId: string,
      patch: Readonly<Record<string, unknown>>,
    ) =>
      invokeKernel("personas.update", { capability, personaId, patch }),
  }),
  skills: Object.freeze({
    list: (capability: string, includeArchived = false) =>
      invokeKernel("skills.list", { capability, includeArchived }),
    get: (capability: string, skillId: string) =>
      invokeKernel("skills.get", { capability, skillId }),
    create: (capability: string, candidate: unknown) =>
      invokeKernel("skills.create", { capability, candidate }),
    update: (
      capability: string,
      skillId: string,
      patch: Readonly<Record<string, unknown>>,
    ) =>
      invokeKernel("skills.update", { capability, skillId, patch }),
    archive: (capability: string, skillId: string) =>
      invokeKernel("skills.archive", { capability, skillId }),
  }),
  models: Object.freeze({
    list: (capability: string) =>
      invokeKernel("models.list", { capability }),
  }),
  cost: Object.freeze({
    summary: (capability: string) =>
      invokeKernel("cost.summary", { capability }),
    subscribe: async (
      capability: string,
      listener: (summary: CostSummary) => void,
    ): Promise<(() => void)> => {
      let subscriptionId: string | undefined;
      const pending: { readonly subscriptionId?: unknown; readonly summary: CostSummary }[] = [];
      const wrapped = (
        _event: IpcRendererEvent,
        payload: {
          readonly subscriptionId?: unknown;
          readonly summary: CostSummary;
        },
      ): void => {
        if (subscriptionId === undefined) {
          pending.push(payload);
        } else if (payload?.subscriptionId === subscriptionId) {
          listener(payload.summary);
        }
      };
      ipcRenderer.on("borg:cost:summary", wrapped);
      try {
        subscriptionId = await invokeKernel("cost.subscribe", { capability });
        for (const payload of pending) {
          if (payload?.subscriptionId === subscriptionId) listener(payload.summary);
        }
      } catch (error) {
        ipcRenderer.removeListener("borg:cost:summary", wrapped);
        throw error;
      }
      return () => {
        ipcRenderer.removeListener("borg:cost:summary", wrapped);
        if (subscriptionId) {
          void invokeKernel("cost.unsubscribe", { capability, subscriptionId }).catch(() => undefined);
        }
      };
    },
  }),
  files: Object.freeze({
    getPathForFile: (file: File): string => webUtils.getPathForFile(file),
    startDrag: (
      capability: string,
      sessionId: string,
      relativePaths: readonly string[],
    ): void => {
      ipcRenderer.send("borg:files:startDrag", {
        capability,
        sessionId,
        relativePaths,
      });
    },
    copyWorkspaceFiles: (
      capability: string,
      sessionId: string,
      relativePaths: readonly string[],
    ) =>
      invokeKernel("files.copyWorkspaceFiles", { capability, sessionId, relativePaths: [...relativePaths] }),
    readClipboardPaths: (capability: string) =>
      invokeKernel("files.readClipboardPaths", { capability }),
    openWorkspaceFile: (
      capability: string,
      sessionId: string,
      path: string,
    ) =>
      invokeKernel("files.openWorkspaceFile", { capability, sessionId, path }),
    revealWorkspaceFile: (
      capability: string,
      sessionId: string,
      path: string,
    ) =>
      invokeKernel("files.revealWorkspaceFile", { capability, sessionId, path }),
  }),
  window: Object.freeze({
    hide: (capability: string) => {
      assertShellCapability(capability);
      return invokeKernel("window.hide", { capability });
    },
    show: (capability: string) => {
      assertShellCapability(capability);
      return invokeKernel("window.show", { capability });
    },
    quit: (capability: string) => {
      assertShellCapability(capability);
      return invokeKernel("window.quit", { capability });
    },
  }),
});

export type BorgRendererBridge = typeof bridge;

contextBridge.exposeInMainWorld("borg", bridge);
