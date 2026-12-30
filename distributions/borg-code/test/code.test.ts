import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createCodeKernel, runTask } from "../host";
import { codeDistribution } from "../src";

it("writes a source file in a private session through an approved mock tool call", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "borg-code-"));
  const kernel = createCodeKernel(directory);
  const approvals: string[] = [];
  const subscription = kernel.interactions.subscribe((pending) => {
    for (const request of pending) {
      approvals.push(request.kind);
      kernel.interactions.respond(request.id, { kind: "approval", decision: "allow", duration: "once" });
    }
  });
  try {
    await kernel.start();
    expect([...kernel.plugins.getActivePluginIds()].sort()).toEqual(
      codeDistribution.plugins.map(({ id }) => id).sort(),
    );
    const task = await runTask(kernel, "scenario:code");
    expect(approvals).toEqual(["tool_approval"]);
    expect(task.result).toMatchObject({ providerId: "borg.mock-llm", output: "Wrote sum.js" });
    expect(task.result.inputTokens).toBeGreaterThan(0);
    expect(readFileSync(path.join(task.directory, "sum.js"), "utf8")).toBe(
      "export const sum = (a, b) => a + b;\n",
    );
  } finally {
    await subscription.dispose();
    await kernel.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("denies CLI approvals without an interactive terminal", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "borg-code-cli-"));
  try {
    const cli = path.join(import.meta.dirname, "../dist/host/cli.js");
    const attempt = spawnSync(process.execPath, [cli, "scenario:code"], {
      env: { ...process.env, BORG_CODE_HOME: directory, BORG_OLLAMA_MODEL: "" },
      input: "y\n",
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(attempt.error).toBeUndefined();
    expect(attempt.status).toBe(1);
    expect(attempt.stderr).toContain("filesystem.write was denied");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

it("fails a requested Ollama connection without falling back to mock output", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "borg-code-ollama-"));
  const kernel = createCodeKernel(directory);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  try {
    await kernel.start();
    await expect(runTask(kernel, "hello", "missing")).rejects.toThrow(/Ollama/);
    expect(kernel.loops.list()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    await kernel.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
