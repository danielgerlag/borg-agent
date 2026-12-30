import type { KernelNotification } from "@borg-agent/kernel";
import type { BorgRendererBridge } from "../preload";

declare global {
  type PluginCatalogEntry = Awaited<ReturnType<BorgRendererBridge["plugins"]["list"]>>[number];
  type RendererNotification = KernelNotification;

  interface Window {
    readonly borg: BorgRendererBridge;
  }
}
