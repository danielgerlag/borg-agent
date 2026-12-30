import { desktopModules } from "@borg/host-services";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  KERNEL_VERSION,
  createKernel,
  type Distribution,
  type Kernel,
} from "@borg-agent/kernel";
import { z, type Disposable } from "@borg-agent/plugin-sdk";
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  Notification,
  Tray,
  shell,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bundledMainPlugins } from "./bundled-plugins";
import { installEmbeddedContentProtocol } from "./embedded-content-protocol";
import { registerIpcBridge } from "./ipc";
import {
  argvRequestsUserDataDir,
  REFERENCE_DISTRIBUTION_ID,
  userDataDirectoryForDistribution,
} from "./user-data";

const startedAt = new Date().toISOString();
const shellCapability = randomUUID();
const hostRequire = createRequire(__filename);
const rendererFile = path.join(__dirname, "../renderer/index.html");
const rendererUrl = pathToFileURL(rendererFile).href;
const rendererRecoveryUrl = `data:text/html;charset=utf-8,${encodeURIComponent(`
  <main style="font-family:system-ui;background:#090b10;color:#f2f5f7;min-height:100vh;display:grid;place-items:center">
    <section><h1>Borg renderer unavailable</h1><p>Restart Borg to retry.</p></section>
  </main>
`)}`;
const setupSchema = z.object({
  secretBackend: z
    .string()
    .regex(/^[a-z0-9]+(?:[.-][a-z0-9-]+)+$/)
    .default(
      process.env.BORG_SECRET_BACKEND ??
        (process.env.BORG_E2E === "1"
          ? "borg.secrets.dev"
          : "borg.secrets.os"),
    ),
  wizardCompleted: z.boolean().default(false),
});

let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let kernel: Kernel | undefined;
let removeEmbeddedContentProtocol: (() => void) | undefined;
let removeIpcBridge: (() => Promise<void>) | undefined;
let notificationSubscription: Disposable | undefined;
let interactionSubscription: Disposable | undefined;
let loopSubscription: Disposable | undefined;
let pluginLifecycleSubscription: Disposable | undefined;
let setupSchemaRegistration: Disposable | undefined;
let startupRecovery: { readonly message: string } | undefined;
let windowServicesReady = false;
let pluginReloadPaused = 0;
let quitting = false;
let shutdownComplete = false;
let currentTrayMenuLabels: readonly string[] = [];
let currentTrayIconIsEmpty = true;
let currentTrayToolTip = "";
const BOTS_PLUGIN_ID = "borg.bots";

let currentPendingInteractions = 0;
let currentRunningLoops = 0;
let currentRunningBots = 0;

type SetupState = z.infer<typeof setupSchema>;

async function getSetupState(): Promise<SetupState> {
  if (!kernel) {
    throw new Error("Config facade is unavailable");
  }
  return setupSchema.parse(await kernel.config.get("system.setup"));
}

async function completeSetup(): Promise<SetupState> {
  if (!kernel) {
    throw new Error("Config facade is unavailable");
  }
  return setupSchema.parse(
    await kernel.config.update("system.setup", { wizardCompleted: true }),
  );
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (windowServicesReady) {
      mainWindow = createMainWindow();
      loadMainWindow(mainWindow);
    }
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  rebuildTrayMenu();
}

function hideMainWindow(): void {
  mainWindow?.hide();
  rebuildTrayMenu();
}

function refreshRunCounts(): void {
  currentRunningLoops = kernel?.loops.countLive() ?? 0;
  currentRunningBots = kernel?.loops.countLive(BOTS_PLUGIN_ID) ?? 0;
}

