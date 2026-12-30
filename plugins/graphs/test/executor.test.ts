import { chatAppend } from "@borg/plugin-chat/contract";
import { archiveKey, summaryWrites } from "../src/history";
import { createFakePluginContext } from "@borg-agent/plugin-sdk/testing";
import {
  executionIdSchema,
  modelOperationKeySchema,
  type ExecutionId,
  type ModelCompletionResult,
} from "@borg-agent/contracts";
import { feedbackAsk } from "@borg/plugin-feedback/contract";
import {
  graphDefinitionSaved,
  graphDefinitionSchema,
  graphInstanceCompleted,
  graphInstanceFailed,
  graphInstanceStarted,
  graphInstanceUpdated,
  graphStepCompleted,
  type GraphDefinition,
} from "../src/contract";
import {
  IndeterminateModelCallError,
  z,
  type JsonValue,
  type LlmProviderContribution,
  type PluginContext,
  type PluginModels,
  type ProviderEgress,
} from "@borg-agent/plugin-sdk";
import type { PluginExecutions } from "@borg-agent/plugin-sdk/capabilities";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSecurityRuntime } from "../../../packages/kernel/test/security-runtime";
import {
  GraphEngine,
  validateGraphDefinition,
} from "../src/executor";
import {
  createGraphHarness as createBaseGraphHarness,
  linearDefinition,
} from "./harness";

const GRAPH_LAUNCH_SECURITY = {
  kind: "root",
  classification: "internal",
  provenance: {
    kind: "plugin",
    id: "graph-executor-test",
  },
} satisfies Parameters<GraphEngine["launch"]>[0]["security"];

const MODEL_PROVIDER_ID = "borg.mock-llm";
const MODEL_ID = "mock:scripted";
const GRAPH_PLUGIN_ID = "borg.graphs";
const MODEL_PRINCIPAL = {
  ownerPluginId: GRAPH_PLUGIN_ID,
  feature: "graph_prompt",
};
const LOCAL_MODEL_EGRESS = {
  kind: "local",
  capacity: "local-only",
} satisfies ProviderEgress;

function modelNodeSegment(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = normalized.slice(0, 48) || "node";
  return `${prefix}-${createHash("sha256")
    .update(value)
    .digest("hex")
    .slice(0, 12)}`;
}

let securityRuntime = createSecurityRuntime();
const executionIdsBySubject = new Map<string, ExecutionId>();

function executionSubjectKey(kind: string, id: string): string {
  return `${kind}\u0000${id}`;
}

const bindExecution = vi.fn(
  async (intent: Parameters<PluginExecutions["bind"]>[0]) => {
    const binding = await securityRuntime.executions.bind(
      GRAPH_PLUGIN_ID,
      intent,
      intent.mode === "resume" ? "detached" : "merge_to_parent",
    );
    if (intent.mode !== "resume") {
      executionIdsBySubject.set(
        executionSubjectKey(intent.subject.kind, intent.subject.id),
        binding.id,
      );
    }
    return binding;
  },
);

const grantExecution = vi.fn(async (executionId: ExecutionId) => {
  await securityRuntime.executions.snapshot(
    GRAPH_PLUGIN_ID,
    executionId,
  );
  return securityRuntime.executions.createParentGrant({
    parentExecutionId: executionId,
    granteePluginId: GRAPH_PLUGIN_ID,
  });
});

const testExecutions: PluginExecutions = {
  bind: bindExecution,
  grant: grantExecution,
};

async function executionFor(kind: string, id: string) {
  const executionId = executionIdsBySubject.get(
    executionSubjectKey(kind, id),
  );
  if (!executionId) {
    throw new Error(`Execution ${kind}/${id} is unavailable`);
  }
  return securityRuntime.executions.summary(
    GRAPH_PLUGIN_ID,
    executionId,
  );
}

function resetSecurityRuntime(): void {
  securityRuntime = createSecurityRuntime();
  executionIdsBySubject.clear();
  bindExecution.mockClear();
  grantExecution.mockClear();
}

const defaultModelComplete: PluginModels["complete"] = async (request) => {
  if (!request.providerId || !request.modelId) {
    throw new Error("Test model requests require an explicit target");
  }
  return {
    providerId: request.providerId,
    modelId: request.modelId,
    content: "model response",
    usage: { inputTokens: 1, outputTokens: 1 },
    replayed: false,
  };
};

function createGraphHarness(
  initialStoredValues?: Parameters<typeof createBaseGraphHarness>[0],
  graphContributions?: Parameters<typeof createBaseGraphHarness>[1],
) {
  const fixture = createBaseGraphHarness(
    initialStoredValues,
    graphContributions,
  );
  const modelsComplete = vi.fn(defaultModelComplete);
  const registerExecutionScope = vi.fn(
    fixture.context.tools.registerExecutionScope,
  );
  const context: PluginContext = createFakePluginContext({
    ...fixture.context,
    executions: testExecutions,
    tools: {
      ...fixture.context.tools,
      registerExecutionScope,
    },
    models: {
      ...fixture.context.models,
      complete: modelsComplete,
    },
  });
  return {
    ...fixture,
    context,
    modelsComplete,
    registerExecutionScope,
    executionFor,
  };
}

function registerRestartableModelProvider(
  complete: LlmProviderContribution["complete"],
) {
  const providerComplete = vi.fn(complete);
  securityRuntime.models.registerProvider(MODEL_PROVIDER_ID, {
    id: MODEL_PROVIDER_ID,
    models: [MODEL_ID],
    egress: LOCAL_MODEL_EGRESS,
    complete: providerComplete,
  });
  const gatewayComplete: PluginModels["complete"] = async (request) =>
    securityRuntime.models.complete(
      MODEL_PRINCIPAL,
      {
        ...request,
        tools: [],
      },
      new AbortController().signal,
    );
  return { complete: gatewayComplete, providerComplete };
}

function deferred<T>() {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value: T): void => {
      const resolve = resolvePromise;
      if (!resolve) {
        throw new Error("Deferred promise is unavailable");
      }
      resolvePromise = undefined;
      resolve(value);
    },
  };
}

