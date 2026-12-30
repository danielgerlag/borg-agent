import { createRequire } from "node:module";
import path from "node:path";

// Resolve after the workspace build so a clean checkout can package the app.
export function desktopBranding() {
  const fromDesktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
  const name = "@borg/distribution-desktop";
  const { branding } = fromDesktop(name).desktopDistribution;
  if (!branding) throw new Error(`${name} must declare packaging metadata`);
  const directory = path.dirname(fromDesktop.resolve(`${name}/package.json`));
  return {
    ...branding,
    icon: branding.icon && path.resolve(directory, branding.icon),
    outputName: `${branding.appName}-darwin-${process.arch}`,
  };
}