function rebuildTrayMenu(): void {
  if (!tray) {
    return;
  }

  const windowVisible = mainWindow?.isVisible() ?? false;
  const template: MenuItemConstructorOptions[] = [
    {
      label: "Show Borg",
      enabled: !windowVisible,
      click: showMainWindow,
    },
    {
      label: "Hide Borg",
      enabled: windowVisible,
      click: hideMainWindow,
    },
    { type: "separator" },
    {
      label: `Pending interactions: ${currentPendingInteractions}`,
      enabled: false,
    },
    {
      label: `Running tasks: ${currentRunningLoops}`,
      enabled: false,
    },
    {
      label: `Running bots: ${currentRunningBots}`,
      enabled: false,
    },
    { type: "separator" },
    {
      label: "Quit Borg",
      click: () => {
        void requestQuit();
      },
    },
  ];

  currentTrayMenuLabels = template.flatMap((item) =>
    typeof item.label === "string" ? [item.label] : [],
  );
  tray.setTitle(
    currentPendingInteractions > 0 ? String(currentPendingInteractions) : "",
  );
  // Tray titles only render on macOS; the tooltip carries the pending count on every platform.
  setTrayToolTip(
    tray,
    currentPendingInteractions > 0
      ? `Borg · ${currentPendingInteractions} pending`
      : "Borg",
  );
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function setTrayToolTip(target: Tray, toolTip: string): void {
  currentTrayToolTip = toolTip;
  target.setToolTip(toolTip);
}

function createTrayIcon(): NativeImage {
  const size = 18;
  const bitmap = Buffer.alloc(size * size * 4);
  const setPixel = (x: number, y: number): void => {
    if (x < 0 || x >= size || y < 0 || y >= size) {
      return;
    }
    const offset = (y * size + x) * 4;
    bitmap[offset] = 0;
    bitmap[offset + 1] = 0;
    bitmap[offset + 2] = 0;
    bitmap[offset + 3] = 255;
  };
  const drawLine = (fromX: number, fromY: number, toX: number, toY: number): void => {
    let x = fromX;
    let y = fromY;
    const deltaX = Math.abs(toX - fromX);
    const deltaY = -Math.abs(toY - fromY);
    const stepX = fromX < toX ? 1 : -1;
    const stepY = fromY < toY ? 1 : -1;
    let error = deltaX + deltaY;

    while (true) {
      setPixel(x, y);
      if (x === toX && y === toY) {
        break;
      }
      const doubledError = 2 * error;
      if (doubledError >= deltaY) {
        error += deltaY;
        x += stepX;
      }
      if (doubledError <= deltaX) {
        error += deltaX;
        y += stepY;
      }
    }
  };

  const points = [
    [9, 1],
    [15, 5],
    [15, 13],
    [9, 17],
    [3, 13],
    [3, 5],
  ] as const;
  for (let index = 0; index < points.length; index += 1) {
    const from = points[index];
    const to = points[(index + 1) % points.length];
    if (from && to) {
      drawLine(from[0], from[1], to[0], to[1]);
    }
  }
  for (let y = 7; y <= 11; y += 1) {
    for (let x = 7; x <= 11; x += 1) {
      if ((x - 9) ** 2 + (y - 9) ** 2 <= 5) {
        setPixel(x, y);
      }
    }
  }

  const icon = nativeImage.createFromBitmap(bitmap, {
    width: size,
    height: size,
    scaleFactor: 1,
  });
  icon.setTemplateImage(true);
  return icon;
}

function createTray(): void {
  const icon = createTrayIcon();
  currentTrayIconIsEmpty = icon.isEmpty();
  if (currentTrayIconIsEmpty) {
    throw new Error("Borg tray icon could not be created");
  }
  tray = new Tray(icon);
  setTrayToolTip(tray, "Borg");
  tray.on("click", () => {
    if (mainWindow?.isVisible()) {
      hideMainWindow();
    } else {
      showMainWindow();
    }
  });
  rebuildTrayMenu();
}

function createMainWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 600,
    show: false,
    title: "Borg",
    backgroundColor: "#090b10",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (url === window.webContents.getURL()) {
      return;
    }
    const devServer = process.env.BORG_RENDERER_URL;
    if (devServer) {
      const target = new URL(url);
      const expected = new URL(devServer.endsWith("/") ? devServer : `${devServer}/`);
      if (
        target.protocol === expected.protocol &&
        target.host === expected.host &&
        target.pathname === expected.pathname
      ) {
        return;
      }
    }
    event.preventDefault();
  });
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window.hide();
      rebuildTrayMenu();
    }
  });
  window.on("show", rebuildTrayMenu);
  window.on("hide", rebuildTrayMenu);
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = undefined;
    }
  });
  let rendererRestartCount = 0;
  window.webContents.on("render-process-gone", () => {
    if (quitting || window.isDestroyed()) {
      return;
    }
    rendererRestartCount += 1;
    if (rendererRestartCount <= 2) {
      window.webContents.reload();
    } else {
      void window.loadURL(rendererRecoveryUrl);
    }
  });
  window.once("ready-to-show", () => {
    window.show();
  });

  return window;
}

