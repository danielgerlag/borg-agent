import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Stage the same production tree for Electron Packager and the Linux smoke test. */
export function deployDesktop(directory) {
  execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", [
    "--config.inject-workspace-packages=true",
    "--filter",
    "@borg/desktop",
    "deploy",
    "--prod",
    "--node-linker=hoisted",
    directory,
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: "inherit",
  });
}
