import { randomUUID } from "node:crypto";
import type { LoopRunSnapshot } from "@borg-agent/contracts";
import { createKernel, type Kernel } from "@borg-agent/kernel";
import { codeModules } from "./modules";
import { pluginSources } from "@borg/host-services/headless";
import { ollamaConnect } from "@borg/plugin-ollama/contract";
import { borg, dependencies } from "../package.json";
import { codeDistribution } from "../src";

export function createCodeKernel(dataDirectory: string) {
  return createKernel({
    distribution: codeDistribution,
    host: { dataDirectory },
    plugins: pluginSources(dependencies, require, borg.hostOnly),
    modules: codeModules,
    resolveSecretStore: async () => "borg.secrets.dev",
  });
}

export async function runTask(kernel: Kernel, prompt: string, ollamaModel?: string) {
  if (ollamaModel) await kernel.bus.invoke(ollamaConnect, {});
  const sessionId = randomUUID();
  const workspace = kernel.workspaces.allocate("kernel.loop", sessionId);
  const run = await kernel.loops.start({
    sessionId,
    prompt,
    ...(ollamaModel && { providerId: "borg.ollama", modelId: ollamaModel }),
    security: {
      kind: "root",
      subject: { kind: "coding-task", id: sessionId },
      classification: "internal",
      provenance: { kind: "plugin", id: codeDistribution.id },
      operationPrefix: `code/${sessionId}`,
    },
  });
  const result = await new Promise<LoopRunSnapshot>((resolve) => {
    function check(snapshot: LoopRunSnapshot) {
      if (snapshot.id !== run.id) return;
      if (["completed", "failed", "cancelled"].includes(snapshot.status)) {
        void subscription.dispose();
        resolve(snapshot);
      }
    }
    const subscription = kernel.loops.subscribe(check);
    check(kernel.loops.get(run.id)!);
  });
  if (result.status !== "completed") throw new Error(result.error ?? result.status);
  return { result, directory: workspace.rootPath };
}
