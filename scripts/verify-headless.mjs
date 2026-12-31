import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { deployPackage } from "./deploy-desktop.mjs";

async function code(fromStage, dataDirectory) {
  const { createCodeKernel, runTask } = fromStage("@borg/distribution-borg-code/host");
  const kernel = createCodeKernel(dataDirectory);
  const subscription = kernel.interactions.subscribe((pending) => {
    for (const request of pending) {
      assert.equal(request.kind, "tool_approval");
      kernel.interactions.respond(request.id, { kind: "approval", decision: "allow", duration: "once" });
    }
  });
  try {
    await kernel.start();
    assertActive(kernel, fromStage("@borg/distribution-borg-code").codeDistribution);
    const { directory, result } = await runTask(kernel, "scenario:code");
    assert.equal(result.providerId, "borg.mock-llm");
    assert.equal(readFileSync(path.join(directory, "sum.js"), "utf8"), "export const sum = (a, b) => a + b;\n");
  } finally {
    await subscription.dispose();
    await kernel.stop();
  }
}

async function inbox(fromStage, dataDirectory) {
  const { createInboxKernel } = fromStage("@borg/distribution-borg-inbox/host");
  const { mockChannelSend } = fromStage("@borg/plugin-channel-mock/contract");
  const secrets = new Map();
  const kernel = createInboxKernel({ dataDirectory }, {
    kind: "os",
    async get(ns, key) { return secrets.get(ns + "/" + key); },
    async set(ns, key, value) { secrets.set(ns + "/" + key, value); },
    async has(ns, key) { return secrets.has(ns + "/" + key); },
    async delete(ns, key) { secrets.delete(ns + "/" + key); },
  });
  try {
    await kernel.start();
    assertActive(kernel, fromStage("@borg/distribution-borg-inbox").inboxDistribution);
    for (const [classification, status] of [["confidential", "denied"], ["public", "sent"]]) {
      const receipt = await kernel.bus.invoke(mockChannelSend, {
        classification, text: "Mock announcement", idempotencyKey: classification,
      });
      assert.equal(receipt.status, status);
      assert.deepEqual(kernel.interactions.listPending(), []);
    }
  } finally {
    await kernel.stop();
  }
}

function assertActive(kernel, distribution) {
  assert.deepEqual(
    [...kernel.plugins.getActivePluginIds()].sort(),
    distribution.plugins.map(({ id }) => id).sort(),
  );
}

for (const [name, verify] of [
  ["@borg/distribution-borg-code", code],
  ["@borg/distribution-borg-inbox", inbox],
]) {
  const root = mkdtempSync(path.join(tmpdir(), "borg-deploy-"));
  try {
    const stage = path.join(root, "app");
    deployPackage(name, stage);
    const fromStage = createRequire(path.join(stage, "package.json"));
    assert.ok(fromStage.resolve(`${name}/host`).startsWith(stage + path.sep));
    for (const entry of ["@borg/plugin-a2a/main", "@borg/plugin-graphs/main", "cytoscape"]) {
      assert.throws(() => fromStage.resolve(entry), { code: "MODULE_NOT_FOUND" });
    }
    await verify(fromStage, path.join(root, "profile"));
    console.log(`Verified deployed ${name}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
