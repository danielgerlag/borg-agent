import { createRequire } from "node:module";
import path from "node:path";

export const projectRoot = path.resolve(__dirname, "../..");
export const desktopApp = path.join(projectRoot, "apps/desktop");
const fromDesktop = createRequire(path.join(desktopApp, "package.json"));
export const electronPath = fromDesktop("electron") as string;
