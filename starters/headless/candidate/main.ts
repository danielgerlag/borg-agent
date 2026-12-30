import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loopStartInputSchema } from "@borg-agent/contracts";
import { createKernel, defineDistribution } from "@borg-agent/kernel";
import { defineTool, z } from "@borg-agent/plugin-sdk";
import { memoryConfigSource, memorySecretSource, sourceFor } from "./plugins.js";

const assistant = sourceFor({
  id: "starter.assistant",
  version: "0.1.0",
  engines: { borg: "^0.2.0" },
  permissions: ["models.register", "tools.register"],
  contributes: { kinds: ["llmProvider", "tool"] },
  activate(context) {
    context.tools.register(defineTool({
      id: "starter.greet",
      description: "Greet a visitor by name",
      input: z.object({ name: z.string() }),
      output: z.object({ message: z.string() }),
      approval: "auto",
      sideEffect: false,
      execute: ({ name }) => ({ message: `Hello, ${name}!` }),
    }));
    // A scripted provider exercises the same dispatch path without sending data.
    context.models.registerProvider({
      id: "starter.assistant",
      models: ["offline"],
      egress: { kind: "local", capacity: "local-only" },
      async complete(request, permit) {
        const tool = request.messages.find((message) => message.role === "tool");
        const content = tool?.content;
        if (content !== undefined && typeof content !== "string") throw new Error("Expected a text tool result");
        await permit.commit();
        const usage = { inputTokens: 1, outputTokens: 1 };
        if (content !== undefined) return { content, usage };
        return {
          toolCalls: [{ id: "greeting", name: "starter.greet", input: { name: "Borg" } }],
          usage,
        };
      },
    });
  },
});

const distribution = defineDistribution({
  id: "starter.headless",
  name: "Headless starter",
  version: "0.1.0",
  kernel: "^0.2.0",
  plugins: ["starter.config", "starter.secrets", "starter.assistant"],
  defaults: { models: ["starter.assistant:offline"] },
});

async function main() {
  const dataDirectory = await mkdtemp(join(tmpdir(), "borg-starter-"));
  const kernel = createKernel({
    distribution,
    host: { dataDirectory },
    modules: () => ({
      strategies: [{
        id: "greet",
        useTools: true,
        decide: (_turn, result) => result.toolCallCount ? "tools" : "finish",
      }],
    }),
    plugins: [memoryConfigSource(), memorySecretSource(), assistant],
    resolveSecretStore: async () => "starter.secrets",
  });
  try {
    await kernel.start();
    const run = await kernel.loops.start(loopStartInputSchema.parse({
      prompt: "Greet Borg",
      strategyId: "greet",
      providerId: "starter.assistant",
      modelId: "offline",
      allowedTools: ["starter.greet"],
      security: {
        kind: "root",
        subject: { kind: "starter", id: "hello" },
        classification: "internal",
        provenance: { kind: "plugin", id: "starter.assistant" },
        operationPrefix: "starter/hello",
      },
    }));
    const timeout = AbortSignal.timeout(10000);
    for (;;) {
      const state = kernel.loops.get(run.id);
      if (!state || state.status === "failed" || state.status === "cancelled") {
        throw new Error(state?.error ?? "Run stopped unexpectedly");
      }
      if (state.status === "completed") {
        const result = JSON.parse(state.output ?? "null");
        assert.deepEqual(result, { message: "Hello, Borg!" });
        console.log(result.message);
        return;
      }
      await delay(25, undefined, { signal: timeout });
    }
  } finally {
    await kernel.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  }
}

void main();
