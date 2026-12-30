import type { PluginCost, PluginPersonas } from "@borg-agent/plugin-sdk/capabilities";
import {
  CommandInvocationError,
  type CommandEventBus,
  type ConfigFacade,
  type InteractionService,
  type LoopManager,
  type ModelGateway,
  type NotificationService,
  type SkillService,
  type PluginManager,
  type SecretFacade,
  type WorkspaceService,
} from "@borg-agent/kernel";
import {
  BrowserWindow,
  ClipboardItem,
  clipboard,
  ipcMain,
  nativeImage,
  shell,
  type Event as ElectronEvent,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type NativeImage,
  type WebContents,
} from "electron";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  parseKernelCall,
  workspaceFiles,
  type BootstrapSnapshot,
  type IpcResult,
  type KernelMethod,
  type KernelReply,
  type SetupSnapshot,
} from "../ipc-contract";
import {
  GNOME_COPIED_FILES_TYPE,
  URI_LIST_TYPE,
  encodeFileUriList,
  encodeGnomeCopiedFiles,
  selectClipboardFilePaths,
} from "./native-file-clipboard";

const commandInvokeSchema = z.object({
  id: z.string().min(1),
  input: z.unknown(),
});

const DRAG_ICON_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function createDragIcon(): NativeImage {
  return nativeImage.createFromBuffer(DRAG_ICON_PNG).resize({
    width: 16,
    height: 16,
  });
}

async function clipboardPayloadText(
  item: InstanceType<typeof ClipboardItem>,
  type: string,
): Promise<string | undefined> {
  if (!item.types.includes(type)) {
    return undefined;
  }
  const payload = await item.getType(type);
  return payload instanceof Blob ? payload.text() : undefined;
}

async function writeNativeFileClipboard(
  nativePaths: readonly string[],
): Promise<void> {
  await clipboard.write([
    new ClipboardItem({
      [URI_LIST_TYPE]: encodeFileUriList(nativePaths),
      [GNOME_COPIED_FILES_TYPE]: encodeGnomeCopiedFiles(nativePaths),
    }),
  ]);
}

async function readNativeFileClipboard(): Promise<readonly string[]> {
  const items = await clipboard.read();
  let gnomeCopiedFiles: string | undefined;
  let uriList: string | undefined;
  for (const item of items) {
    gnomeCopiedFiles ??= await clipboardPayloadText(
      item,
      GNOME_COPIED_FILES_TYPE,
    );
    uriList ??= await clipboardPayloadText(item, URI_LIST_TYPE);
  }
  return selectClipboardFilePaths({ gnomeCopiedFiles, uriList });
}

function success<T>(value: T): IpcResult<T> {
  return { ok: true, value };
}

// The discriminant narrowed in each switch arm determines its only valid reply.
function reply<M extends KernelMethod>(_method: M, value: KernelReply<NoInfer<M>>): IpcResult {
  return success(value);
}

class AccessDenied extends Error {}

function failure(error: unknown): IpcResult<never> {
  if (error instanceof AccessDenied) {
    return { ok: false, error: { code: "forbidden", message: error.message } };
  }
  if (error instanceof z.ZodError) {
    const uuid = error.issues.some((issue) =>
      issue.code === "invalid_format" && issue.format === "uuid",
    );
    return {
      ok: false,
      error: { code: "invalid_input", message: uuid ? "Invalid UUID" : "Invalid kernel request" },
    };
  }
  // Backend and plugin errors can include user data, paths or credentials.
  const code = error instanceof CommandInvocationError ? error.code : "failed";
  return { ok: false, error: { code, message: "Kernel call failed" } };
}

function devRendererUrl(): URL | undefined {
  const devServer = process.env.BORG_RENDERER_URL;
  if (!devServer) {
    return undefined;
  }
  return new URL(devServer.endsWith("/") ? devServer : `${devServer}/`);
}

function sameDocument(left: URL, right: URL): boolean {
  return (
    left.protocol === right.protocol &&
    left.host === right.host &&
    left.pathname === right.pathname
  );
}

function assertTrustedSender(
  event: IpcMainInvokeEvent | IpcMainEvent,
  getMainWindow: () => BrowserWindow | undefined,
  rendererUrl: string,
): void {
  const window = getMainWindow();
  if (
    !window ||
    event.sender !== window.webContents ||
    !event.senderFrame ||
    event.senderFrame !== window.webContents.mainFrame
  ) {
    throw new AccessDenied("IPC request did not originate from the Borg main frame");
  }
  const senderUrl = new URL(event.senderFrame.url);
  const accepted = [new URL(rendererUrl)];
  const devUrl = devRendererUrl();
  if (devUrl) {
    accepted.push(devUrl);
  }
  if (!accepted.some((expected) => sameDocument(senderUrl, expected))) {
    throw new AccessDenied("IPC request did not originate from the Borg main frame");
  }
}

