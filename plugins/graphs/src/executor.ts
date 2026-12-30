import {
  channelInboundMessage,
  type DataClassification,
  type ExecutionId,
  type LoopRunSnapshot,
  type ProvenanceSeed,
} from "@borg-agent/contracts";
import { feedbackAsk } from "@borg/plugin-feedback/contract";
import { chatAppend } from "@borg/plugin-chat/contract";
import {
  graphDefinitionDeleted,
  graphDefinitionSaved,
  graphDefinitionSchema,
  graphInstanceCompleted,
  graphInstanceFailed,
  graphInstanceSchema,
  graphInstanceStarted,
  graphInstanceUpdated,
  graphStepCompleted,
  type GraphDefinition,
  type GraphInstance,
  type GraphPage,
  type GraphSummary,
  type GraphNode,
  type GraphNodeState,
} from "./contract";
import {
  IndeterminateModelCallError,
  type Disposable,
  type PluginContext,
  type StoreTransactionOperation,
  type ParentExecutionGrant,
  z,
} from "@borg-agent/plugin-sdk";
import {
  assertJsonSchema, compareVersions, isJsonObject, nextPatchVersion,
  optionalString, requireNumber, requireString, validateGraphDefinition,
} from "./validation";
import {
  decodeDefinition, decodeInstance, persistedInstanceSchema, planRecovery,
  type EdgeState, type InstanceRecord, type RecoveryPlan,
} from "./recovery";
import { createHash, randomUUID } from "node:crypto";

import { GraphTriggerScheduler, type TriggerScheduler } from "./trigger-scheduler";
import { archiveKey, readPage, summarize, summaryWrites } from "./history";
import { GRAPH_ENGINE_ID } from "./engine-id";

export { GRAPH_ENGINE_ID, validateGraphDefinition };

const DEFINITION_PREFIX = "definitions/current/";
const DEFINITION_VERSION_PREFIX = "definitions/versions/";
const INSTANCE_PREFIX = "instances/";
const INBOUND_DEDUP_PREFIX = "trigger-inbound/";
const MAX_NODE_EXECUTIONS = 1_000;
const MAX_CONCURRENT_NODES = 4;
const OPERATION_ID_SEGMENT_MAX_LENGTH = 48;

type GraphJson = Exclude<GraphNodeState["output"], undefined>;

function operationIdSegment(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix =
    normalized.slice(0, OPERATION_ID_SEGMENT_MAX_LENGTH) || "node";
  return `${prefix}-${createHash("sha256")
    .update(value)
    .digest("hex")
    .slice(0, 12)}`;
}

type GraphLaunchSecurity =
  | {
      readonly kind: "root";
      readonly classification: DataClassification;
      readonly provenance: ProvenanceSeed;
    }
  | {
      readonly kind: "child";
      readonly parent: ParentExecutionGrant;
    };

const quickStartDefinition = graphDefinitionSchema.parse({
  id: "quick-start",
  name: "Quick start",
  version: "1.0.0",
  engineId: GRAPH_ENGINE_ID,
  description: "A small starter graph that stores and returns a greeting.",
  mode: "background",
  inputSchema: {},
  variablesSchema: {},
  nodes: [
    {
      id: "start",
      type: "trigger",
      kind: "manual",
      config: {},
      onError: { action: "fail" },
    },
    {
      id: "set-message",
      type: "task",
      kind: "set_variable",
      config: {
        name: "message",
        value: "Quick-start graph completed.",
      },
      onError: { action: "fail" },
    },
    {
      id: "finish",
      type: "control",
      kind: "end",
      config: {},
      onError: { action: "fail" },
    },
  ],
  edges: [
    { id: "start-to-message", source: "start", target: "set-message" },
    { id: "message-to-finish", source: "set-message", target: "finish" },
  ],
  output: {
    message: "$vars.message",
  },
});

class GraphTimeoutError extends Error {
  constructor(nodeId: string, timeoutMs: number) {
    super(`Graph step ${nodeId} timed out after ${timeoutMs}ms`);
    this.name = "GraphTimeoutError";
  }
}

function asJsonValue(value: unknown): GraphJson {
  return JSON.parse(JSON.stringify(value)) as GraphJson;
}

function cloneDefinition(definition: GraphDefinition): GraphDefinition {
  return graphDefinitionSchema.parse(asJsonValue(definition));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Graph execution was cancelled");
}

function intersectToolPatterns(
  graphPatterns: readonly string[],
  nodePatterns: readonly string[],
): string[] {
  const intersections = new Set<string>();
  for (const graphPattern of graphPatterns) {
    for (const nodePattern of nodePatterns) {
      if (graphPattern === "*") {
        intersections.add(nodePattern);
        continue;
      }
      if (nodePattern === "*") {
        intersections.add(graphPattern);
        continue;
      }
      const graphPrefix = graphPattern.endsWith("*")
        ? graphPattern.slice(0, -1)
        : undefined;
      const nodePrefix = nodePattern.endsWith("*")
        ? nodePattern.slice(0, -1)
        : undefined;
      if (graphPrefix !== undefined && nodePrefix !== undefined) {
        if (graphPrefix.startsWith(nodePrefix)) {
          intersections.add(graphPattern);
        } else if (nodePrefix.startsWith(graphPrefix)) {
          intersections.add(nodePattern);
        }
      } else if (
        graphPrefix !== undefined &&
        nodePattern.startsWith(graphPrefix)
      ) {
        intersections.add(nodePattern);
      } else if (
        nodePrefix !== undefined &&
        graphPattern.startsWith(nodePrefix)
      ) {
        intersections.add(graphPattern);
      } else if (graphPattern === nodePattern) {
        intersections.add(graphPattern);
      }
    }
  }
  return [...intersections].sort();
}

export class GraphEngine {
  readonly #definitions = new Map<string, GraphDefinition>();
  readonly #instances = new Map<string, InstanceRecord>();
  readonly #activeTasks = new Map<string, Disposable>();
  readonly #executionControllers = new Map<string, AbortController>();
  readonly #announcementTasks = new Map<string, Disposable>();
  readonly #delaySchedules = new Map<string, Disposable>();
  readonly #triggers: TriggerScheduler;
  readonly #toolScopes = new Map<
    string,
    Disposable & { prepare(): Promise<void> }
  >();
  readonly #definitionOperations = new Map<string, Promise<void>>();
  readonly #inboundMessages = new Set<string>();
  #disposed = false;

