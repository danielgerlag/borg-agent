import { mockChannelSend } from "@borg/plugin-channel-mock/contract";
import type { SecretStoreProvider } from "@borg-agent/plugin-sdk/capabilities";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createInboxKernel } from "../host";
import { inboxDistribution } from "../src";

function testVault(): SecretStoreProvider {
  const secrets = new Map<string, string>();
  return {
    kind: "os",
    async get(namespace, key) { return secrets.get(namespace + "/" + key); },
    async set(namespace, key, value) { secrets.set(namespace + "/" + key, value); },
    async has(namespace, key) { return secrets.has(namespace + "/" + key); },
    async delete(namespace, key) { secrets.delete(namespace + "/" + key); },
  };
}

it("refuses plaintext development storage", () => {
  expect(() => createInboxKernel({ dataDirectory: "unused" }, {
    ...testVault(), kind: "development",
  })).toThrow(/OS secret store/);
});

it("blocks above-ceiling sends without prompting and permits public messages", async () => {
  const dataDirectory = mkdtempSync(path.join(tmpdir(), "borg-inbox-"));
  const kernel = createInboxKernel({ dataDirectory }, testVault());
  try {
    await kernel.start();
    expect([...kernel.plugins.getActivePluginIds()].sort()).toEqual(
      inboxDistribution.plugins.map(({ id }) => id).sort(),
    );
    const result = await kernel.bus.invoke(mockChannelSend, {
      text: "Quarterly report",
      classification: "confidential",
      idempotencyKey: "sensitive",
    });
    expect(result).toEqual({
      status: "denied", reasons: ["confidential data exceeds the public channel ceiling of public."],
    });
    expect(kernel.interactions.listPending()).toEqual([]);
    await expect(kernel.bus.invoke(mockChannelSend, {
      text: "Public announcement",
      classification: "public",
      idempotencyKey: "public",
    })).resolves.toMatchObject({ status: "sent" });
  } finally {
    await kernel.stop();
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});