function resolveUiPlugin(
  plugins: PluginManager,
  capability: string,
  permission?: string,
): string {
  const pluginId = plugins.resolveUiCapability(capability);
  if (!pluginId) {
    throw new AccessDenied("Renderer plugin capability is invalid or expired");
  }
  if (permission && !plugins.hasPermission(pluginId, permission)) {
    throw new AccessDenied("Renderer plugin lacks the required permission");
  }
  return pluginId;
}

export interface IpcBridgeOptions {
  readonly bus: CommandEventBus;
  readonly plugins: PluginManager;
  readonly config: ConfigFacade;
  readonly secrets: SecretFacade;
  readonly notifications: NotificationService;
  readonly interactions: InteractionService;
  readonly loops: LoopManager;
  readonly personas: PluginPersonas;
  readonly skills: SkillService;
  readonly models: ModelGateway;
  readonly costs: PluginCost;
  readonly workspaces: WorkspaceService;
  readonly kernelVersion: string;
  readonly startedAt: string;
  readonly shellCapability: string;
  readonly rendererUrl: string;
  getSetupState(): Promise<SetupSnapshot>;
  getRecovery(): { readonly message: string } | undefined;
  completeSetup(): Promise<SetupSnapshot>;
  getMainWindow(): BrowserWindow | undefined;
  requestQuit(): void;
  runWithPausedPluginReload<T>(operation: () => Promise<T>): Promise<T>;
}

