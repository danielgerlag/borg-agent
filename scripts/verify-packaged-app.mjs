import { desktopBranding } from "./desktop-branding.mjs";
import { deployDesktop } from "./deploy-desktop.mjs";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "@playwright/test";

const deploy = process.argv.includes("--deploy");
if (!deploy && process.platform !== "darwin") {
  throw new Error("The packaged app verifier must run on macOS");
}

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
function packagedExecutable() {
  const { appName, outputName } = desktopBranding();
  return path.join(
    projectRoot, ".package", "output", outputName, `${appName}.app`, "Contents", "MacOS", appName,
  );
}
const executablePath = deploy ? createRequire(import.meta.url)("electron") : packagedExecutable();
const profileDirectory = mkdtempSync(
  path.join(tmpdir(), "borg-packaged-smoke-"),
);
const environment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name, value]) => name !== "ELECTRON_RUN_AS_NODE" && value !== undefined,
  ),
);
environment.BORG_E2E = "1";
environment.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";

async function completeSetup(page) {
  await page.getByTestId("setup-welcome").waitFor();
  await page.getByTestId("setup-continue").click();

  const storageStatus = page.getByTestId("dev-secret-status");
  await storageStatus.waitFor();
  if (!(await storageStatus.textContent())?.includes("ready")) {
    await page.getByTestId("dev-secret-save").click();
    await storageStatus
      .filter({ hasText: "storage is ready" })
      .waitFor();
  }
  await page.getByTestId("setup-continue").click();

  const optionalSteps = [
    "openai-setup-step",
    "anthropic-setup-step",
    "azure-setup-step",
    "copilot-setup-step",
    "ollama-setup-step",
    "openrouter-setup-step",
  ];
  const personaStep = page.getByTestId("wizard-persona-step");
  const skipOptional = async (doneTestId) => {
    const done = page.getByTestId(doneTestId);
    let visible = done;
    for (const testId of optionalSteps) {
      visible = visible.or(page.getByTestId(testId));
    }
    await visible.waitFor();
    for (let remaining = optionalSteps.length + 1; remaining > 0; remaining -= 1) {
      if (await done.isVisible()) {
        return;
      }
      let skipped = false;
      for (const testId of optionalSteps) {
        if (await page.getByTestId(testId).isVisible()) {
          await page.getByTestId("setup-continue").click();
          skipped = true;
          break;
        }
      }
      if (!skipped) {
        return;
      }
    }
  };
  await skipOptional("wizard-persona-step");
  await personaStep.waitFor();
  await page.getByTestId("setup-continue").click();
  await skipOptional("setup-ready");
  await page.getByTestId("setup-complete").click();
  await page.getByTestId("chat-workspace").waitFor();
}

// Stage outside the workspace so a missing package cannot resolve from the repo.
const stage = deploy ? mkdtempSync(path.join(tmpdir(), "borg-deploy-")) : undefined;
let application;
try {
  if (stage) deployDesktop(stage);
  application = await electron.launch({
    executablePath,
    args: [...(stage ? [stage] : []), `--user-data-dir=${profileDirectory}`],
    env: environment,
  });
  const page = await application.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  if (stage) {
    const count = await application.evaluate(async ({ app }) => {
      const path = process.getBuiltinModule("node:path");
      const fromApp = process.getBuiltinModule("node:module").createRequire(
        path.join(app.getAppPath(), "package.json"),
      );
      const { bundledMainPlugins } = fromApp("./dist/main/bundled-plugins.js");
      for (const { manifest, loadMain } of bundledMainPlugins) {
        const resolved = fromApp.resolve(manifest.main);
        if (!resolved.startsWith(app.getAppPath() + path.sep)) {
          throw new Error(`Plugin resolved outside the deployment: ${resolved}`);
        }
        if ((await loadMain()).id !== manifest.id) {
          throw new Error(`Wrong deployed plugin for ${manifest.id}`);
        }
      }
      return bundledMainPlugins.length;
    });
    process.stdout.write(`Loaded ${count} deployed plugin entry points\n`);
  }
  await completeSetup(page);
  await page.getByTestId("workspace-view-tab-borg.graphs.operations").click();
  await page.getByTestId("graph-ops-build").click();
  await page.getByTestId("graph-create").click();
  await page.getByTestId("graph-node-option-manual").waitFor();
  if (!stage) {
    await page.screenshot({
      path: path.join(projectRoot, ".package", "packaged-smoke.png"),
    });
  }
  process.stdout.write(`${executablePath}\n`);
} finally {
  await application?.close();
  if (stage) rmSync(stage, { recursive: true, force: true });
  rmSync(profileDirectory, { recursive: true, force: true });
}