  constructor(readonly context: PluginContext, now: () => number = Date.now) {
    this.#triggers = new GraphTriggerScheduler(context, async (delivery) => {
      const { graphId, trigger, input, checkpoint, signal } = delivery;
      const source = trigger === "schedule" ? "graph-schedule" : "graph-trigger";
      await this.launch({
        graphId, trigger, input,
        security: {
          kind: "root",
          classification: "internal",
          provenance: { kind: "plugin", id: `${source}:${graphId}` },
        },
      }, checkpoint, signal);
    }, now);
  }

  #validateDefinition(candidate: unknown): GraphDefinition {
    return validateGraphDefinition(candidate, {
      steps: this.context.capability("borg.graphs", "^1").listSteps(),
      triggers: this.context.capability("borg.graphs", "^1").listTriggers(),
    });
  }

  async initialize(): Promise<void> {
    await this.#loadDefinitions();
    if (this.#definitions.size === 0) {
      await this.#persistDefinition(quickStartDefinition);
      this.#definitions.set(quickStartDefinition.id, quickStartDefinition);
    }
    await this.#loadInstances();

    for (const record of this.#instances.values()) {
      const plan = planRecovery(record, this.context.capability("borg.graphs", "^1").listSteps());
      if (plan.kind === "terminal") {
        if (plan.close) {
          await this.#closeExecution(record, plan.close.outcome, plan.close.reason);
          delete record.pendingClose;
        }
        await this.#persistInstance(record);
        if (plan.announce) this.#spawnTerminalAnnouncement(record);
        await this.#releaseWorkspace(record.instance.id);
      } else {
        await this.#recover(record, plan);
      }
    }
    for (const definition of this.#definitions.values()) {
      await this.#triggers.arm(definition).catch((error: unknown) => {
        this.context.logger.error(
          `Could not activate trigger for graph ${definition.id}`,
          { error: errorMessage(error) },
        );
      });
    }
  }

  listDefinitions(): GraphDefinition[] {
    return [...this.#definitions.values()]
      .map(cloneDefinition)
      .sort(
        (left, right) =>
          left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );
  }

  getDefinition(graphId: string): GraphDefinition | null {
    const definition = this.#definitions.get(graphId);
    return definition ? cloneDefinition(definition) : null;
  }

  async refreshContributions(): Promise<void> {
    await this.#loadDefinitions();
    for (const definition of this.#definitions.values()) {
      const trigger = definition.nodes.find(
        ({ type }) => type === "trigger",
      );
      if (
        trigger &&
        trigger.kind !== "manual" &&
        trigger.kind !== "schedule" &&
        trigger.kind !== "incoming_message"
      ) {
        await this.#triggers.arm(definition).catch(
          (error: unknown) => {
            this.context.logger.error(
              `Could not refresh trigger for graph ${definition.id}`,
              { error: errorMessage(error) },
            );
          },
        );
      }
    }
  }

  listRunning(sessionId?: string): GraphSummary[] {
    return [...this.#instances.values()]
      .filter((record) => !this.#isTerminal(record) &&
        (sessionId === undefined || record.instance.sessionId === sessionId))
      .map(({ instance }) => summarize(instance))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  listInstances(page: GraphPage = {}) {
    return readPage(this.context.store, page);
  }

  async getInstance(instanceId: string): Promise<GraphInstance | null> {
    const live = this.#instances.get(instanceId)?.instance;
    if (live) return graphInstanceSchema.parse(live);
    const stored = await this.context.store.get(archiveKey(instanceId));
    return stored === undefined ? null : decodeInstance(stored, instanceId).instance;
  }

  async saveDefinition(candidate: unknown): Promise<GraphDefinition> {
    const validated = this.#validateDefinition(candidate);
    const observedVersion = this.#definitions.get(validated.id)?.version;
    return this.#serializeDefinition(validated.id, async () => {
      let definition = validated;
      const current = this.#definitions.get(definition.id);
      if (current) {
        const comparison = compareVersions(definition.version, current.version);
        if (comparison <= 0) {
          if (
            comparison < 0 &&
            definition.version !== observedVersion
          ) {
            throw new Error(
              `Graph ${definition.id} version ${definition.version} is stale; current version is ${current.version}`,
            );
          }
          const candidateAtCurrentVersion = {
            ...definition,
            version: current.version,
          };
          if (
            JSON.stringify(current) ===
            JSON.stringify(candidateAtCurrentVersion)
          ) {
            return cloneDefinition(current);
          }
          definition = this.#validateDefinition({
            ...definition,
            version: nextPatchVersion(current.version),
          });
        }
      }

      await this.#persistDefinition(definition);
      this.#definitions.set(definition.id, definition);
      await this.#triggers.arm(definition).catch((error: unknown) => {
        this.context.logger.error(
          `Saved graph ${definition.id}, but its trigger could not be activated`,
          { error: errorMessage(error) },
        );
      });
      await this.context.bus.emit(graphDefinitionSaved, { definition });
      return cloneDefinition(definition);
    });
  }

  async deleteDefinition(graphId: string): Promise<boolean> {
    return this.#serializeDefinition(graphId, async () => {
      if (!this.#definitions.has(graphId)) {
        return false;
      }
      await this.#triggers.cancel(graphId);
      const versions = await this.context.store.list(
        `${DEFINITION_VERSION_PREFIX}${graphId}/`,
      );
      await this.context.store.transaction([
        { type: "delete", key: `${DEFINITION_PREFIX}${graphId}` },
        this.#triggers.forgetCursor(graphId),
        ...versions.map(({ key }) => ({ type: "delete" as const, key })),
      ]);
      this.#definitions.delete(graphId);
      await this.context.bus.emit(graphDefinitionDeleted, { graphId });
      return true;
    });
  }

  async launch(input: {
    graphId: string;
    sessionId?: string | undefined;
    input?: Record<string, GraphJson> | undefined;
    trigger?: string | undefined;
    security: GraphLaunchSecurity;
  }, checkpoint?: StoreTransactionOperation, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.#disposed) {
      throw new Error("Graph engine is unavailable");
    }
    let definition = this.#definitions.get(input.graphId);
    if (!definition) {
      await this.refreshContributions();
      definition = this.#definitions.get(input.graphId);
    }
    if (!definition) {
      throw new Error(`Graph ${input.graphId} is unavailable`);
    }
    this.#validateDefinition(definition);
    const triggerNode = definition.nodes.find(({ type }) => type === "trigger")!;
    const launchTrigger = input.trigger ?? "manual";
    if (launchTrigger !== "manual" && triggerNode.kind !== launchTrigger) {
      throw new Error(
        `Graph ${definition.id} does not support ${launchTrigger} triggers`,
      );
    }
    const graphInput = asJsonValue(input.input ?? {});
    assertJsonSchema(
      graphInput,
      definition.inputSchema,
      `Graph ${definition.id} input`,
    );

    const now = new Date().toISOString();
    const instanceId = randomUUID();
    const execution = await this.context.capability("borg.executions", "^1").bind(
      input.security.kind === "root"
        ? {
            mode: "root",
            subject: {
              kind: "graph-instance",
              id: instanceId,
            },
            classification: input.security.classification,
            provenance: input.security.provenance,
          }
        : {
            mode: "child",
            subject: {
              kind: "graph-instance",
              id: instanceId,
            },
            parent: input.security.parent,
          },
    );
    const instance = graphInstanceSchema.parse({
      id: instanceId,
      graphId: definition.id,
      graphName: definition.name,
      definitionVersion: definition.version,
      engineId: GRAPH_ENGINE_ID,
      mode: definition.mode,
      trigger: launchTrigger,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      status: "running",
      input: graphInput,
      variables: {},
      nodeStates: definition.nodes.map(({ id }) => ({
        nodeId: id,
        status: "pending",
        attempts: 0,
      })),
      createdAt: now,
      updatedAt: now,
    });
    const record: InstanceRecord = {
      version: 2,
      instance,
      security: {
        executionId: execution.id,
      },
      definition: cloneDefinition(definition),
      edgeStates: Object.fromEntries(
        definition.edges.map(({ id }) => [id, "pending" as const]),
      ),
      forcedNodes: [triggerNode.id],
      executionCount: 0,
      startAnnounced: false,
      terminalAnnounced: false,
      preservedAttemptNodes: [],
      agentExecutionIds: {},
    };

    this.context.capability("borg.workspace", "^1").allocate(instanceId);
    try {
      await this.#registerToolScope(record);
      signal?.throwIfAborted();
      await this.#persistInstance(record, checkpoint);
    } catch (error) {
      await this.#disposeToolScope(instanceId);
      await this.context.capability("borg.workspace", "^1").release(instanceId).catch(() => undefined);
      await execution.close({
        outcome: "deleted",
        reason: `Graph ${instanceId} could not be persisted`,
      });
      throw error;
    }
    // A shutdown racing the commit leaves durable work for the next boot.
    if (this.#disposed) return instanceId;
    this.#instances.set(instanceId, record);
    await this.context.bus.emit(graphInstanceStarted, { instance });
    this.#spawn(record, false);
    return instanceId;
  }

  async cancel(instanceId: string): Promise<boolean> {
    const record = this.#instances.get(instanceId);
    if (
      !record ||
      (record.instance.status !== "running" &&
        record.instance.status !== "waiting")
    ) {
      return false;
    }
    const completedAt = new Date().toISOString();
    record.instance.status = "cancelled";
    record.instance.updatedAt = completedAt;
    record.instance.completedAt = completedAt;
    this.#executionControllers
      .get(instanceId)
      ?.abort(new Error(`Graph ${instanceId} was cancelled`));
    await this.#activeTasks.get(instanceId)?.dispose();
    for (const state of record.instance.nodeStates) {
      if (state.childRunId) {
        this.context.loops.cancel(state.childRunId);
      }
      await this.#disposeDelay(instanceId, state.nodeId);
    }
    await this.#closeOpenAgentExecutions(
      record,
      `Graph ${instanceId} was cancelled`,
    );
    await this.#persistAndCloseExecution(
      record,
      "cancelled",
      `Graph ${instanceId} was cancelled`,
    );
    await this.context.bus.emit(graphInstanceUpdated, {
      instance: record.instance,
    });
    if (!this.#activeTasks.has(instanceId)) {
      await this.#releaseWorkspace(instanceId);
    }
    return true;
  }

  async handleInboundMessage(
    payload: z.infer<typeof channelInboundMessage.payload>,
  ): Promise<void> {
    const matching = [...this.#definitions.values()].filter((definition) => {
      const trigger = definition.nodes.find(({ type }) => type === "trigger");
      if (trigger?.kind !== "incoming_message") {
        return false;
      }
      const channelId = trigger.config.channelId;
      const adapterId = trigger.config.adapterId;
      const destinationId = trigger.config.destinationId;
      return (
        (channelId === undefined || channelId === payload.channelId) &&
        (adapterId === undefined || adapterId === payload.adapterId) &&
        (destinationId === undefined || destinationId === payload.destinationId)
      );
    });
    for (const definition of matching) {
      const dedupKey = `${INBOUND_DEDUP_PREFIX}${definition.id}/${payload.id}`;
      if (this.#inboundMessages.has(dedupKey)) continue;
      this.#inboundMessages.add(dedupKey);
      try {
        if ((await this.context.store.get(dedupKey)) !== undefined) continue;
        await this.launch(
          {
            graphId: definition.id,
            input: {
              id: payload.id,
              channelId: payload.channelId,
              text: payload.text,
              ...(payload.sender ? { sender: payload.sender } : {}),
              metadata: payload.metadata,
              receivedAt: payload.receivedAt,
              message: asJsonValue(payload),
            },
            trigger: "incoming_message",
            security: payload.classification
              ? {
                  kind: "root",
                  classification: payload.classification,
                  provenance: {
                    kind: "channel",
                    id: payload.channelId,
                    messageId: payload.id,
                  },
                }
              : {
                  kind: "root",
                  classification: "restricted",
                  provenance: {
                    kind: "legacy",
                    id: `inbound-message:${payload.id}`,
                  },
                },
          },
          {
            type: "set",
            key: dedupKey,
            value: asJsonValue({
              version: 1,
              receivedAt: payload.receivedAt,
            }),
          },
        );
      } catch (error) {
        this.context.logger.error(
          `Failed to launch graph ${definition.id} from inbound message`,
          { error: errorMessage(error) },
        );
      } finally {
        this.#inboundMessages.delete(dedupKey);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    for (const record of this.#instances.values()) {
      if (
        record.instance.status !== "running" &&
        record.instance.status !== "waiting"
      ) {
        continue;
      }
      for (const state of record.instance.nodeStates) {
        if (state.childRunId) {
          this.context.loops.cancel(state.childRunId);
        }
      }
    }
    await Promise.allSettled([
      ...[...this.#activeTasks.values()].map((task) =>
        Promise.resolve(task.dispose()),
      ),
      ...[...this.#announcementTasks.values()].map((task) =>
        Promise.resolve(task.dispose()),
      ),
      ...[...this.#delaySchedules.values()].map((schedule) =>
        Promise.resolve(schedule.dispose()),
      ),
      this.#triggers.dispose(),
      ...[...this.#toolScopes.values()].map((scope) =>
        Promise.resolve(scope.dispose()),
      ),
    ]);
    this.#activeTasks.clear();
    this.#executionControllers.clear();
    this.#announcementTasks.clear();
    this.#delaySchedules.clear();
    this.#toolScopes.clear();
  }

  async #loadDefinitions(): Promise<void> {
    for (const stored of await this.context.store.list(DEFINITION_PREFIX)) {
      try {
        const definition = decodeDefinition(stored.value);
        const validated = this.#validateDefinition(definition);
        this.#definitions.set(validated.id, validated);
      } catch (error) {
        this.context.logger.warn(
          `Skipped unavailable graph definition at ${stored.key}`,
          { error: errorMessage(error) },
        );
      }
    }
  }

  async #loadInstances(): Promise<void> {
    for (const stored of await this.context.store.list(INSTANCE_PREFIX)) {
      try {
        const record = decodeInstance(stored.value, stored.key.slice(INSTANCE_PREFIX.length));
        // Closing or announcing a terminal run does not require its plugins
        // to still be installed. Only validate executable definitions here.
        if (!this.#isTerminal(record)) {
          record.definition = this.#validateDefinition(record.definition);
        }
        this.#instances.set(record.instance.id, record);
      } catch (error) {
        this.context.logger.warn(
          `Skipped unavailable graph instance at ${stored.key}`,
          { error: errorMessage(error) },
        );
      }
    }
  }

  async #persistDefinition(definition: GraphDefinition): Promise<void> {
    const value = asJsonValue({
      version: 1,
      definition: cloneDefinition(definition),
    });
    await this.context.store.transaction([
      {
        type: "set",
        key: `${DEFINITION_PREFIX}${definition.id}`,
        value,
      },
      {
        type: "set",
        key: `${DEFINITION_VERSION_PREFIX}${definition.id}/${definition.version}`,
        value,
      },
    ]);
  }

  async #persistInstance(
    record: InstanceRecord,
    checkpoint?: StoreTransactionOperation,
  ): Promise<void> {
    const persisted = persistedInstanceSchema.parse(record);
    const { instance } = persisted;
    const archive = this.#isTerminal(persisted) && !persisted.pendingClose &&
      (instance.status === "cancelled" || persisted.terminalAnnounced);
    const key = `${INSTANCE_PREFIX}${instance.id}`;
    const operations: StoreTransactionOperation[] = [
      { type: "set", key: archive ? archiveKey(instance.id) : key, value: asJsonValue(persisted) },
      ...summaryWrites(instance),
    ];
    if (archive) operations.push({ type: "delete", key });
    if (checkpoint) operations.push(checkpoint);
    await this.context.store.transaction(operations);
    if (archive) this.#instances.delete(instance.id);
  }

  async #checkpoint(record: InstanceRecord, emit = true): Promise<void> {
    record.instance.updatedAt = new Date().toISOString();
    await this.#persistInstance(record);
    if (emit) {
      await this.context.bus.emit(graphInstanceUpdated, {
        instance: record.instance,
      });
    }
  }

  async #recover(
    record: InstanceRecord,
    plan: Exclude<RecoveryPlan, { kind: "terminal" }>,
  ): Promise<void> {
    this.context.capability("borg.workspace", "^1").allocate(record.instance.id);
    if (plan.kind === "interrupt") {
      const indeterminate = this.#state(record, plan.nodeId);
      const completedAt = new Date().toISOString();
      indeterminate.status = "failed";
      indeterminate.error =
        "Borg stopped before this side-effecting step was durably completed; automatic replay was blocked.";
      indeterminate.completedAt = completedAt;
      record.instance.status = "failed";
      record.instance.error = `Step ${indeterminate.nodeId} has an indeterminate result and requires a new graph run.`;
      record.instance.completedAt = completedAt;
      record.instance.updatedAt = completedAt;
      await this.#closeOpenAgentExecutions(
        record,
        `Graph agent ${indeterminate.nodeId} was interrupted`,
        "interrupted",
      );
      await this.#persistAndCloseExecution(
        record,
        "interrupted",
        `Graph ${record.instance.id} stopped with an indeterminate step`,
      );
      await this.#releaseWorkspace(record.instance.id);
      this.#spawnTerminalAnnouncement(record);
      return;
    }
    await this.#registerToolScope(record);
    for (const { nodeId, preserveAttempt } of plan.retry) {
      if (preserveAttempt && !record.preservedAttemptNodes.includes(nodeId)) {
        record.preservedAttemptNodes.push(nodeId);
      }
      this.#state(record, nodeId).status = "pending";
      if (!record.forcedNodes.includes(nodeId)) record.forcedNodes.push(nodeId);
    }
    record.instance.status = plan.delays.length ? "waiting" : "running";
    await this.#persistInstance(record);
    for (const nodeId of plan.delays) {
      await this.#armDelay(record, this.#node(record, nodeId), this.#state(record, nodeId));
    }
    if (plan.delays.length === 0 || record.forcedNodes.length > 0) {
      this.#spawn(record, true);
    }
  }

  #spawn(record: InstanceRecord, defer: boolean): void {
    const instanceId = record.instance.id;
    if (
      this.#disposed ||
      this.#activeTasks.has(instanceId) ||
      (record.instance.status !== "running" &&
        record.instance.status !== "waiting")
    ) {
      return;
    }
    const executionController = new AbortController();
    this.#executionControllers.set(instanceId, executionController);
    const disposable: Disposable = this.context.capability("borg.runtime", "^1").spawn(async (runtimeSignal) => {
      const signal = AbortSignal.any([
        runtimeSignal,
        executionController.signal,
      ]);
      try {
        if (defer) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        if (!record.startAnnounced) {
          record.startAnnounced = await this.#appendChat(record, "started");
          if (record.startAnnounced) {
            await this.#persistInstance(record);
          }
        }
        await this.#execute(record, signal);
      } catch (error) {
        if (!signal.aborted && record.instance.status !== "cancelled") {
          await this.#fail(record, errorMessage(error)).catch(
            (failure: unknown) => {
              this.context.logger.error(
                `Failed to record graph ${instanceId} failure`,
                { error: errorMessage(failure) },
              );
            },
          );
        }
      } finally {
        if (
          this.#executionControllers.get(instanceId) === executionController
        ) {
          this.#executionControllers.delete(instanceId);
        }
        if (this.#activeTasks.get(instanceId) === disposable) {
          this.#activeTasks.delete(instanceId);
        }
        if (
          record.instance.status === "failed" ||
          record.instance.status === "cancelled"
        ) {
          await this.#releaseWorkspace(instanceId);
        }
      }
    });
    this.#activeTasks.set(instanceId, disposable);
  }

  #spawnTerminalAnnouncement(record: InstanceRecord): void {
    const instanceId = record.instance.id;
    if (this.#announcementTasks.has(instanceId)) {
      return;
    }
    const disposable: Disposable = this.context.capability("borg.runtime", "^1").spawn(async (signal) => {
      try {
        await this.#waitForAnnouncementRetry(signal, 0);
        let attempts = 0;
        while (
          !signal.aborted &&
          !record.terminalAnnounced &&
          attempts < 12
        ) {
          attempts += 1;
          const status =
            record.instance.status === "completed" ? "completed" : "failed";
          record.terminalAnnounced = await this.#appendChat(record, status);
          if (record.terminalAnnounced) {
            await this.#persistInstance(record);
            return;
          }
          await this.#waitForAnnouncementRetry(signal, 5_000);
        }
      } finally {
        if (this.#announcementTasks.get(instanceId) === disposable) {
          this.#announcementTasks.delete(instanceId);
        }
      }
    });
    this.#announcementTasks.set(instanceId, disposable);
  }

  async #waitForAnnouncementRetry(
    signal: AbortSignal,
    delayMs: number,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
  }

  async #execute(record: InstanceRecord, signal: AbortSignal): Promise<void> {
    while (
      !signal.aborted &&
      (record.instance.status === "running" ||
        record.instance.status === "waiting")
    ) {
      if (record.executionCount >= MAX_NODE_EXECUTIONS) {
        throw new Error(
          `Graph exceeded the ${MAX_NODE_EXECUTIONS} step execution limit`,
        );
      }
      await this.#propagateInactive(record);
      const nodes = this.#readyNodes(record);
      if (nodes.length === 0) {
        if (
          record.instance.nodeStates.some(({ status }) => status === "waiting")
        ) {
          record.instance.status = "waiting";
          await this.#checkpoint(record);
          return;
        }
        throw new Error("Graph has no executable path to its end node");
      }
      record.executionCount += nodes.length;
      const outcomes = await Promise.all(
        nodes.map((node) => this.#executeNode(record, node, signal)),
      );
      if (outcomes.includes("terminal")) {
        return;
      }
    }
    if (signal.aborted) {
      throw abortReason(signal);
    }
  }

  #readyNodes(record: InstanceRecord): GraphNode[] {
    const ready: GraphNode[] = [];
    while (
      record.forcedNodes.length > 0 &&
      ready.length < MAX_CONCURRENT_NODES
    ) {
      const nodeId = record.forcedNodes.shift()!;
      const state = this.#state(record, nodeId);
      if (state.status === "pending") {
        ready.push(this.#node(record, nodeId));
      }
    }
    for (const node of record.definition.nodes) {
      if (ready.length >= MAX_CONCURRENT_NODES) {
        break;
      }
      const state = this.#state(record, node.id);
      if (
        state.status !== "pending" ||
        node.type === "trigger" ||
        ready.some(({ id }) => id === node.id)
      ) {
        continue;
      }
      const incoming = record.definition.edges.filter(
        ({ target }) => target === node.id,
      );
      const edgeStates = incoming.map(({ id }) => record.edgeStates[id]);
      if (
        edgeStates.length > 0 &&
        edgeStates.every((edgeState) => edgeState !== "pending") &&
        edgeStates.some((edgeState) => edgeState === "active")
      ) {
        ready.push(node);
      }
    }
    return ready;
  }

  async #propagateInactive(record: InstanceRecord): Promise<void> {
    let changed = true;
    let anyChange = false;
    while (changed) {
      changed = false;
      for (const node of record.definition.nodes) {
        const state = this.#state(record, node.id);
        if (
          state.status !== "pending" ||
          node.type === "trigger" ||
          record.forcedNodes.includes(node.id)
        ) {
          continue;
        }
        const incoming = record.definition.edges.filter(
          ({ target }) => target === node.id,
        );
        if (
          incoming.length > 0 &&
          incoming.every(({ id }) => record.edgeStates[id] === "inactive")
        ) {
          state.status = "skipped";
          state.completedAt = new Date().toISOString();
          for (const edge of record.definition.edges.filter(
            ({ source }) => source === node.id,
          )) {
            record.edgeStates[edge.id] = "inactive";
          }
          changed = true;
          anyChange = true;
        }
      }
    }
    if (anyChange) {
      await this.#checkpoint(record);
    }
  }

  async #executeNode(
    record: InstanceRecord,
    node: GraphNode,
    signal: AbortSignal,
  ): Promise<"continue" | "waiting" | "terminal"> {
    if (this.#isTerminal(record)) {
      return "terminal";
    }
    const state = this.#state(record, node.id);
    state.status = "running";
    const preservedAttemptIndex =
      record.preservedAttemptNodes.indexOf(node.id);
    if (preservedAttemptIndex >= 0) {
      record.preservedAttemptNodes.splice(preservedAttemptIndex, 1);
    } else {
      state.attempts += 1;
    }
    state.startedAt ??= new Date().toISOString();
    delete state.completedAt;
    delete state.error;
    this.#refreshActiveStatus(record);
    await this.#checkpoint(record);

    try {
      if (node.kind === "delay") {
        await this.#startDelay(record, node, state);
        return "waiting";
      }
      const rawOutput = await this.#withTimeout(
        node,
        signal,
        (operationSignal) =>
          this.#performNode(record, node, state, operationSignal),
      );
      signal.throwIfAborted();
      if (this.#isTerminal(record)) {
        return "terminal";
      }
      const output = this.#applyDeclaredOutputs(record, node, rawOutput);
      state.status = "completed";
      state.completedAt = new Date().toISOString();
      if (output === undefined) {
        delete state.output;
      } else {
        state.output = output;
      }
      delete state.waitUntil;
      this.#refreshActiveStatus(record);
      this.#decideOutgoingEdges(
        record,
        node,
        node.kind === "branch" ? rawOutput : output,
      );
      await this.#checkpoint(record);
      await this.context.bus.emit(graphStepCompleted, {
        instanceId: record.instance.id,
        graphId: record.instance.graphId,
        stepId: node.id,
        ...(output === undefined ? {} : { output }),
        completedAt: state.completedAt,
      });
      if (node.kind === "end") {
        await this.#complete(record, output);
        return "terminal";
      }
      return "continue";
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      if (this.#isTerminal(record)) {
        return "terminal";
      }
      if (error instanceof IndeterminateModelCallError) {
        state.status = "failed";
        state.error =
          "The model request has an indeterminate provider result and cannot be retried automatically.";
        state.completedAt = new Date().toISOString();
        await this.#fail(
          record,
          `Step ${node.id} has an indeterminate result and requires a new graph run.`,
        );
        return "terminal";
      }
      return this.#handleNodeError(record, node, state, error);
    }
  }

  async #performNode(
    record: InstanceRecord,
    node: GraphNode,
    state: GraphNodeState,
    signal: AbortSignal,
  ): Promise<GraphJson | undefined> {
    if (node.kind === "for_each") {
      return this.#performForEach(record, node);
    }
    const resolved = this.#resolveValue(node.config, record);
    if (!isJsonObject(resolved)) {
      throw new Error(`Graph step ${node.id} config did not resolve to an object`);
    }

    switch (node.kind) {
      case "manual":
      case "schedule":
      case "incoming_message":
        return asJsonValue(record.instance.input);
      case "call_tool": {
        const toolId = requireString(
          resolved,
          ["toolId"],
          `Tool ID for ${node.id}`,
        );
        const toolInput = resolved.input ?? resolved.arguments ?? {};
        return asJsonValue(
          await this.context.tools.invoke(toolId, toolInput, {
            runId: record.instance.id,
            signal,
          }),
        );
      }
      case "invoke_agent":
        return this.#invokeAgent(record, node, state, resolved, signal);
      case "set_variable": {
        const values = resolved.values ?? resolved.variables;
        if (values !== undefined) {
          if (!isJsonObject(values)) {
            throw new Error(`Variable map for ${node.id} must be an object`);
          }
          const nextVariables = {
            ...record.instance.variables,
            ...values,
          };
          assertJsonSchema(
            nextVariables,
            record.definition.variablesSchema,
            `Graph ${record.definition.id} variables`,
            false,
          );
          record.instance.variables = nextVariables;
          return asJsonValue(values);
        }
        const name = requireString(
          resolved,
          ["name", "variable"],
          `Variable name for ${node.id}`,
        );
        if (!Object.hasOwn(resolved, "value")) {
          throw new Error(`Variable value for ${node.id} is required`);
        }
        const value = resolved.value!;
        assertJsonSchema(
          { ...record.instance.variables, [name]: value },
          record.definition.variablesSchema,
          `Graph ${record.definition.id} variables`,
          false,
        );
        record.instance.variables[name] = value;
        return asJsonValue({ name, value });
      }
      case "invoke_prompt": {
        const prompt = requireString(
          resolved,
          ["prompt"],
          `Prompt for ${node.id}`,
        );
        const system = optionalString(resolved, "system");
        const defaultPersona = this.context.capability("borg.personas", "^1").getDefault();
        const completion = await this.context.models.complete(
          {
            executionId: record.security.executionId,
            operationKey: `graph/${record.instance.id}/node/${operationIdSegment(node.id)}/attempt/${state.attempts}/prompt`,
            ...(defaultPersona ? { personaId: defaultPersona.id } : {}),
            ...(optionalString(resolved, "providerId")
              ? { providerId: optionalString(resolved, "providerId") }
              : {}),
            ...(optionalString(resolved, "modelId")
              ? { modelId: optionalString(resolved, "modelId") }
              : {}),
            messages: [
              ...(system
                ? ([{ role: "system" as const, content: system }] as const)
                : []),
              { role: "user", content: prompt },
            ],
          },
          signal,
        );
        const content = completion.content;
        if (content === undefined) {
          throw new Error(`Prompt step ${node.id} returned no content`);
        }
        return asJsonValue({
          content,
          providerId: completion.providerId,
          modelId: completion.modelId,
        });
      }
      case "feedback_gate":
        return this.#askForFeedback(record, node, state, resolved, signal);
      case "branch":
        return asJsonValue({
          condition: Boolean(resolved.condition),
        });
      case "for_each":
        throw new Error("For-each steps are resolved separately");
      case "end":
        return this.#resolveEndOutput(record, resolved);
      case "delay":
        throw new Error("Delay steps are scheduled separately");
      default: {
        if (
          node.type === "trigger" &&
          this.context.capability("borg.graphs", "^1")
            .listTriggers()
            .some(({ kind }) => kind === node.kind)
        ) {
          return asJsonValue(record.instance.input);
        }
        const contribution = this.context.capability("borg.graphs", "^1")
          .listSteps()
          .find(
            ({ kind, type }) =>
              kind === node.kind && type === node.type,
          );
        if (contribution) {
          const config = asJsonValue(
            contribution.configSchema.parse(resolved),
          );
          return asJsonValue(
            await contribution.execute(config, {
              instanceId: record.instance.id,
              nodeId: node.id,
              input: record.instance.input,
              variables: record.instance.variables,
              signal,
            }),
          );
        }
        throw new Error(`Unsupported graph step ${node.kind}`);
      }
    }
  }

  #performForEach(
    record: InstanceRecord,
    node: GraphNode,
  ): GraphJson {
    const items = this.#resolveValue(node.config.items!, record);
    if (!Array.isArray(items)) {
      throw new Error(`For-each ${node.id} items must resolve to an array`);
    }
    const itemVariable = requireString(
      node.config,
      ["itemVariable"],
      `Item variable for ${node.id}`,
    );
    const resultVariable = optionalString(node.config, "resultVariable");
    const results: GraphJson[] = [];
    for (const item of items) {
      record.instance.variables[itemVariable] = asJsonValue(item);
      const collected = Object.hasOwn(node.config, "collect")
        ? this.#resolveValue(node.config.collect!, record)
        : asJsonValue(item);
      results.push(collected);
    }
    if (resultVariable) {
      record.instance.variables[resultVariable] = asJsonValue(results);
    }
    assertJsonSchema(
      record.instance.variables,
      record.definition.variablesSchema,
      `Graph ${record.definition.id} variables`,
      false,
    );
    return asJsonValue({ count: items.length, items, results });
  }

  async #invokeAgent(
    record: InstanceRecord,
    node: GraphNode,
    state: GraphNodeState,
    config: Record<string, GraphJson>,
    signal: AbortSignal,
  ): Promise<GraphJson> {
    const prompt = requireString(
      config,
      ["prompt", "task"],
      `Agent prompt for ${node.id}`,
    );
    const configuredPersonaId = optionalString(config, "personaId");
    const persona = configuredPersonaId
      ? this.context.capability("borg.personas", "^1").get(configuredPersonaId)
      : this.context.capability("borg.personas", "^1").getDefault();
    if (!persona || persona.archived) {
      throw new Error(
        `Persona ${configuredPersonaId ?? "(default)"} is unavailable`,
      );
    }

    const attemptKey = `${node.id}:${state.attempts}`;
    let childExecutionId = record.agentExecutionIds[attemptKey];
    if (!childExecutionId) {
      const parent = await this.context.capability("borg.executions", "^1").grant(
        record.security.executionId,
      );
      const child = await this.context.capability("borg.executions", "^1").bind({
        mode: "child",
        subject: {
          kind: "graph-agent",
          id: `${record.instance.id}/${node.id}/${state.attempts}`,
        },
        parent,
      });
      childExecutionId = child.id;
      record.agentExecutionIds[attemptKey] = child.id;
      await this.#checkpoint(record);
    }

    let snapshot = state.childRunId
      ? this.context.loops.get(state.childRunId)
      : undefined;
    if (snapshot?.status === "cancelled") {
      delete state.childRunId;
      snapshot = undefined;
    }
    if (!snapshot) {
      const configuredAllowedTools = config.allowedTools;
      if (
        configuredAllowedTools !== undefined &&
        (!Array.isArray(configuredAllowedTools) ||
          configuredAllowedTools.some((toolId) => typeof toolId !== "string"))
      ) {
        throw new Error(`allowedTools for ${node.id} must be a string array`);
      }
      const allowedTools = intersectToolPatterns(
        record.definition.permissions ?? ["*"],
        configuredAllowedTools
          ? (configuredAllowedTools as string[])
          : ["*"],
      );
      snapshot = await this.context.loops.start({
        prompt,
        personaId: persona.id,
        ...(optionalString(config, "providerId")
          ? { providerId: optionalString(config, "providerId") }
          : {}),
        ...(optionalString(config, "modelId")
          ? { modelId: optionalString(config, "modelId") }
          : {}),
        allowedTools,
        sessionId: record.instance.id,
        security: {
          kind: "bound",
          executionId: childExecutionId,
          operationPrefix: `graph/${record.instance.id}/node/${operationIdSegment(node.id)}/attempt/${state.attempts}/agent`,
        },
      });
      state.childRunId = snapshot.id;
    }
    if (signal.aborted || this.#isTerminal(record)) {
      this.context.loops.cancel(snapshot.id);
      await this.#closeChildExecution(
        childExecutionId,
        "cancelled",
        `Graph agent ${node.id} was cancelled before it started`,
      );
      throw abortReason(signal);
    }
    await this.#markWaiting(record, state);
    const terminal = await this.#awaitLoop(snapshot.id, signal);
    if (terminal.status === "failed") {
      await this.#closeChildExecution(
        childExecutionId,
        "failed",
        `Agent run ${terminal.id} failed`,
      );
      throw new Error(
        terminal.error ?? `Agent run ${terminal.id} failed without an error`,
      );
    }
    if (terminal.status === "cancelled") {
      await this.#closeChildExecution(
        childExecutionId,
        "cancelled",
        `Agent run ${terminal.id} was cancelled`,
      );
      throw new Error(`Agent run ${terminal.id} was cancelled`);
    }
    if (terminal.status !== "completed") {
      throw new Error(`Agent run ${terminal.id} ended in ${terminal.status}`);
    }
    await this.#closeChildExecution(
      childExecutionId,
      "completed",
      `Agent run ${terminal.id} completed`,
    );
    return asJsonValue({
      runId: terminal.id,
      output: terminal.output ?? "",
    });
  }

  async #awaitLoop(
    runId: string,
    signal: AbortSignal,
  ): Promise<LoopRunSnapshot> {
    const terminal = (snapshot: LoopRunSnapshot | undefined): boolean =>
      snapshot !== undefined &&
      (snapshot.status === "completed" ||
        snapshot.status === "failed" ||
        snapshot.status === "cancelled");
    const existing = this.context.loops.get(runId);
    if (terminal(existing)) {
      return existing!;
    }

    return new Promise<LoopRunSnapshot>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, snapshot?: LoopRunSnapshot): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        void subscription.dispose();
        if (error) {
          reject(error);
        } else {
          resolve(snapshot!);
        }
      };
      const check = (): void => {
        const snapshot = this.context.loops.get(runId);
        if (terminal(snapshot)) {
          finish(undefined, snapshot);
        }
      };
      const onAbort = (): void => {
        this.context.loops.cancel(runId);
        finish(abortReason(signal));
      };
      // A host can replay events synchronously while installing the subscription.
      const subscription = this.context.loops.subscribe(runId, () => queueMicrotask(check));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      } else {
        check();
      }
    });
  }

  async #askForFeedback(
    record: InstanceRecord,
    node: GraphNode,
    state: GraphNodeState,
    config: Record<string, GraphJson>,
    signal: AbortSignal,
  ): Promise<GraphJson> {
    if (!this.context.bus.provides(feedbackAsk)) {
      throw new Error(
        "Graph feedback is unavailable because borg.feedback.ask has no handler",
      );
    }
    const prompt = requireString(
      config,
      ["prompt"],
      `Feedback prompt for ${node.id}`,
    );
    const form = config.form ?? "text";
    if (form !== "text" && form !== "confirm" && form !== "choice") {
      throw new Error(`Feedback form for ${node.id} is invalid`);
    }
    const choices = config.choices;
    if (
      choices !== undefined &&
      (!Array.isArray(choices) ||
        choices.some(
          (choice) =>
            !isJsonObject(choice) ||
            typeof choice.id !== "string" ||
            typeof choice.label !== "string",
        ))
    ) {
      throw new Error(`Feedback choices for ${node.id} are invalid`);
    }
    await this.#markWaiting(record, state);
    const result = await this.context.bus.invoke(
      feedbackAsk,
      {
        ...(optionalString(config, "title")
          ? { title: optionalString(config, "title") }
          : {}),
        prompt,
        form,
        ...(choices
          ? {
              choices: choices as {
                id: string;
                label: string;
              }[],
            }
          : {}),
        source: {
          ...(record.instance.sessionId
            ? { sessionId: record.instance.sessionId }
            : {}),
          instanceId: record.instance.id,
          stepId: node.id,
        },
        ...(typeof config.timeoutMs === "number"
          ? { timeoutMs: config.timeoutMs }
          : node.timeoutMs
            ? { timeoutMs: node.timeoutMs }
            : {}),
      },
      { signal },
    );
    return asJsonValue(result);
  }

  async #markWaiting(
    record: InstanceRecord,
    state: GraphNodeState,
  ): Promise<void> {
    if (this.#isTerminal(record)) {
      throw new Error(`Graph ${record.instance.id} is already terminal`);
    }
    state.status = "waiting";
    record.instance.status = "waiting";
    await this.#checkpoint(record);
  }

  async #startDelay(
    record: InstanceRecord,
    node: GraphNode,
    state: GraphNodeState,
  ): Promise<void> {
    const resolved = this.#resolveValue(node.config, record);
    if (!isJsonObject(resolved)) {
      throw new Error(`Delay ${node.id} config did not resolve to an object`);
    }
    const durationMs = requireNumber(
      resolved,
      ["durationMs", "ms"],
      `Delay duration for ${node.id}`,
    );
    if (!Number.isInteger(durationMs) || durationMs < 0) {
      throw new Error(`Delay ${node.id} duration must be a non-negative integer`);
    }
    state.status = "waiting";
    state.waitUntil = new Date(Date.now() + durationMs).toISOString();
    record.instance.status = "waiting";
    await this.#checkpoint(record);
    await this.#armDelay(record, node, state);
  }

  async #armDelay(
    record: InstanceRecord,
    node: GraphNode,
    state: GraphNodeState,
  ): Promise<void> {
    const waitUntil = state.waitUntil;
    if (!waitUntil) {
      throw new Error(`Delay ${node.id} has no persisted deadline`);
    }
    const scheduleId = this.#delayScheduleId(record.instance.id, node.id);
    await this.#disposeDelay(record.instance.id, node.id);
    const disposable = this.context.capability("borg.scheduler", "^1").schedule(
      scheduleId,
      waitUntil,
      async (signal) => {
        this.#delaySchedules.delete(scheduleId);
        if (
          signal.aborted ||
          this.#disposed ||
          this.#isTerminal(record)
        ) {
          return;
        }
        const current = this.#state(record, node.id);
        if (current.status !== "waiting" || current.waitUntil !== waitUntil) {
          return;
        }
        const completedAt = new Date().toISOString();
        const output = asJsonValue({ waitUntil });
        current.status = "completed";
        current.output = output;
        current.completedAt = completedAt;
        this.#refreshActiveStatus(record);
        this.#decideOutgoingEdges(record, node, output);
        await this.#checkpoint(record);
        await this.context.bus.emit(graphStepCompleted, {
          instanceId: record.instance.id,
          graphId: record.instance.graphId,
          stepId: node.id,
          output,
          completedAt,
        });
        this.#spawn(record, false);
      },
    );
    this.#delaySchedules.set(scheduleId, disposable);
  }

  async #handleNodeError(
    record: InstanceRecord,
    node: GraphNode,
    state: GraphNodeState,
    error: unknown,
  ): Promise<"continue" | "terminal"> {
    if (this.#isTerminal(record)) {
      return "terminal";
    }
    const message = errorMessage(error);
    state.error = message;
    state.completedAt = new Date().toISOString();
    this.#refreshActiveStatus(record);
    const strategy = node.onError;
    if (strategy.action === "retry" && state.attempts < strategy.maxAttempts) {
      state.status = "pending";
      record.forcedNodes.unshift(node.id);
      await this.#checkpoint(record);
      return "continue";
    }
    if (strategy.action === "skip") {
      state.status = "skipped";
      this.#setAllOutgoing(record, node.id, "active");
      await this.#checkpoint(record);
      return "continue";
    }
    if (strategy.action === "goto") {
      state.status = "failed";
      this.#setAllOutgoing(record, node.id, "inactive");
      const target = this.#state(record, strategy.nodeId);
      target.status = "pending";
      delete target.completedAt;
      delete target.error;
      delete target.output;
      delete target.waitUntil;
      if (!record.forcedNodes.includes(strategy.nodeId)) {
        record.forcedNodes.unshift(strategy.nodeId);
      }
      await this.#checkpoint(record);
      return "continue";
    }
    state.status = "failed";
    await this.#checkpoint(record);
    await this.#fail(record, `Step ${node.id} failed: ${message}`);
    return "terminal";
  }

  #decideOutgoingEdges(
    record: InstanceRecord,
    node: GraphNode,
    output: GraphJson | undefined,
  ): void {
    const outgoing = record.definition.edges.filter(
      ({ source }) => source === node.id,
    );
    if (node.kind !== "branch") {
      for (const edge of outgoing) {
        record.edgeStates[edge.id] = "active";
      }
      return;
    }
    const condition =
      isJsonObject(output) && typeof output.condition === "boolean"
        ? output.condition
        : Boolean(output);
    for (const edge of outgoing) {
      record.edgeStates[edge.id] =
        edge.sourceHandle === undefined ||
        edge.sourceHandle === String(condition)
          ? "active"
          : "inactive";
    }
  }

  #setAllOutgoing(
    record: InstanceRecord,
    nodeId: string,
    edgeState: EdgeState,
  ): void {
    for (const edge of record.definition.edges.filter(
      ({ source }) => source === nodeId,
    )) {
      record.edgeStates[edge.id] = edgeState;
    }
  }

  #refreshActiveStatus(record: InstanceRecord): void {
    if (this.#isTerminal(record)) {
      return;
    }
    record.instance.status = record.instance.nodeStates.some(
      ({ status }) => status === "waiting",
    )
      ? "waiting"
      : "running";
  }

  #isTerminal(record: InstanceRecord): boolean {
    return (
      record.instance.status === "completed" ||
      record.instance.status === "failed" ||
      record.instance.status === "cancelled"
    );
  }

  #applyDeclaredOutputs(
    record: InstanceRecord,
    node: GraphNode,
    output: GraphJson | undefined,
  ): GraphJson | undefined {
    if (!node.outputs) {
      return output;
    }
    const mapped: Record<string, GraphJson> = {};
    const overrides =
      output === undefined ? undefined : new Map([[node.id, output]]);
    for (const [key, expression] of Object.entries(node.outputs)) {
      mapped[key] = this.#resolveValue(expression, record, overrides);
    }
    return mapped;
  }

  #resolveEndOutput(
    record: InstanceRecord,
    config: Record<string, GraphJson>,
  ): GraphJson {
    if (Object.hasOwn(config, "output")) {
      return config.output!;
    }
    if (record.definition.output) {
      const output: Record<string, GraphJson> = {};
      for (const [key, expression] of Object.entries(record.definition.output)) {
        output[key] = this.#resolveValue(expression, record);
      }
      return output;
    }
    return {};
  }

  #resolveValue(
    value: GraphJson,
    record: InstanceRecord,
    overrides?: ReadonlyMap<string, GraphJson>,
  ): GraphJson {
    if (typeof value === "string") {
      const exact = value.trim();
      if (/^\$(?:input|vars|steps)(?:\.|$)/.test(exact)) {
        return this.#resolveReference(exact, record, overrides);
      }
      return value.replace(
        /\{\{\s*(\$(?:input|vars|steps)(?:\.[^{}]+)?)\s*\}\}/g,
        (_match, expression: string) => {
          const resolved = this.#resolveReference(
            expression.trim(),
            record,
            overrides,
          );
          return typeof resolved === "string"
            ? resolved
            : JSON.stringify(resolved);
        },
      );
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.#resolveValue(item, record, overrides));
    }
    if (isJsonObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          this.#resolveValue(item, record, overrides),
        ]),
      );
    }
    return value;
  }

  #resolveReference(
    expression: string,
    record: InstanceRecord,
    overrides?: ReadonlyMap<string, GraphJson>,
  ): GraphJson {
    const match =
      /^\$(input|vars|steps)(?:\.(.+))?$/.exec(expression.trim());
    if (!match) {
      throw new Error(`Invalid graph expression ${expression}`);
    }
    const rootName = match[1]!;
    const path = match[2]?.split(".") ?? [];
    let current: GraphJson;
    if (rootName === "input") {
      current = record.instance.input;
    } else if (rootName === "vars") {
      current = record.instance.variables;
    } else {
      const steps: Record<string, GraphJson> = {};
      for (const state of record.instance.nodeStates) {
        const override = overrides?.get(state.nodeId);
        if (override !== undefined) {
          steps[state.nodeId] = override;
        } else if (state.output !== undefined) {
          steps[state.nodeId] = state.output;
        }
      }
      current = steps;
    }
    for (const segment of path) {
      if (Array.isArray(current)) {
        const index = Number(segment);
        if (!Number.isInteger(index) || current[index] === undefined) {
          throw new Error(`Graph expression ${expression} is unresolved`);
        }
        current = current[index]!;
      } else if (isJsonObject(current) && current[segment] !== undefined) {
        current = current[segment]!;
      } else {
        throw new Error(`Graph expression ${expression} is unresolved`);
      }
    }
    return asJsonValue(current);
  }

  async #withTimeout<T>(
    node: GraphNode,
    parentSignal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const signal = AbortSignal.any([parentSignal, controller.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (node.timeoutMs !== undefined) {
      timer = setTimeout(
        () => controller.abort(new GraphTimeoutError(node.id, node.timeoutMs!)),
        node.timeoutMs,
      );
    }
    try {
      return await new Promise<T>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown, value?: T): void => {
          if (settled) {
            return;
          }
          settled = true;
          signal.removeEventListener("abort", onAbort);
          if (error !== undefined) {
            reject(error);
          } else {
            resolve(value as T);
          }
        };
        const onAbort = (): void => finish(abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
        void operation(signal).then(
          (value) => finish(undefined, value),
          (error: unknown) => finish(error),
        );
      });
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async #complete(
    record: InstanceRecord,
    output: GraphJson | undefined,
  ): Promise<void> {
    if (this.#isTerminal(record)) {
      return;
    }
    assertJsonSchema(
      record.instance.variables,
      record.definition.variablesSchema,
      `Graph ${record.definition.id} variables`,
    );
    const completedAt = new Date().toISOString();
    record.instance.status = "completed";
    if (output !== undefined) {
      record.instance.output = output;
    }
    delete record.instance.error;
    record.instance.completedAt = completedAt;
    record.instance.updatedAt = completedAt;
    await this.#closeOpenAgentExecutions(
      record,
      `Graph ${record.instance.id} completed before an agent child`,
    );
    await this.#persistAndCloseExecution(
      record,
      "completed",
      `Graph ${record.instance.id} completed`,
    );
    await this.context.bus.emit(graphInstanceUpdated, {
      instance: record.instance,
    });
    await this.context.bus.emit(graphInstanceCompleted, {
      instanceId: record.instance.id,
      graphId: record.instance.graphId,
      ...(record.instance.sessionId
        ? { sessionId: record.instance.sessionId }
        : {}),
      ...(output === undefined ? {} : { output }),
      completedAt,
    });
    record.terminalAnnounced = await this.#appendChat(record, "completed");
    if (record.terminalAnnounced) {
      await this.#persistInstance(record);
    } else {
      this.#spawnTerminalAnnouncement(record);
    }
    await this.#releaseWorkspace(record.instance.id);
  }

  async #fail(record: InstanceRecord, message: string): Promise<void> {
    if (
      record.instance.status === "cancelled" ||
      record.instance.status === "failed" ||
      record.instance.status === "completed"
    ) {
      return;
    }
    const completedAt = new Date().toISOString();
    record.instance.status = "failed";
    this.#executionControllers
      .get(record.instance.id)
      ?.abort(new Error(`Graph ${record.instance.id} failed`));
    record.instance.error = message;
    record.instance.completedAt = completedAt;
    record.instance.updatedAt = completedAt;
    await this.#closeOpenAgentExecutions(
      record,
      `Graph ${record.instance.id} failed before an agent child`,
    );
    await this.#persistAndCloseExecution(
      record,
      "failed",
      `Graph ${record.instance.id} failed`,
    );
    await this.context.bus.emit(graphInstanceUpdated, {
      instance: record.instance,
    });
    await this.context.bus.emit(graphInstanceFailed, {
      instanceId: record.instance.id,
      graphId: record.instance.graphId,
      ...(record.instance.sessionId
        ? { sessionId: record.instance.sessionId }
        : {}),
      error: message,
      completedAt,
    });
    record.terminalAnnounced = await this.#appendChat(record, "failed");
    if (record.terminalAnnounced) {
      await this.#persistInstance(record);
    } else {
      this.#spawnTerminalAnnouncement(record);
    }
    if (!this.#activeTasks.has(record.instance.id)) {
      await this.#releaseWorkspace(record.instance.id);
    }
  }

  async #appendChat(
    record: InstanceRecord,
    status: "started" | "completed" | "failed",
  ): Promise<boolean> {
    const sessionId = record.instance.sessionId;
    if (!sessionId) {
      return true;
    }
    if (!this.context.bus.provides(chatAppend)) {
      return false;
    }
    const content =
      status === "started"
        ? `Graph “${record.instance.graphName}” started.`
        : status === "completed"
          ? `Graph “${record.instance.graphName}” completed.`
          : `Graph “${record.instance.graphName}” failed: ${record.instance.error ?? "Unknown error"}`;
    try {
      await this.context.bus.invoke(chatAppend, {
        sessionId,
        entry: {
          role: "event",
          content,
          metadata: {
            graphId: record.instance.graphId,
            instanceId: record.instance.id,
            status,
          },
        },
      });
      return true;
    } catch (error) {
      this.context.logger.warn(
        `Could not append graph ${status} event to chat ${sessionId}`,
        { error: errorMessage(error) },
      );
      return false;
    }
  }

  async #releaseWorkspace(instanceId: string): Promise<void> {
    await this.#disposeToolScope(instanceId);
    await this.context.capability("borg.workspace", "^1").release(instanceId).catch((error: unknown) => {
      this.context.logger.warn(
        `Could not release graph workspace ${instanceId}`,
        { error: errorMessage(error) },
      );
    });
  }

  async #closeExecution(
    record: InstanceRecord,
    outcome:
      | "completed"
      | "failed"
      | "cancelled"
      | "interrupted"
      | "deleted",
    reason: string,
  ): Promise<void> {
    const execution = await this.context.capability("borg.executions", "^1").bind({
      mode: "resume",
      executionId: record.security.executionId,
    });
    if ((await execution.summary()).lifecycle.state === "open") {
      await execution.close({ outcome, reason });
    }
  }

  async #persistAndCloseExecution(
    record: InstanceRecord,
    outcome:
      | "completed"
      | "failed"
      | "cancelled"
      | "interrupted",
    reason: string,
  ): Promise<void> {
    record.pendingClose = { outcome, reason };
    await this.#persistInstance(record);
    await this.#closeExecution(record, outcome, reason);
    delete record.pendingClose;
    await this.#persistInstance(record);
  }

  async #closeChildExecution(
    executionId: ExecutionId,
    outcome: "completed" | "failed" | "cancelled" | "interrupted",
    reason: string,
  ): Promise<void> {
    const execution = await this.context.capability("borg.executions", "^1").bind({
      mode: "resume",
      executionId,
    });
    await execution.close({ outcome, reason });
  }

  async #closeOpenAgentExecutions(
    record: InstanceRecord,
    reason: string,
    outcome: "cancelled" | "interrupted" = "cancelled",
  ): Promise<void> {
    for (const executionId of new Set(
      Object.values(record.agentExecutionIds),
    )) {
      const execution = await this.context.capability("borg.executions", "^1").bind({
        mode: "resume",
        executionId,
      });
      if ((await execution.summary()).lifecycle.state === "open") {
        await execution.close({ outcome, reason });
      }
    }
  }

  async #registerToolScope(record: InstanceRecord): Promise<void> {
    if (this.#toolScopes.has(record.instance.id)) {
      return;
    }
    const scope = this.context.tools.registerExecutionScope({
      runId: record.instance.id,
      executionId: record.security.executionId,
      sessionId: record.instance.id,
      allowedTools: record.definition.permissions ?? ["*"],
    });
    this.#toolScopes.set(record.instance.id, scope);
    try {
      await scope.prepare();
    } catch (error) {
      if (this.#toolScopes.get(record.instance.id) === scope) {
        this.#toolScopes.delete(record.instance.id);
      }
      await scope.dispose();
      throw error;
    }
  }

  async #disposeToolScope(instanceId: string): Promise<void> {
    const scope = this.#toolScopes.get(instanceId);
    this.#toolScopes.delete(instanceId);
    await scope?.dispose();
  }

  #delayScheduleId(instanceId: string, nodeId: string): string {
    return `delay:${instanceId}:${nodeId}`;
  }

  async #disposeDelay(instanceId: string, nodeId: string): Promise<void> {
    const scheduleId = this.#delayScheduleId(instanceId, nodeId);
    const disposable = this.#delaySchedules.get(scheduleId);
    this.#delaySchedules.delete(scheduleId);
    await disposable?.dispose();
    this.context.capability("borg.scheduler", "^1").cancel(scheduleId);
  }

  async #serializeDefinition<T>(
    graphId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.#definitionOperations.get(graphId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(operation);
    const marker = pending.then(
      () => undefined,
      () => undefined,
    );
    this.#definitionOperations.set(graphId, marker);
    try {
      return await pending;
    } finally {
      if (this.#definitionOperations.get(graphId) === marker) {
        this.#definitionOperations.delete(graphId);
      }
    }
  }

  #node(record: InstanceRecord, nodeId: string): GraphNode {
    const node = record.definition.nodes.find(({ id }) => id === nodeId);
    if (!node) {
      throw new Error(`Graph node ${nodeId} is unavailable`);
    }
    return node;
  }

  #state(record: InstanceRecord, nodeId: string): GraphNodeState {
    const state = record.instance.nodeStates.find(
      ({ nodeId: candidate }) => candidate === nodeId,
    );
    if (!state) {
      throw new Error(`Graph node state ${nodeId} is unavailable`);
    }
    return state;
  }
}