export function registerIpcBridge(options: IpcBridgeOptions): () => Promise<void> {
  let bootstrapConsumedBy: number | undefined;
  let activeCalls = 0;
  const drainWaiters = new Set<() => void>();
  const rendererCommandControllers = new Set<AbortController>();
  const loopSubscriptions = new Map<
    string,
    {
      readonly senderId: number;
      readonly pluginId: string;
      readonly dispose: () => void;
    }
  >();
  const eventSubscriptions = new Map<
    string,
    {
      readonly senderId: number;
      readonly pluginId: string;
      readonly dispose: () => void;
    }
  >();
  const costSubscriptions = new Map<
    string,
    {
      readonly senderId: number;
      readonly pluginId: string;
      readonly dispose: () => void;
    }
  >();
  const observedSenderIds = new Set<number>();
  const disposeLoopSubscriptions = (senderId?: number): void => {
    for (const [subscriptionId, subscription] of loopSubscriptions) {
      if (senderId === undefined || subscription.senderId === senderId) {
        subscription.dispose();
        loopSubscriptions.delete(subscriptionId);
      }
    }
  };
  const disposeEventSubscriptions = (senderId?: number): void => {
    for (const [subscriptionId, subscription] of eventSubscriptions) {
      if (senderId === undefined || subscription.senderId === senderId) {
        subscription.dispose();
        eventSubscriptions.delete(subscriptionId);
      }
    }
  };
  const disposeCostSubscriptions = (senderId?: number): void => {
    for (const [subscriptionId, subscription] of costSubscriptions) {
      if (senderId === undefined || subscription.senderId === senderId) {
        subscription.dispose();
        costSubscriptions.delete(subscriptionId);
      }
    }
  };
  const observeSender = (sender: WebContents): void => {
    if (observedSenderIds.has(sender.id)) {
      return;
    }
    observedSenderIds.add(sender.id);
    sender.once("destroyed", () => {
      observedSenderIds.delete(sender.id);
      disposeLoopSubscriptions(sender.id);
      disposeEventSubscriptions(sender.id);
      disposeCostSubscriptions(sender.id);
      if (bootstrapConsumedBy === sender.id) {
        bootstrapConsumedBy = undefined;
      }
      cancelRendererCommands("Renderer was destroyed");
    });
  };
  const cancelRendererCommands = (reason: string): void => {
    for (const controller of rendererCommandControllers) {
      controller.abort(new Error(reason));
    }
  };
  const track = async <T>(operation: () => Promise<T>): Promise<T> => {
    activeCalls += 1;
    try {
      return await operation();
    } finally {
      activeCalls -= 1;
      if (activeCalls === 0) {
        for (const resolve of drainWaiters) {
          resolve();
        }
        drainWaiters.clear();
      }
    }
  };

  ipcMain.handle(
    "borg:command:invoke",
    (event, payload): Promise<IpcResult> =>
      track(async () => {
        const controller = new AbortController();
        const onDestroyed = (): void => {
          controller.abort(new Error("Renderer was destroyed"));
        };
        try {
          assertTrustedSender(event, options.getMainWindow, options.rendererUrl);
          observeSender(event.sender);
          const request = commandInvokeSchema.parse(payload);
          rendererCommandControllers.add(controller);
          event.sender.once("destroyed", onDestroyed);
          return success(
            await options.bus.invokeById(request.id, request.input, {
              signal: controller.signal,
              source: {
                kind: "renderer",
                id: String(event.sender.id),
              },
            }),
          );
        } catch (error) {
          return failure(error);
        } finally {
          rendererCommandControllers.delete(controller);
          event.sender.removeListener("destroyed", onDestroyed);
        }
      }),
  );

  ipcMain.handle("borg:kernel:bootstrap", (event): Promise<IpcResult> =>
    track(async () => {
      try {
      assertTrustedSender(event, options.getMainWindow, options.rendererUrl);
      observeSender(event.sender);
      if (bootstrapConsumedBy === event.sender.id) {
        throw new AccessDenied("Renderer bootstrap capability has already been consumed");
      }
      bootstrapConsumedBy = event.sender.id;
      const sender = event.sender;
      const resetBootstrap = (
        _navigationEvent: ElectronEvent,
        _url: string,
        _httpResponseCode: number,
        _httpStatusText: string,
        isMainFrame: boolean,
      ): void => {
        if (
          isMainFrame &&
          bootstrapConsumedBy === sender.id
        ) {
          cancelRendererCommands("Renderer navigated");
          disposeLoopSubscriptions(sender.id);
          disposeEventSubscriptions(sender.id);
          bootstrapConsumedBy = undefined;
          sender.removeListener("did-frame-navigate", resetBootstrap);
        }
      };
      sender.on("did-frame-navigate", resetBootstrap);
      const recovery = options.getRecovery();
      return success<BootstrapSnapshot>({
        kernelVersion: options.kernelVersion,
        startedAt: options.startedAt,
        activePluginIds: options.plugins.getActivePluginIds(),
        activePlugins: options.plugins.getActivePluginMetadata(),
        plugins: options.plugins.getRecords(),
        setup: recovery
          ? { secretBackend: "unavailable", wizardCompleted: false }
          : await options.getSetupState(),
        shellCapability: options.shellCapability,
        recovery,
        pendingInteractions: options.interactions.listPending(),
      });
      } catch (error) {
        return failure(error);
      }
    }),
  );

  ipcMain.handle("borg:kernel:call", (event, payload): Promise<IpcResult> =>
    track(async () => {
      try {
      assertTrustedSender(event, options.getMainWindow, options.rendererUrl);
      observeSender(event.sender);
      const request = parseKernelCall(payload);

      switch (request.method) {
        case "command.provides":
          return reply(request.method, options.bus.provides(request.args.id));
        case "window.hide":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          options.getMainWindow()?.hide();
          return reply(request.method, true);
        case "window.show":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          options.getMainWindow()?.show();
          options.getMainWindow()?.focus();
          return reply(request.method, true);
        case "window.quit":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          setImmediate(options.requestQuit);
          return reply(request.method, true);
        case "config.get": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
          );
          return reply(request.method, await options.config.get(pluginId));
        }
        case "config.update": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
          );
          return reply(
            request.method,
            await options.config.update(pluginId, request.args.patch),
          );
        }
        case "secrets.has": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "secrets:read",
          );
          return reply(request.method, await options.secrets.has(pluginId, request.args.key));
        }
        case "secrets.set": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "secrets:write",
          );
          await options.secrets.set(
            pluginId,
            request.args.key,
            request.args.value,
          );
          return reply(request.method, true);
        }
        case "secrets.delete": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "secrets:write",
          );
          await options.secrets.delete(pluginId, request.args.key);
          return reply(request.method, true);
        }
        case "notifications.show": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "notifications:send",
          );
          await options.notifications.notify(
            pluginId,
            request.args.request,
          );
          return reply(request.method, true);
        }
        case "setup.complete":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          return reply(request.method, await options.completeSetup());
        case "plugins.list":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          return reply(request.method, options.plugins.listCatalog());
        case "plugins.setEnabled":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          return reply(
            request.method,
            await options.runWithPausedPluginReload(() =>
              options.plugins.setEnabled(
                request.args.pluginId,
                request.args.enabled,
              ),
            ),
          );
        case "loops.start": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          return reply(request.method, await options.loops.start(request.args.input, pluginId));
        }
        case "loops.get": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          return reply(request.method, options.loops.get(request.args.runId, pluginId));
        }
        case "loops.list": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          return reply(request.method, options.loops.list(pluginId));
        }
        case "loops.subscribe": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          const subscriptionId = randomUUID();
          const sender = event.sender;
          const subscription = options.loops.subscribeRun(
            request.args.runId,
            pluginId,
            (loopEvent) => {
              if (!sender.isDestroyed()) {
                sender.send("borg:loops:event", {
                  subscriptionId,
                  event: loopEvent,
                });
              }
            },
          );
          loopSubscriptions.set(subscriptionId, {
            senderId: sender.id,
            pluginId,
            dispose: () => subscription.dispose(),
          });
          return reply(request.method, subscriptionId);
        }
        case "loops.unsubscribe": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          const subscription = loopSubscriptions.get(
            request.args.subscriptionId,
          );
          if (
            !subscription ||
            subscription.senderId !== event.sender.id ||
            subscription.pluginId !== pluginId
          ) {
            return reply(request.method, false);
          }
          subscription.dispose();
          loopSubscriptions.delete(request.args.subscriptionId);
          return reply(request.method, true);
        }
        case "loops.cancel": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          return reply(request.method, options.loops.cancel(request.args.runId, pluginId));
        }
        case "loops.pause":
        case "loops.resume": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "loops.start",
          );
          return reply(
            request.method,
            request.method === "loops.pause"
              ? options.loops.pause(request.args.runId, pluginId)
              : options.loops.resume(request.args.runId, pluginId),
          );
        }
        case "interactions.list":
          if (request.args.capability !== options.shellCapability) {
            const pluginId = resolveUiPlugin(
              options.plugins,
              request.args.capability,
              "interactions.read",
            );
            return reply(
              request.method,
              options.interactions
                .listPending()
                .filter(({ source }) => source.pluginId === pluginId),
            );
          }
          return reply(request.method, options.interactions.listPending());
        case "interactions.respond":
          if (request.args.capability !== options.shellCapability) {
            throw new AccessDenied("Renderer shell capability is invalid");
          }
          return reply(
            request.method,
            options.interactions.respond(
              request.args.interactionId,
              request.args.response,
            ),
          );
        case "personas.list": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.read",
          );
          return reply(
            request.method,
            options.personas.list(request.args.includeArchived === true),
          );
        }
        case "personas.get": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.read",
          );
          return reply(request.method, options.personas.get(request.args.personaId));
        }
        case "personas.getDefault": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.read",
          );
          return reply(request.method, options.personas.getDefault());
        }
        case "personas.setDefault": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.write",
          );
          return reply(
            request.method,
            await options.personas.setDefault(request.args.personaId),
          );
        }
        case "personas.create": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.write",
          );
          return reply(request.method, await options.personas.create(request.args.candidate));
        }
        case "personas.update": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.write",
          );
          return reply(
            request.method,
            await options.personas.update(
              request.args.personaId,
              request.args.patch,
            ),
          );
        }
        case "skills.list": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.read",
          );
          return reply(
            request.method,
            options.skills.list(request.args.includeArchived === true),
          );
        }
        case "skills.get": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.read",
          );
          return reply(request.method, options.skills.get(request.args.skillId));
        }
        case "skills.create": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.write",
          );
          return reply(request.method, await options.skills.create(request.args.candidate));
        }
        case "skills.update": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.write",
          );
          return reply(
            request.method,
            await options.skills.update(
              request.args.skillId,
              request.args.patch,
            ),
          );
        }
        case "skills.archive": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "personas.write",
          );
          await options.skills.archive(request.args.skillId);
          return reply(request.method, undefined);
        }
        case "events.subscribe": {
          if (!options.plugins.hasDeclaredEvent(request.args.eventId)) {
            throw new AccessDenied("Event is unavailable");
          }
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
          );
          const sender = event.sender;
          const subscriptionId = randomUUID();
          const subscription = options.bus.onById(
            pluginId,
            request.args.eventId,
            (payload, envelope) => {
              if (!sender.isDestroyed()) {
                sender.send("borg:event:deliver", {
                  subscriptionId,
                  payload,
                  envelope,
                });
              }
            },
          );
          eventSubscriptions.set(subscriptionId, {
            senderId: sender.id,
            pluginId,
            dispose: () => subscription.dispose(),
          });
          return reply(request.method, subscriptionId);
        }
        case "events.unsubscribe": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
          );
          const subscription = eventSubscriptions.get(
            request.args.subscriptionId,
          );
          if (
            !subscription ||
            subscription.senderId !== event.sender.id ||
            subscription.pluginId !== pluginId
          ) {
            return reply(request.method, false);
          }
          subscription.dispose();
          eventSubscriptions.delete(request.args.subscriptionId);
          return reply(request.method, true);
        }
        case "models.list": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "models.read",
          );
          return reply(request.method, options.models.listModels());
        }
        case "cost.summary": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "cost.read",
          );
          return reply(request.method, options.costs.summary());
        }
        case "cost.subscribe": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "cost.read",
          );
          const subscriptionId = randomUUID();
          const sender = event.sender;
          const subscription = options.costs.subscribe((summary) => {
            if (!sender.isDestroyed()) {
              sender.send("borg:cost:summary", {
                subscriptionId,
                summary,
              });
            }
          });
          costSubscriptions.set(subscriptionId, {
            senderId: sender.id,
            pluginId,
            dispose: () => subscription.dispose(),
          });
          return reply(request.method, subscriptionId);
        }
        case "cost.unsubscribe": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "cost.read",
          );
          const subscription = costSubscriptions.get(
            request.args.subscriptionId,
          );
          if (
            !subscription ||
            subscription.senderId !== event.sender.id ||
            subscription.pluginId !== pluginId
          ) {
            return reply(request.method, false);
          }
          subscription.dispose();
          costSubscriptions.delete(request.args.subscriptionId);
          return reply(request.method, true);
        }
        case "files.copyWorkspaceFiles": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "workspace.manage",
          );
          const nativePaths = request.args.relativePaths.map((relativePath) =>
            options.workspaces.resolveNativePath(
              pluginId,
              request.args.sessionId,
              relativePath,
            ),
          );
          await writeNativeFileClipboard(nativePaths);
          return reply(request.method, true);
        }
        case "files.readClipboardPaths": {
          resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "workspace.manage",
          );
          return reply(request.method, await readNativeFileClipboard());
        }
        case "files.openWorkspaceFile": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "workspace.manage",
          );
          const nativePath = options.workspaces.resolveNativePath(
            pluginId,
            request.args.sessionId,
            request.args.path,
          );
          const openError = await shell.openPath(nativePath);
          if (openError.length > 0) {
            throw new Error(openError);
          }
          return reply(request.method, true);
        }
        case "files.revealWorkspaceFile": {
          const pluginId = resolveUiPlugin(
            options.plugins,
            request.args.capability,
            "workspace.manage",
          );
          shell.showItemInFolder(
            options.workspaces.resolveNativePath(
              pluginId,
              request.args.sessionId,
              request.args.path,
            ),
          );
          return reply(request.method, true);
        }
        default:
          request satisfies never;
          throw new Error("Unhandled kernel method");
      }
      } catch (error) {
        return failure(error);
      }
    }),
  );

  const onStartDrag = (event: IpcMainEvent, payload: unknown): void => {
    try {
      assertTrustedSender(event, options.getMainWindow, options.rendererUrl);
      observeSender(event.sender);
      const request = workspaceFiles.parse(payload);
      const pluginId = resolveUiPlugin(
        options.plugins,
        request.capability,
        "workspace.manage",
      );
      const files = request.relativePaths.map((relativePath) =>
        options.workspaces.resolveNativePath(
          pluginId,
          request.sessionId,
          relativePath,
        ),
      );
      const first = files[0];
      if (!first) {
        return;
      }
      event.sender.startDrag({
        file: first,
        files,
        icon: createDragIcon(),
      });
    } catch (error) {
      console.error("[desktop] startDrag failed", error);
    }
  };
  ipcMain.on("borg:files:startDrag", onStartDrag);

  return async () => {
    ipcMain.removeListener("borg:files:startDrag", onStartDrag);
    ipcMain.removeHandler("borg:command:invoke");
    ipcMain.removeHandler("borg:kernel:bootstrap");
    ipcMain.removeHandler("borg:kernel:call");
    cancelRendererCommands("IPC bridge is shutting down");
    disposeLoopSubscriptions();
    disposeEventSubscriptions();
    disposeCostSubscriptions();
    if (activeCalls > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          drainWaiters.add(resolve);
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.error("[kernel] IPC drain exceeded 5000ms");
            resolve();
          }, 5_000);
        }),
      ]);
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
}