function isJsonObject(
  value: JsonValue | undefined,
): value is Readonly<Record<string, JsonValue>> {
  return (
    value !== undefined &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function isJsonArray(
  value: JsonValue | undefined,
): value is readonly JsonValue[] {
  return Array.isArray(value);
}

function storedObject(
  storedValues: ReadonlyMap<string, JsonValue>,
  key: string,
): Readonly<Record<string, JsonValue>> {
  const value = storedValues.get(key);
  if (!isJsonObject(value)) {
    throw new Error(`Stored value ${key} is unavailable`);
  }
  return value;
}

function storedDefinition(
  storedValues: ReadonlyMap<string, JsonValue>,
  key: string,
): GraphDefinition {
  return graphDefinitionSchema.parse(
    storedObject(storedValues, key).definition,
  );
}

function storedInstance(
  storedValues: ReadonlyMap<string, JsonValue>,
  instanceId: string,
) {
  const value = storedObject(storedValues, `archive/${instanceId}`);
  const instance = value.instance;
  if (
    !isJsonObject(instance) ||
    typeof instance.definitionVersion !== "string"
  ) {
    throw new Error(`Stored instance ${instanceId} is invalid`);
  }
  return {
    instance: {
      definitionVersion: instance.definitionVersion,
      output: instance.output,
    },
    definition: graphDefinitionSchema.parse(value.definition),
  };
}

function replacePersistedPrompt(
  storedValues: Map<string, JsonValue>,
  instanceId: string,
  prompt: string,
): void {
  const key = `instances/${instanceId}`;
  const persisted = storedValues.get(key);
  if (!isJsonObject(persisted)) {
    throw new Error(`Persisted graph ${instanceId} is unavailable`);
  }

  const definition = persisted.definition;
  if (!isJsonObject(definition) || !isJsonArray(definition.nodes)) {
    throw new Error(`Persisted graph ${instanceId} has no definition`);
  }
  let updatedWorkNode = false;
  const nodes = definition.nodes.map((node) => {
    if (!isJsonObject(node) || node.id !== "work") {
      return node;
    }
    if (!isJsonObject(node.config)) {
      throw new Error(`Persisted graph ${instanceId} has invalid work config`);
    }
    updatedWorkNode = true;
    return {
      ...node,
      config: {
        ...node.config,
        prompt,
      },
    };
  });
  if (!updatedWorkNode) {
    throw new Error(`Persisted graph ${instanceId} has no work node`);
  }
  storedValues.set(key, {
    ...persisted,
    definition: {
      ...definition,
      nodes,
    },
  });
}

function convertPersistedInstanceToLegacy(
  storedValues: Map<string, JsonValue>,
  instanceId: string,
): void {
  const key = `instances/${instanceId}`;
  const persisted = storedObject(storedValues, key);
  const legacy: Record<string, JsonValue> = {
    ...persisted,
    version: 1,
  };
  delete legacy.security;
  delete legacy.preservedAttemptNodes;
  delete legacy.agentExecutionIds;
  delete legacy.pendingClose;
  storedValues.set(key, legacy);
}

const engines: GraphEngine[] = [];

async function initializedEngine(
  fixture: ReturnType<typeof createGraphHarness>,
): Promise<GraphEngine> {
  const engine = new GraphEngine(fixture.context);
  engines.push(engine);
  await engine.initialize();
  return engine;
}

afterEach(async () => {
  const disposals = engines.splice(0).map(async (engine) => engine.dispose());
  try {
    await Promise.all(disposals);
  } finally {
    resetSecurityRuntime();
  }
});

describe("GraphEngine", () => {
  it("reads only recoverable work at startup and pages compact summaries across 2,000 finished runs", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    await engine.saveDefinition(linearDefinition({ id: "finished" }));
    await engine.saveDefinition(linearDefinition({
      id: "unfinished",
      taskKind: "delay",
      taskConfig: { durationMs: 60_000 },
    }));
    const sample = await engine.launch({
      graphId: "finished",
      input: { large: "a".repeat(4096) },
      security: GRAPH_LAUNCH_SECURITY,
    });
    for (let i = 0; i < 2; i++) {
      await engine.launch({ graphId: "unfinished", security: GRAPH_LAUNCH_SECURITY });
    }
    await fixture.flush();
    const lookup = vi.spyOn(fixture.context.store, "get");
    const detail = (await engine.getInstance(sample))!;
    expect(lookup).toHaveBeenCalledWith(archiveKey(sample));
    await engine.dispose();

    const seed = storedObject(fixture.storedValues, archiveKey(sample));
    const ids: string[] = [];
    for (let i = 1; i < 2000; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      const instance = { ...detail, id, createdAt: "2024-01-01T12:00:00.000Z" };
      fixture.storedValues.set(archiveKey(id), {
        ...seed,
        instance: JSON.parse(JSON.stringify(instance)) as JsonValue,
      });
      for (const write of summaryWrites(instance)) {
        if (write.type === "set") fixture.storedValues.set(write.key, write.value);
      }
    }

    const restarted = createGraphHarness(fixture.storedValues);
    const list = vi.spyOn(restarted.context.store, "list");
    const get = vi.spyOn(restarted.context.store, "get");
    const restored = await initializedEngine(restarted);
    expect(list.mock.calls).toEqual([["definitions/current/"], ["instances/"]]);
    expect(await list.mock.results[1]!.value).toHaveLength(2);
    expect(get).not.toHaveBeenCalled();
    expect(restored.listRunning()).toHaveLength(2);

    const first = await restored.listInstances({ graphId: "finished" });
    expect(list).toHaveBeenLastCalledWith("summaries/graph/finished/", { limit: 26 });
    expect(first.instances).toHaveLength(25);
    expect(first.instances[0]!.id).toBe(sample);
    expect(first.nextCursor).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(12_000);
    expect(get).not.toHaveBeenCalled();

    // A newer launch between pages must not move the cursor into duplicates.
    await restored.launch({ graphId: "finished", security: GRAPH_LAUNCH_SECURITY });
    await restarted.flush();
    const next = await restored.listInstances({
      graphId: "finished", cursor: first.nextCursor!, limit: 10,
    });
    expect([...first.instances.slice(1), ...next.instances].map(({ id }) => id))
      .toEqual(ids.sort().slice(0, 34));
    expect((await restored.listInstances({ graphId: "unfinished" })).nextCursor).toBeUndefined();
    await expect(restored.listInstances({ limit: 101 })).rejects.toThrow();
    await expect(restored.listInstances({ cursor: "../archive/" })).rejects.toThrow();
    expect((await restored.getInstance(ids[0]!))?.input).toEqual(detail.input);
    expect(get).toHaveBeenCalledExactlyOnceWith(archiveKey(ids[0]!));
  });

  it("deduplicates simultaneous inbound deliveries and redelivery after archival", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const graphId = "dedup";
    await engine.saveDefinition(linearDefinition({ id: graphId, triggerKind: "incoming_message", triggerConfig: { channelId: "test" } }));
    const delivery = {
      id: crypto.randomUUID(), channelId: "test", text: "hello", metadata: {},
      receivedAt: new Date().toISOString(),
    };
    await Promise.all([engine.handleInboundMessage(delivery), engine.handleInboundMessage(delivery)]);
    await fixture.flush();
    await engine.dispose();

    const restarted = createGraphHarness(fixture.storedValues);
    const restored = await initializedEngine(restarted);
    await restored.handleInboundMessage(delivery);
    await restarted.flush();
    const { instances } = await restored.listInstances({ graphId });
    expect(instances).toHaveLength(1);
    expect(instances[0]?.status).toBe("completed");
  });

  it("recovers a pending close and announcement before archiving and skips both on the next boot", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const graphId = "pending-close";
    await engine.saveDefinition(linearDefinition({ id: graphId }));
    const save = fixture.context.store.transaction;
    vi.spyOn(fixture.context.store, "transaction").mockImplementation(async (ops) => {
      await save(ops);
      if (ops.some((op) => op.type === "set" && isJsonObject(op.value) && op.value.pendingClose)) {
        throw new Error("Interrupted after durable checkpoint");
      }
    });
    const id = await engine.launch({
      graphId, sessionId: crypto.randomUUID(), security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();
    await engine.dispose();
    const activeKey = `instances/${id}`;
    expect(storedObject(fixture.storedValues, activeKey).pendingClose).toMatchObject({
      outcome: "completed",
    });
    expect((await executionFor("graph-instance", id)).lifecycle.state).toBe("open");

    const restarted = createGraphHarness(fixture.storedValues);
    const append = vi.fn();
    restarted.handleCommand(chatAppend.id, append);
    const restored = await initializedEngine(restarted);
    await restarted.flush();
    expect((await executionFor("graph-instance", id)).lifecycle.state).toBe("closed");
    expect(append).toHaveBeenCalledOnce();
    expect(restarted.storedValues.has(activeKey)).toBe(false);
    expect(storedObject(restarted.storedValues, archiveKey(id)).terminalAnnounced).toBe(true);
    await restored.dispose();

    const again = createGraphHarness(restarted.storedValues);
    again.handleCommand(chatAppend.id, append);
    bindExecution.mockClear();
    await initializedEngine(again);
    await again.flush();
    expect(bindExecution).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledOnce();
  });

  it("completes a manual fixture and preserves versioned definition snapshots", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "manual-fixture",
      output: { result: "$vars.result" },
    });

    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      input: { request: "run fixture" },
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    expect(await engine.getInstance(instanceId)).toMatchObject({
      id: instanceId,
      graphId: definition.id,
      definitionVersion: "1.0.0",
      trigger: "manual",
      status: "completed",
      input: { request: "run fixture" },
      variables: { result: "fixture-result" },
      output: { result: "fixture-result" },
    });

    const changed = linearDefinition({
      id: definition.id,
      taskConfig: { name: "result", value: "second-version-result" },
      output: { result: "$vars.result" },
    });
    const secondVersion = await engine.saveDefinition(changed);
    expect(secondVersion.version).toBe("1.0.1");

    const firstPersistedVersion = storedDefinition(
      fixture.storedValues,
      "definitions/versions/manual-fixture/1.0.0",
    );
    const secondPersistedVersion = storedDefinition(
      fixture.storedValues,
      "definitions/versions/manual-fixture/1.0.1",
    );
    const currentDefinition = storedDefinition(
      fixture.storedValues,
      "definitions/current/manual-fixture",
    );
    const persistedInstance = storedInstance(
      fixture.storedValues,
      instanceId,
    );

    expect(firstPersistedVersion.version).toBe("1.0.0");
    expect(firstPersistedVersion.nodes[1]?.config.value).toBe(
      "fixture-result",
    );
    expect(secondPersistedVersion.version).toBe("1.0.1");
    expect(currentDefinition.version).toBe("1.0.1");
    expect(persistedInstance).toMatchObject({
      instance: {
        definitionVersion: "1.0.0",
        output: { result: "fixture-result" },
      },
      definition: {
        id: "manual-fixture",
        version: "1.0.0",
      },
    });
    expect(persistedInstance.definition.nodes[1]?.config.value).toBe(
      "fixture-result",
    );

    const eventIds = fixture.emittedEvents.map(({ id }) => id);
    expect(eventIds).toContain(graphDefinitionSaved.id);
    expect(eventIds).toContain(graphInstanceStarted.id);
    expect(eventIds).toContain(graphInstanceUpdated.id);
    expect(eventIds).toContain(graphInstanceCompleted.id);
    expect(
      fixture.emittedEvents
        .filter(({ id }) => id === graphStepCompleted.id)
        .map(({ payload }) => (payload as { stepId: string }).stepId),
    ).toEqual(["start", "work", "end"]);
    expect(eventIds.indexOf(graphInstanceStarted.id)).toBeLessThan(
      eventIds.indexOf(graphInstanceCompleted.id),
    );
  });

  it("commits a scheduled run and its next deadline together, even when shutting down mid-launch", async () => {
    const fixture = createGraphHarness();
    let now = Date.parse("2026-01-01T00:00:00Z");
    const engine = new GraphEngine(fixture.context, () => now);
    engines.push(engine);
    await engine.initialize();
    const graphId = "scheduled-checkpoint";
    const timer = `trigger:${graphId}`;
    const cursor = `trigger-schedules/${graphId}`;
    await engine.saveDefinition(linearDefinition({
      id: graphId, triggerKind: "schedule", triggerConfig: { everyMs: 1000 },
    }));
    now += 1000;
    const at = new Date(now).toISOString();
    const next = new Date(now + 1000).toISOString();
    expect(fixture.scheduledTasks.get(timer)?.runAt).toBe(at);
    const committed = deferred<void>();
    const release = deferred<void>();
    const save = fixture.context.store.transaction;
    const write = vi.spyOn(fixture.context.store, "transaction").mockImplementation(async (ops) => {
      await save(ops);
      if (ops.some((op) => op.key.startsWith("instances/"))) {
        committed.resolve();
        await release.promise;
      }
    });
    const fired = fixture.runScheduled(timer);
    await committed.promise;
    expect(write).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ type: "set", key: cursor, value: expect.objectContaining({ nextRunAt: next }) }),
      expect.objectContaining({ type: "set", key: expect.stringMatching(/^instances\//) }),
    ]));
    await engine.dispose();
    release.resolve();
    await fired;
    expect(fixture.scheduledTasks.size).toBe(0);

    const restored = createGraphHarness(fixture.storedValues);
    const restarted = new GraphEngine(restored.context, () => now);
    engines.push(restarted);
    await restarted.initialize();
    await restored.flush();
    expect(restored.scheduledTasks.get(timer)?.runAt).toBe(next);
    const { instances } = await restarted.listInstances({ graphId });
    expect(instances).toHaveLength(1);
    expect(await restarted.getInstance(instances[0]!.id)).toMatchObject({
      status: "completed", input: { scheduledAt: at },
    });
    await restarted.deleteDefinition(graphId);
    expect(restored.storedValues.has(cursor)).toBe(false);
    expect(restored.scheduledTasks.size).toBe(0);
  });

  it("suspends a delay at its persisted deadline and resumes from the scheduler", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "delayed-fixture",
      taskKind: "delay",
      taskConfig: { durationMs: 60_000 },
      endConfig: { output: "$steps.work" },
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    const waiting = (await engine.getInstance(instanceId))!;
    const scheduleId = `delay:${instanceId}:work`;
    const scheduled = fixture.scheduledTasks.get(scheduleId);
    expect(waiting.status).toBe("waiting");
    expect(scheduled?.runAt).toMatch(/Z$/);

    await fixture.runScheduled(scheduleId);

    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      nodeStates: expect.arrayContaining([
        expect.objectContaining({
          nodeId: "work",
          status: "completed",
        }),
      ]),
    });
  });

  it("waits for borg.feedback.ask with graph source IDs, then completes", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    type FeedbackResponse = {
      interactionId: string;
      answer: { kind: "text"; text: string };
    };
    let answerFeedback!: (response: FeedbackResponse) => void;
    const response = new Promise<FeedbackResponse>((resolve) => {
      answerFeedback = resolve;
    });
    const feedbackHandler = vi.fn(async () => response);
    fixture.handleCommand(feedbackAsk.id, feedbackHandler);
    const definition = linearDefinition({
      id: "feedback-fixture",
      taskKind: "feedback_gate",
      taskConfig: { prompt: "Approve this graph?", form: "text" },
      endConfig: { output: { accepted: true } },
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => expect(feedbackHandler).toHaveBeenCalledOnce());

    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "waiting",
    });
    expect(feedbackHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Approve this graph?",
        form: "text",
        source: {
          instanceId,
          stepId: "work",
        },
      }),
      expect.any(AbortSignal),
    );

    answerFeedback({
      interactionId: crypto.randomUUID(),
      answer: { kind: "text", text: "approved" },
    });
    await fixture.flush();

    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: { accepted: true },
    });
  });

  it("fails a feedback gate when borg.feedback.ask is unavailable", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "missing-feedback",
      taskKind: "feedback_gate",
      taskConfig: { prompt: "This needs a handler", form: "confirm" },
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/unavailable/i),
    });
    expect(
      fixture.emittedEvents.some(({ id }) => id === graphInstanceFailed.id),
    ).toBe(true);
  });

  it("invokes call_tool inside the instance execution scope", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const toolHandler = vi.fn(async (input: unknown) => ({
      echoed: input as never,
    }));
    fixture.registerToolHandler("fixture.echo", toolHandler);
    const definition = linearDefinition({
      id: "tool-fixture",
      taskKind: "call_tool",
      taskConfig: {
        toolId: "fixture.echo",
        input: { value: "$input.value" },
      },
      endConfig: { output: { invoked: true } },
      permissions: ["fixture.echo"],
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      input: { value: 7 },
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    const graphExecution = await fixture.executionFor(
      "graph-instance",
      instanceId,
    );
    expect(fixture.registerExecutionScope).toHaveBeenCalledWith({
      runId: instanceId,
      executionId: graphExecution.id,
      sessionId: instanceId,
      allowedTools: ["fixture.echo"],
    });
    expect(fixture.invokeTool).toHaveBeenCalledWith(
      "fixture.echo",
      { value: 7 },
      expect.objectContaining({ runId: instanceId }),
    );
    expect(
      fixture.registerExecutionScope.mock.invocationCallOrder[0],
    ).toBeLessThan(fixture.invokeTool.mock.invocationCallOrder[0]!);
    expect(toolHandler).toHaveBeenCalledWith(
      { value: 7 },
      expect.objectContaining({ runId: instanceId }),
    );
    expect(fixture.toolScopes).toEqual([
      expect.objectContaining({
        runId: instanceId,
        sessionId: instanceId,
        allowedTools: ["fixture.echo"],
        disposed: true,
      }),
    ]);
    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: { invoked: true },
    });
  });

  it("binds prompt completion to the graph execution operation", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "prompt-security",
      taskKind: "invoke_prompt",
      taskConfig: {
        prompt: "Return the fixture response",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
      endConfig: { output: "$steps.work" },
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    const graphExecution = await fixture.executionFor(
      "graph-instance",
      instanceId,
    );
    expect(fixture.modelsComplete).toHaveBeenCalledWith(
      {
        executionId: graphExecution.id,
        operationKey: `graph/${instanceId}/node/${modelNodeSegment("work")}/attempt/1/prompt`,
        personaId: "system/general",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
        messages: [
          { role: "user", content: "Return the fixture response" },
        ],
      },
      expect.any(AbortSignal),
    );
    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: {
        content: "model response",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
    });
  });

  it("encodes uppercase node IDs in model operation keys", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const base = linearDefinition({
      id: "uppercase-prompt-node",
      taskKind: "invoke_prompt",
      taskConfig: {
        prompt: "Return the fixture response",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
    });
    const definition = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === "work" ? { ...node, id: "WorkStep" } : node,
      ),
      edges: base.edges.map((edge) => ({
        ...edge,
        source: edge.source === "work" ? "WorkStep" : edge.source,
        target: edge.target === "work" ? "WorkStep" : edge.target,
      })),
    };
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    expect(fixture.modelsComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKey: `graph/${instanceId}/node/${modelNodeSegment("WorkStep")}/attempt/1/prompt`,
      }),
      expect.any(AbortSignal),
    );
  });

  it("replays a released prompt result after graph recovery", async () => {
    const released = deferred<ModelCompletionResult>();
    const dispatched = deferred<void>();
    const durableModel = registerRestartableModelProvider(
      async (_request, permit) => {
        await permit.commit();
        dispatched.resolve();
        return released.promise;
      },
    );
    const fixture = createGraphHarness();
    fixture.modelsComplete.mockImplementation(durableModel.complete);
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "prompt-released-replay",
      taskKind: "invoke_prompt",
      taskConfig: {
        prompt: "Release this result",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
      endConfig: { output: "$steps.work" },
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await dispatched.promise;
    const graphExecution = await fixture.executionFor(
      "graph-instance",
      instanceId,
    );
    const operationKey =
      `graph/${instanceId}/node/${modelNodeSegment("work")}/attempt/1/prompt`;
    expect(fixture.modelsComplete).toHaveBeenCalledWith(
      {
        executionId: graphExecution.id,
        operationKey,
        personaId: "system/general",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
        messages: [{ role: "user", content: "Release this result" }],
      },
      expect.any(AbortSignal),
    );

    await engine.dispose();
    released.resolve({
      content: "released result",
      usage: { inputTokens: 2, outputTokens: 2 },
    });
    await fixture.flush();

    const restored = createGraphHarness(fixture.storedValues);
    restored.modelsComplete.mockImplementation(durableModel.complete);
    const restoredEngine = await initializedEngine(restored);
    await restored.flush();

    expect(restored.modelsComplete).toHaveBeenCalledWith(
      {
        executionId: graphExecution.id,
        operationKey,
        personaId: "system/general",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
        messages: [{ role: "user", content: "Release this result" }],
      },
      expect.any(AbortSignal),
    );
    expect(durableModel.providerComplete).toHaveBeenCalledOnce();
    const [replayResult] = restored.modelsComplete.mock.results;
    if (!replayResult) {
      throw new Error("Recovered model completion was not invoked");
    }
    await expect(replayResult.value).resolves.toMatchObject({
      content: "released result",
      replayed: true,
    });
    expect(await restoredEngine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: {
        content: "released result",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
    });
  });

  it("fails recovered prompts when an operation request digest changes", async () => {
    const released = deferred<ModelCompletionResult>();
    const dispatched = deferred<void>();
    const durableModel = registerRestartableModelProvider(
      async (_request, permit) => {
        await permit.commit();
        dispatched.resolve();
        return released.promise;
      },
    );
    const fixture = createGraphHarness();
    fixture.modelsComplete.mockImplementation(durableModel.complete);
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "prompt-digest-mismatch",
      taskKind: "invoke_prompt",
      taskConfig: {
        prompt: "Original request",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
      endConfig: { output: "$steps.work" },
    });

    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await dispatched.promise;
    const graphExecution = await fixture.executionFor(
      "graph-instance",
      instanceId,
    );
    const operationKey =
      `graph/${instanceId}/node/${modelNodeSegment("work")}/attempt/1/prompt`;

    await engine.dispose();
    released.resolve({
      content: "original result",
      usage: { inputTokens: 2, outputTokens: 2 },
    });
    await fixture.flush();
    replacePersistedPrompt(
      fixture.storedValues,
      instanceId,
      "Changed request",
    );

    const restored = createGraphHarness(fixture.storedValues);
    restored.modelsComplete.mockImplementation(durableModel.complete);
    const restoredEngine = await initializedEngine(restored);
    await restored.flush();

    expect(restored.modelsComplete).toHaveBeenCalledWith(
      {
        executionId: graphExecution.id,
        operationKey,
        personaId: "system/general",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
        messages: [{ role: "user", content: "Changed request" }],
      },
      expect.any(AbortSignal),
    );
    expect(durableModel.providerComplete).toHaveBeenCalledOnce();
    const [conflict] = restored.modelsComplete.mock.results;
    if (!conflict) {
      throw new Error("Recovered model completion was not invoked");
    }
    await expect(conflict.value).rejects.toThrow(
      /reused with a different request/i,
    );
    expect(await restoredEngine.getInstance(instanceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/reused with a different request/i),
    });
  });

  it("rejects a pre-v2 running prompt with diagnostics and no side effects", async () => {
    const pending =
      deferred<Awaited<ReturnType<PluginModels["complete"]>>>();
    const fixture = createGraphHarness();
    fixture.modelsComplete.mockImplementation(async () => pending.promise);
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "legacy-running-prompt",
      taskKind: "invoke_prompt",
      taskConfig: {
        prompt: "Do not replay this request",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
    });
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => {
      expect(fixture.modelsComplete).toHaveBeenCalledOnce();
    });
    await engine.dispose();
    pending.resolve({
      providerId: MODEL_PROVIDER_ID,
      modelId: MODEL_ID,
      content: "late result",
      usage: { inputTokens: 1, outputTokens: 1 },
      replayed: false,
    });
    await fixture.flush();
    convertPersistedInstanceToLegacy(fixture.storedValues, instanceId);

    resetSecurityRuntime();
    const restored = createGraphHarness(fixture.storedValues);
    const warning = vi.spyOn(restored.context.logger, "warn");
    const restoredEngine = await initializedEngine(restored);

    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(instanceId),
      { error: expect.stringContaining("Unsupported graph instance version 1") },
    );
    expect(restored.modelsComplete).not.toHaveBeenCalled();
    expect(bindExecution).not.toHaveBeenCalled();
    expect(await restoredEngine.getInstance(instanceId)).toBeNull();
    expect(storedObject(restored.storedValues, `instances/${instanceId}`).version).toBe(1);
  });

  it("does not apply graph retry policy to an indeterminate model call", async () => {
    const fixture = createGraphHarness();
    fixture.modelsComplete.mockRejectedValue(
      new IndeterminateModelCallError(
        executionIdSchema.parse(
          "10000000-0000-4000-8000-000000000001",
        ),
        modelOperationKeySchema.parse(
          "graph/indeterminate/node/work/attempt/1/prompt",
        ),
        "dispatched",
      ),
    );
    const engine = await initializedEngine(fixture);
    const base = linearDefinition({
      id: "indeterminate-prompt",
      taskKind: "invoke_prompt",
      taskConfig: {
        prompt: "Do not retry this request",
        providerId: MODEL_PROVIDER_ID,
        modelId: MODEL_ID,
      },
    });
    const definition: GraphDefinition = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === "work"
          ? {
              ...node,
              onError: { action: "retry", maxAttempts: 3 },
            }
          : node,
      ),
    };
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    expect(fixture.modelsComplete).toHaveBeenCalledOnce();
    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/indeterminate/i),
    });
  });

  it("intersects child-agent tools with graph permissions", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "agent-permissions",
      taskKind: "invoke_agent",
      taskConfig: {
        prompt: "Use only graph-approved tools",
        allowedTools: ["*"],
      },
      permissions: ["filesystem.read"],
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => expect(fixture.startLoop).toHaveBeenCalledOnce());

    const graphExecution = await fixture.executionFor(
      "graph-instance",
      instanceId,
    );
    const agentExecution = await fixture.executionFor(
      "graph-agent",
      `${instanceId}/work/1`,
    );
    expect(agentExecution.parentExecutionId).toBe(graphExecution.id);
    expect(fixture.startLoop).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedTools: ["filesystem.read"],
        sessionId: instanceId,
        security: {
          kind: "bound",
          executionId: agentExecution.id,
          operationPrefix: `graph/${instanceId}/node/${modelNodeSegment("work")}/attempt/1/agent`,
        },
      }),
    );
    const runId = fixture.startLoop.mock.results[0]?.value
      ? (await fixture.startLoop.mock.results[0].value).id
      : "";
    await fixture.finishLoop(runId, "done");
    await fixture.flush();
    expect((await engine.getInstance(instanceId))?.status).toBe("completed");
  });

  it("recovers an indeterminate agent whose child already closed", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "agent-closed-before-checkpoint",
      taskKind: "invoke_agent",
      taskConfig: { prompt: "Finish before the parent checkpoint" },
    });

    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => expect(fixture.startLoop).toHaveBeenCalledOnce());
    const agentExecutionId = (
      await fixture.executionFor(
        "graph-agent",
        `${instanceId}/work/1`,
      )
    ).id;
    const child = await securityRuntime.executions.bind(
      GRAPH_PLUGIN_ID,
      { mode: "resume", executionId: agentExecutionId },
      "merge_to_parent",
    );
    await child.close({
      outcome: "completed",
      reason: "Agent completed before the parent checkpoint",
    });
    await engine.dispose();

    const restored = createGraphHarness(fixture.storedValues);
    const restoredEngine = await initializedEngine(restored);
    expect(await restoredEngine.getInstance(instanceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/indeterminate result/i),
    });
  });

  it("does not resurrect a cancelled graph while an agent starts", async () => {
    const fixture = createGraphHarness();
    const start = fixture.startLoop.getMockImplementation();
    if (!start) {
      throw new Error("Loop start fixture is unavailable");
    }
    const releaseStart = deferred<void>();
    fixture.startLoop.mockImplementation(async (input) => {
      await releaseStart.promise;
      return start(input);
    });
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "cancel-agent-launch",
      taskKind: "invoke_agent",
      taskConfig: { prompt: "Wait while starting" },
    });
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => {
      expect(fixture.startLoop).toHaveBeenCalledOnce();
    });

    await expect(engine.cancel(instanceId)).resolves.toBe(true);
    releaseStart.resolve(undefined);
    await fixture.flush();

    expect((await engine.getInstance(instanceId))?.status).toBe("cancelled");
    const child = await fixture.executionFor(
      "graph-agent",
      `${instanceId}/work/1`,
    );
    expect(child.lifecycle).toMatchObject({
      state: "closed",
      outcome: "cancelled",
    });
  });

  it("serializes concurrent definition version assignment", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const base = linearDefinition({ id: "concurrent-save" });
    await engine.saveDefinition(base);

    const [first, second] = await Promise.all([
      engine.saveDefinition(
        linearDefinition({
          id: base.id,
          taskConfig: { name: "result", value: "first" },
        }),
      ),
      engine.saveDefinition(
        linearDefinition({
          id: base.id,
          taskConfig: { name: "result", value: "second" },
        }),
      ),
    ]);

    expect([first.version, second.version]).toEqual(["1.0.1", "1.0.2"]);
    expect(
      fixture.storedValues.has(
        "definitions/versions/concurrent-save/1.0.1",
      ),
    ).toBe(true);
    expect(
      fixture.storedValues.has(
        "definitions/versions/concurrent-save/1.0.2",
      ),
    ).toBe(true);
    await expect(
      engine.saveDefinition(
        linearDefinition({
          id: base.id,
          taskConfig: { name: "result", value: "stale overwrite" },
        }),
      ),
    ).rejects.toThrow(/version 1\.0\.0 is stale/i);
  });

  it("orders prerelease versions that contain hyphens", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    await engine.saveDefinition(
      linearDefinition({
        id: "prerelease-version",
        version: "1.0.0-alpha-beta",
      }),
    );

    const saved = await engine.saveDefinition(
      linearDefinition({
        id: "prerelease-version",
        version: "1.0.0-alpha-zeta",
      }),
    );

    expect(saved.version).toBe("1.0.0-alpha-zeta");
  });

  it("enforces input and variable schemas", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition: GraphDefinition = {
      ...linearDefinition({
        id: "schema-enforcement",
        taskConfig: { name: "result", value: 42 },
      }),
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
        },
        additionalProperties: false,
      },
      variablesSchema: {
        type: "object",
        properties: {
          result: { type: "string" },
        },
      },
    };
    await engine.saveDefinition(definition);

    await expect(
      engine.launch({
        graphId: definition.id,
        input: { name: 42 },
        security: GRAPH_LAUNCH_SECURITY,
      }),
    ).rejects.toThrow(/input\.name must be string/i);

    const instanceId = await engine.launch({
      graphId: definition.id,
      input: { name: "valid" },
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();
    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/variables\.result must be string/i),
    });

    const closedInput: GraphDefinition = {
      ...linearDefinition({ id: "closed-input-schema" }),
      inputSchema: {
        type: "object",
        additionalProperties: false,
      },
    };
    await engine.saveDefinition(closedInput);
    await expect(
      engine.launch({
        graphId: closedInput.id,
        input: { unexpected: true },
        security: GRAPH_LAUNCH_SECURITY,
      }),
    ).rejects.toThrow(/input\.unexpected is not allowed/i);
  });

  it("does not replay an indeterminate side-effecting step after restart", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    let finishTool!: (value: { ok: boolean }) => void;
    const toolResult = new Promise<{ ok: boolean }>((resolve) => {
      finishTool = resolve;
    });
    const toolHandler = vi.fn(async () => toolResult);
    fixture.registerToolHandler("fixture.write", toolHandler);
    const definition = linearDefinition({
      id: "indeterminate-tool",
      taskKind: "call_tool",
      taskConfig: { toolId: "fixture.write", input: { value: "once" } },
      permissions: ["fixture.write"],
    });
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => expect(toolHandler).toHaveBeenCalledOnce());

    await engine.dispose();
    finishTool({ ok: true });
    await fixture.flush();
    const restored = createGraphHarness(fixture.storedValues);
    const restoredEngine = await initializedEngine(restored);

    expect(await restoredEngine.getInstance(instanceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/indeterminate result/i),
    });
    expect(restored.invokeTool).not.toHaveBeenCalled();
  });

  it("does not replay contributed steps unless they opt into replay safety", async () => {
    let finish!: () => void;
    const execute = vi.fn(
      async () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("done");
        }),
    );
    const contribution = {
      kind: "side_effect",
      type: "task" as const,
      label: "Side effect",
      configSchema: z.object({}).strict(),
      execute,
    };
    const fixture = createGraphHarness(undefined, {
      steps: [contribution],
    });
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "contributed-recovery",
      taskKind: contribution.kind,
      taskConfig: {},
    });
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    await engine.dispose();
    finish();
    await fixture.flush();

    const restored = createGraphHarness(fixture.storedValues, {
      steps: [contribution],
    });
    const restoredEngine = await initializedEngine(restored);

    expect((await restoredEngine.getInstance(instanceId))?.status).toBe("failed");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("continues independent branches while another branch waits", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    let answerFeedback!: (response: {
      interactionId: string;
      answer: { kind: "confirm"; confirmed: boolean };
    }) => void;
    const feedback = new Promise<{
      interactionId: string;
      answer: { kind: "confirm"; confirmed: boolean };
    }>((resolve) => {
      answerFeedback = resolve;
    });
    fixture.handleCommand(feedbackAsk.id, async () => feedback);
    const definition: GraphDefinition = {
      ...linearDefinition({ id: "parallel-wait" }),
      nodes: [
        {
          id: "start",
          type: "trigger",
          kind: "manual",
          config: {},
          onError: { action: "fail" },
        },
        {
          id: "gate",
          type: "task",
          kind: "feedback_gate",
          config: { prompt: "Continue?", form: "confirm" },
          onError: { action: "fail" },
        },
        {
          id: "independent",
          type: "task",
          kind: "set_variable",
          config: { name: "progressed", value: true },
          onError: { action: "fail" },
        },
        {
          id: "end",
          type: "control",
          kind: "end",
          config: { output: "$vars.progressed" },
          onError: { action: "fail" },
        },
      ],
      edges: [
        { id: "start-gate", source: "start", target: "gate" },
        {
          id: "start-independent",
          source: "start",
          target: "independent",
        },
        { id: "gate-end", source: "gate", target: "end" },
        {
          id: "independent-end",
          source: "independent",
          target: "end",
        },
      ],
    };
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(async () =>
      expect(await engine.getInstance(instanceId)).toMatchObject({
        status: "waiting",
        variables: { progressed: true },
        nodeStates: expect.arrayContaining([
          expect.objectContaining({
            nodeId: "independent",
            status: "completed",
          }),
        ]),
      }),
    );

    answerFeedback({
      interactionId: crypto.randomUUID(),
      answer: { kind: "confirm", confirmed: true },
    });
    await fixture.flush();
    expect((await engine.getInstance(instanceId))?.status).toBe("completed");
  });

  it("keeps a failed run terminal when a slower sibling completes", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    let finishSlow!: () => void;
    let slowSignal: AbortSignal | undefined;
    fixture.registerToolHandler(
      "fixture.slow",
      async (_input, options) =>
        new Promise<{ ok: boolean }>((resolve) => {
          slowSignal = options.signal;
          finishSlow = () => resolve({ ok: true });
        }),
    );
    const base = linearDefinition({ id: "parallel-failure" });
    const definition: GraphDefinition = {
      ...base,
      permissions: ["*"],
      nodes: [
        base.nodes[0]!,
        {
          id: "slow",
          type: "task",
          kind: "call_tool",
          config: { toolId: "fixture.slow", input: {} },
          onError: { action: "fail" },
        },
        {
          id: "fail",
          type: "task",
          kind: "call_tool",
          config: { toolId: "fixture.unavailable", input: {} },
          onError: { action: "fail" },
        },
        base.nodes[2]!,
      ],
      edges: [
        { id: "start-slow", source: "start", target: "slow" },
        { id: "start-fail", source: "start", target: "fail" },
        { id: "slow-end", source: "slow", target: "end" },
        { id: "fail-end", source: "fail", target: "end" },
      ],
    };
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await vi.waitFor(async () =>
      expect((await engine.getInstance(instanceId))?.status).toBe("failed"),
    );
    expect(slowSignal?.aborted).toBe(true);

    finishSlow();
    await fixture.flush();

    expect((await engine.getInstance(instanceId))?.status).toBe("failed");
  });

  it("evaluates for_each collection expressions for every item", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const baseDefinition = linearDefinition({
      id: "for-each",
      taskKind: "for_each",
      taskConfig: {
        items: "$input.items",
        itemVariable: "item",
        collect: "$vars.item",
        resultVariable: "results",
      },
      endConfig: { output: "$vars.results" },
    });
    const definition: GraphDefinition = {
      ...baseDefinition,
      nodes: baseDefinition.nodes.map((node) =>
        node.id === "work" ? { ...node, type: "control" as const } : node,
      ),
    };
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      input: { items: ["one", "two", "three"] },
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      variables: {
        item: "three",
        results: ["one", "two", "three"],
      },
      output: ["one", "two", "three"],
    });
  });

  it("validates and executes contributed graph steps", async () => {
    const fixture = createGraphHarness(undefined, {
      steps: [
        {
          kind: "custom_upper",
          type: "task",
          label: "Uppercase",
          configSchema: z.object({ text: z.string() }).strict(),
          execute: (config) =>
            (config as { readonly text: string }).text.toUpperCase(),
        },
      ],
    });
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "contributed-step",
      taskKind: "custom_upper",
      taskConfig: { text: "from a child plugin" },
      endConfig: { output: "$steps.work" },
    });
    await engine.saveDefinition(definition);

    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();

    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: "FROM A CHILD PLUGIN",
    });
  });

  it("launches graphs from contributed triggers", async () => {
    let fire!: (
      input?: Readonly<Record<string, JsonValue>>,
    ) => void | Promise<void>;
    const fixture = createGraphHarness(undefined, {
      triggers: [
        {
          kind: "custom_trigger",
          label: "Custom trigger",
          configSchema: z.object({}).strict(),
          subscribe: (_config, trigger) => {
            fire = trigger;
            return { dispose: () => undefined };
          },
        },
      ],
    });
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "contributed-trigger",
      triggerKind: "custom_trigger",
      taskConfig: { name: "value", value: "$input.value" },
      output: { value: "$vars.value" },
    });
    await engine.saveDefinition(definition);

    await fire({ value: "launched" });
    await fixture.flush();

    const { instances } = await engine.listInstances({ graphId: definition.id });
    expect(instances).toEqual([
      expect.objectContaining({ trigger: "custom_trigger", status: "completed" }),
    ]);
    expect(await engine.getInstance(instances[0]!.id)).toMatchObject({
      output: { value: "launched" },
    });
  });

  it("keeps a saved graph usable when its custom trigger cannot subscribe", async () => {
    const fixture = createGraphHarness(undefined, {
      triggers: [
        {
          kind: "broken_trigger",
          label: "Broken trigger",
          configSchema: z.object({}).strict(),
          subscribe: () => {
            throw new Error("subscriber unavailable");
          },
        },
      ],
    });
    const engine = await initializedEngine(fixture);
    const definition = linearDefinition({
      id: "broken-trigger",
      triggerKind: "broken_trigger",
    });

    await expect(engine.saveDefinition(definition)).resolves.toMatchObject({
      id: definition.id,
    });
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();
    expect((await engine.getInstance(instanceId))?.status).toBe("completed");
  });

  it("isolates stored definitions whose contribution is unavailable", async () => {
    const contribution = {
      kind: "temporary_step",
      type: "task" as const,
      label: "Temporary step",
      configSchema: z.object({}).strict(),
      execute: () => "done",
    };
    const fixture = createGraphHarness(undefined, {
      steps: [contribution],
    });
    const engine = await initializedEngine(fixture);
    await engine.saveDefinition(
      linearDefinition({
        id: "missing-contribution",
        taskKind: contribution.kind,
        taskConfig: {},
      }),
    );
    await engine.dispose();

    const restoredSteps: (typeof contribution)[] = [];
    const restored = createGraphHarness(fixture.storedValues, {
      steps: restoredSteps,
    });
    const restoredEngine = await initializedEngine(restored);

    expect(
      restoredEngine
        .listDefinitions()
        .some(({ id }) => id === "missing-contribution"),
    ).toBe(false);
    expect(
      restoredEngine.listDefinitions().some(({ id }) => id === "quick-start"),
    ).toBe(true);

    restoredSteps.push(contribution);
    await restoredEngine.refreshContributions();
    expect(
      restoredEngine
        .listDefinitions()
        .some(({ id }) => id === "missing-contribution"),
    ).toBe(true);
  });

  it("rejects unsupported, unreachable, and cyclic graph definitions", () => {
    expect(() =>
      validateGraphDefinition(
        linearDefinition({
          id: "unsupported-graph",
          taskKind: "langgraph_node",
        }),
      ),
    ).toThrow(/invalid task kind langgraph_node/i);
    expect(() =>
      validateGraphDefinition(
        linearDefinition({
          id: "unbound-incoming-message",
          triggerKind: "incoming_message",
          triggerConfig: {},
        }),
      ),
    ).toThrow(/requires a channel binding/i);

    const base = linearDefinition({ id: "unreachable-graph" });
    const unreachable: GraphDefinition = {
      ...base,
      nodes: [
        ...base.nodes,
        {
          id: "orphan-a",
          type: "task",
          kind: "set_variable",
          config: { name: "a", value: true },
          onError: { action: "fail" },
        },
        {
          id: "orphan-b",
          type: "task",
          kind: "set_variable",
          config: { name: "b", value: true },
          onError: { action: "fail" },
        },
      ],
      edges: [
        ...base.edges,
        { id: "orphan-a-b", source: "orphan-a", target: "orphan-b" },
        { id: "orphan-b-a", source: "orphan-b", target: "orphan-a" },
      ],
    };
    expect(() => validateGraphDefinition(unreachable)).toThrow(
      /unreachable nodes: orphan-a, orphan-b/i,
    );

    const cyclicBase = linearDefinition({ id: "cyclic-graph" });
    const cyclic: GraphDefinition = {
      ...cyclicBase,
      nodes: [
        cyclicBase.nodes[0]!,
        cyclicBase.nodes[1]!,
        {
          id: "loop",
          type: "task",
          kind: "set_variable",
          config: { name: "looped", value: true },
          onError: { action: "fail" },
        },
        cyclicBase.nodes[2]!,
      ],
      edges: [
        { id: "start-work", source: "start", target: "work" },
        { id: "work-loop", source: "work", target: "loop" },
        { id: "loop-work", source: "loop", target: "work" },
        { id: "loop-end", source: "loop", target: "end" },
      ],
    };
    expect(() => validateGraphDefinition(cyclic)).toThrow(/contains a cycle/i);
  });

  it("rejects unsupported graph engine ids without rewriting them", () => {
    expect(() => validateGraphDefinition({
      ...linearDefinition({ id: "legacy-engine" }),
      engineId: "borg.graphs.hivemind-v1",
    })).toThrow(/unavailable engine borg.graphs.hivemind-v1/);
  });

  it("executes an onError goto target that has no incoming edges", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition: GraphDefinition = {
      ...linearDefinition({
        id: "goto-rescue",
        taskKind: "call_tool",
        taskConfig: { toolId: "missing.tool", input: {} },
        endConfig: { output: "$vars.result" },
        permissions: ["*"],
      }),
      nodes: [
        {
          id: "start",
          type: "trigger",
          kind: "manual",
          config: {},
          onError: { action: "fail" },
        },
        {
          id: "boom",
          type: "task",
          kind: "call_tool",
          config: { toolId: "missing.tool", input: {} },
          onError: { action: "goto", nodeId: "rescue" },
        },
        {
          id: "rescue",
          type: "task",
          kind: "set_variable",
          config: { name: "result", value: "rescued" },
          onError: { action: "fail" },
        },
        {
          id: "end",
          type: "control",
          kind: "end",
          config: { output: "$vars.result" },
          onError: { action: "fail" },
        },
      ],
      edges: [
        { id: "start-boom", source: "start", target: "boom" },
        { id: "boom-end", source: "boom", target: "end" },
        { id: "rescue-end", source: "rescue", target: "end" },
      ],
    };
    expect(() => validateGraphDefinition(definition)).not.toThrow();
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();
    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: "rescued",
    });
  });

  it("does not skip an onError goto target that sits on the failed node's outgoing path", async () => {
    const fixture = createGraphHarness();
    const engine = await initializedEngine(fixture);
    const definition: GraphDefinition = {
      ...linearDefinition({
        id: "goto-on-path",
        taskKind: "call_tool",
        taskConfig: { toolId: "missing.tool", input: {} },
        endConfig: { output: "$vars.result" },
        permissions: ["*"],
      }),
      nodes: [
        {
          id: "start",
          type: "trigger",
          kind: "manual",
          config: {},
          onError: { action: "fail" },
        },
        {
          id: "boom",
          type: "task",
          kind: "call_tool",
          config: { toolId: "missing.tool", input: {} },
          onError: { action: "goto", nodeId: "rescue" },
        },
        {
          id: "rescue",
          type: "task",
          kind: "set_variable",
          config: { name: "result", value: "rescued-on-path" },
          onError: { action: "fail" },
        },
        {
          id: "end",
          type: "control",
          kind: "end",
          config: { output: "$vars.result" },
          onError: { action: "fail" },
        },
      ],
      edges: [
        { id: "start-boom", source: "start", target: "boom" },
        { id: "boom-rescue", source: "boom", target: "rescue" },
        { id: "rescue-end", source: "rescue", target: "end" },
      ],
    };
    await engine.saveDefinition(definition);
    const instanceId = await engine.launch({
      graphId: definition.id,
      security: GRAPH_LAUNCH_SECURITY,
    });
    await fixture.flush();
    expect(await engine.getInstance(instanceId)).toMatchObject({
      status: "completed",
      output: "rescued-on-path",
    });
  });
});