function isDistribution(value: unknown): value is Distribution {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as { id?: unknown; plugins?: unknown };
  return typeof record.id === "string" && Array.isArray(record.plugins);
}

function loadHostDistributions(): readonly Distribution[] {
  const manifest = JSON.parse(
    readFileSync(path.join(__dirname, "../../package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  const found = new Map<string, Distribution>();
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (!name.startsWith("@borg/distribution-")) {
      continue;
    }
    const loaded = hostRequire(name) as Record<string, unknown>;
    for (const value of Object.values(loaded)) {
      if (isDistribution(value) && !found.has(value.id)) {
        found.set(value.id, value);
      }
    }
  }
  return [...found.values()];
}

const hostDistributions = loadHostDistributions();

function hostDistribution(): Distribution {
  const requested = process.env.BORG_DISTRIBUTION ?? REFERENCE_DISTRIBUTION_ID;
  const match = hostDistributions.find((distribution) => distribution.id === requested);
  if (!match) {
    throw new Error(`Unknown Borg distribution ${requested}`);
  }
  return match;
}

function workspaceHash(): string | undefined {
  const requested = process.env.BORG_WORKSPACE;
  return requested !== undefined && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(requested)
    ? requested
    : undefined;
}

function loadMainWindow(window: BrowserWindow): void {
  const hash = workspaceHash();
  const devServer = process.env.BORG_RENDERER_URL;
  const loaded = devServer
    ? window.loadURL(
        `${devServer.endsWith("/") ? devServer : `${devServer}/`}${hash ? `#${hash}` : ""}`,
      )
    : hash === undefined
      ? window.loadFile(rendererFile)
      : window.loadFile(rendererFile, { hash });
  void loaded
    .catch(async (error: unknown) => {
      console.error("[renderer] failed to load application shell", error);
      await window.loadURL(rendererRecoveryUrl);
    });
}

function logKernelError(message: string, error: unknown): void {
  console.error(message, error);
}

async function requestQuit(): Promise<void> {
  if (quitting) {
    return;
  }

  quitting = true;
  setTimeout(() => {
    console.error("[kernel] graceful shutdown exceeded 5000ms; forcing exit");
    app.exit(0);
  }, 5_000);
  try {
    const window = mainWindow;
    if (window && !window.isDestroyed()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!window.isDestroyed()) {
            window.destroy();
          }
          resolve();
        }, 1_000);
        window.once("closed", () => {
          clearTimeout(timer);
          resolve();
        });
        window.close();
      });
    }
    await removeIpcBridge?.();
    await notificationSubscription?.dispose();
    await interactionSubscription?.dispose();
    await loopSubscription?.dispose();
    await pluginLifecycleSubscription?.dispose();
    try {
      await kernel?.stop();
    } catch (error) {
      // stop() still ran every teardown step; an AggregateError lists what failed. Keep quitting.
      logKernelError("[kernel] shutdown completed with errors", error);
    }
    await setupSchemaRegistration?.dispose();
  } finally {
    removeEmbeddedContentProtocol?.();
    shutdownComplete = true;
    tray?.destroy();
    setImmediate(() => {
      app.quit();
    });
  }
}

function installTestApi(): void {
  if (process.env.BORG_E2E !== "1") {
    return;
  }

  const testGlobal = globalThis as typeof globalThis & {
    __borgTest?: {
      showWindow(): void;
      hideWindow(): void;
      isWindowVisible(): boolean;
      activePluginIds(): readonly string[];
      disablePlugin(pluginId: string): Promise<void>;
      userDataPath(): string;
      trayMenuLabels(): readonly string[];
      trayTitle(): string;
      trayToolTip(): string;
      trayIconIsEmpty(): boolean;
    };
  };

  testGlobal.__borgTest = {
    showWindow: showMainWindow,
    hideWindow: hideMainWindow,
    isWindowVisible: () => mainWindow?.isVisible() ?? false,
    activePluginIds: () => kernel?.plugins.getActivePluginIds() ?? [],
    disablePlugin: async (pluginId) => kernel?.plugins.deactivate(pluginId),
    userDataPath: () => app.getPath("userData"),
    trayMenuLabels: () => currentTrayMenuLabels,
    trayTitle: () => tray?.getTitle() ?? "",
    trayToolTip: () => currentTrayToolTip,
    trayIconIsEmpty: () => currentTrayIconIsEmpty,
  };
}

const isolatedUserData = userDataDirectoryForDistribution({
  appData: app.getPath("appData"),
  distributionId: hostDistribution().id,
  explicitUserDataDir:
    app.commandLine.getSwitchValue("user-data-dir") !== "" ||
    argvRequestsUserDataDir(process.argv),
});
if (isolatedUserData !== undefined) {
  // setPath throws when the directory is missing, and the single-instance lock uses it.
  mkdirSync(isolatedUserData, { recursive: true });
  app.setPath("userData", isolatedUserData);
  app.setPath("sessionData", isolatedUserData);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showMainWindow);
  app.on("activate", showMainWindow);
  app.on("window-all-closed", () => {
    // The tray-resident kernel intentionally outlives its BrowserWindow visibility.
  });
  app.on("before-quit", (event) => {
    if (!shutdownComplete) {
      event.preventDefault();
      void requestQuit();
    }
  });

  void app.whenReady().then(async () => {
    removeEmbeddedContentProtocol = installEmbeddedContentProtocol();
    createTray();

    kernel = createKernel({
      modules: desktopModules,
      plugins: bundledMainPlugins,
      distribution: hostDistribution(),
      host: {
        dataDirectory: app.getPath("userData"),
        showOsNotification: (notification) => {
          if (Notification.isSupported()) {
            new Notification({
              title: notification.title,
              body: notification.body,
            }).show();
          }
        },
        openExternal: (url) => shell.openExternal(url),
        showWindow: showMainWindow,
        logError: logKernelError,
      },
      resolveSecretStore: async (config) => {
        setupSchemaRegistration = config.registerSchema(
          "system.setup",
          setupSchema,
        );
        const setup = setupSchema.parse(await config.get("system.setup"));
        await config.update("system.setup", {
          secretBackend: setup.secretBackend,
          wizardCompleted: setup.wizardCompleted,
        });
        return setup.secretBackend;
      },
    });
    pluginLifecycleSubscription = kernel.plugins.subscribe(() => {
      if (
        pluginReloadPaused === 0 &&
        windowServicesReady &&
        !quitting &&
        mainWindow &&
        !mainWindow.isDestroyed()
      ) {
        mainWindow.webContents.reload();
      }
    });

    try {
      await kernel.start();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      startupRecovery = { message };
      console.error("[kernel] persistence bootstrap failed", error);
    }

    mainWindow = createMainWindow();
    currentPendingInteractions = kernel.interactions.listPending().length;
    refreshRunCounts();
    rebuildTrayMenu();
    notificationSubscription = kernel.notifications.subscribe((notification) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("borg:notification", notification);
      }
    });
    interactionSubscription = kernel.interactions.subscribe((pending) => {
      currentPendingInteractions = pending.length;
      rebuildTrayMenu();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("borg:interactions", pending);
      }
    });
    loopSubscription = kernel.loops.subscribe(() => {
      refreshRunCounts();
      rebuildTrayMenu();
    });
    if (!kernel.personas || !kernel.costs) throw new Error("Desktop services unavailable");
    removeIpcBridge = registerIpcBridge({
      bus: kernel.bus,
      plugins: kernel.plugins,
      config: kernel.config,
      secrets: kernel.secrets,
      notifications: kernel.notifications,
      interactions: kernel.interactions,
      loops: kernel.loops,
      personas: kernel.personas,
      skills: kernel.skills,
      models: kernel.models,
      costs: kernel.costs,
      workspaces: kernel.workspaces,
      kernelVersion: KERNEL_VERSION,
      startedAt,
      shellCapability,
      rendererUrl,
      getRecovery: () => startupRecovery,
      getSetupState,
      completeSetup,
      getMainWindow: () => mainWindow,
      requestQuit: () => {
        void requestQuit();
      },
      runWithPausedPluginReload: async (operation) => {
        pluginReloadPaused += 1;
        try {
          return await operation();
        } finally {
          pluginReloadPaused -= 1;
        }
      },
    });
    installTestApi();
    windowServicesReady = true;
    loadMainWindow(mainWindow);
  });
}
